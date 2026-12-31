import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { EVENT_LIMITS } from "@agent-actions-console/protocol";
import type { PiSandbox } from "../sandbox/launch.js";
import {
  StrictJsonlDecoder,
  encodeJsonlRecord,
  type JsonlParseError,
  type JsonlRecord,
} from "./jsonl.js";

export interface PiProcessOptions {
  executable: string;
  sandbox?: PiSandbox;
  args: string[] | (() => string[]);
  cwd: string;
  env?: NodeJS.ProcessEnv;
  maxRecordBytes?: number;
}

export interface PiExitInfo {
  code: number | null;
  signal: NodeJS.Signals | null;
  error?: string;
}

export interface PiShutdownOptions {
  graceMs?: number;
  termMs?: number;
  killMs?: number;
}

const MAX_STDERR_LINE_CHARS = 4_000;
const MAX_STDERR_BUFFER_CHARS = 32_000;

export class PiProcess {
  private readonly options: PiProcessOptions;
  private readonly decoder: StrictJsonlDecoder;
  private readonly stderrDecoder = new StringDecoder("utf8");
  private child: ChildProcessWithoutNullStreams | null = null;
  private stderrBuffer = "";
  private writeChain: Promise<void> = Promise.resolve();
  private exitInfo: PiExitInfo | null = null;
  private readonly exitedPromise: Promise<PiExitInfo>;
  private resolveExited!: (info: PiExitInfo) => void;
  private finalized = false;
  private started = false;
  private shutdownPromise: Promise<PiExitInfo> | null = null;

  private readonly recordListeners = new Set<(record: JsonlRecord) => void>();
  private readonly parseErrorListeners = new Set<(error: JsonlParseError) => void>();
  private readonly stderrListeners = new Set<(line: string) => void>();
  private readonly exitListeners = new Set<(info: PiExitInfo) => void>();
  private readonly errorListeners = new Set<(error: Error) => void>();

  constructor(options: PiProcessOptions) {
    this.options = options;
    this.decoder = new StrictJsonlDecoder(
      options.maxRecordBytes ?? EVENT_LIMITS.maxRecordBytes,
    );
    this.exitedPromise = new Promise<PiExitInfo>((resolve) => {
      this.resolveExited = resolve;
    });
  }

  get pid(): number | undefined {
    return this.child?.pid;
  }

  get hasExited(): boolean {
    return this.exitInfo !== null;
  }

  getExitInfo(): PiExitInfo | null {
    return this.exitInfo;
  }

  onRecord(listener: (record: JsonlRecord) => void): () => void {
    this.recordListeners.add(listener);
    return () => this.recordListeners.delete(listener);
  }

  onParseError(listener: (error: JsonlParseError) => void): () => void {
    this.parseErrorListeners.add(listener);
    return () => this.parseErrorListeners.delete(listener);
  }

  onStderr(listener: (line: string) => void): () => void {
    this.stderrListeners.add(listener);
    return () => this.stderrListeners.delete(listener);
  }

  onExit(listener: (info: PiExitInfo) => void): () => void {
    this.exitListeners.add(listener);
    return () => this.exitListeners.delete(listener);
  }

  onError(listener: (error: Error) => void): () => void {
    this.errorListeners.add(listener);
    return () => this.errorListeners.delete(listener);
  }

  start(): void {
    if (this.started) throw new Error("PiProcess has already been started");
    this.started = true;

    let child: ChildProcessWithoutNullStreams;
    try {
      const args =
        typeof this.options.args === "function" ? this.options.args() : this.options.args;
      const launch = this.options.sandbox
        ? this.options.sandbox.command(args, this.options.env ?? {})
        : { executable: this.options.executable, args, cwd: this.options.cwd, env: { ...process.env, ...this.options.env } };
      child = spawn(launch.executable, launch.args, {
        cwd: launch.cwd,
        env: launch.env,
        stdio: ["pipe", "pipe", "pipe"],
        shell: false,
        windowsHide: true,
      });
    } catch (error) {
      this.finalize(null, null, error instanceof Error ? error.message : String(error));
      return;
    }

    this.child = child;

    child.stdout.on("data", (chunk: Buffer) => {
      this.handleStdout(chunk);
    });

    child.stderr.on("data", (chunk: Buffer) => {
      this.handleStderr(chunk);
    });

    child.stdin.on("error", (error: NodeJS.ErrnoException) => {
      if (this.exitInfo || error.code === "EPIPE") return;
      this.emitError(error);
    });

    child.once("error", (error: Error) => {
      this.emitError(error);
      this.finalize(null, null, error.message);
    });

    child.once("close", (code: number | null, signal: NodeJS.Signals | null) => {
      for (const result of this.decoder.finish()) {
        if (!result.ok) this.emitParseError(result.error);
      }
      const remaining = this.stderrDecoder.end();
      if (remaining.length > 0) this.handleStderrText(remaining);
      this.flushStderrBuffer();
      this.finalize(code, signal);
    });
  }

  writeRecord(record: unknown): Promise<void> {
    return this.writeSerialized(encodeJsonlRecord(record));
  }

  closeStdin(): void {
    const child = this.child;
    if (!child) return;
    try {
      if (!child.stdin.writableEnded && !child.stdin.destroyed) {
        child.stdin.end();
      }
    } catch {
      // Process may have exited concurrently; exit handling surfaces that.
    }
  }

  sendSignal(signal: NodeJS.Signals): void {
    try {
      this.child?.kill(signal);
    } catch {
      // Ignore kill errors after process exit.
    }
  }

  waitForExit(): Promise<PiExitInfo> {
    return this.exitedPromise;
  }

  waitForExitWithin(ms: number): Promise<boolean> {
    if (this.exitInfo) return Promise.resolve(true);
    if (ms <= 0) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      let unsubscribe = () => {};
      const timer = setTimeout(() => {
        unsubscribe();
        resolve(false);
      }, ms);
      unsubscribe = this.onExit(() => {
        clearTimeout(timer);
        resolve(true);
      });
    });
  }

  shutdown(options: PiShutdownOptions = {}): Promise<PiExitInfo> {
    if (this.shutdownPromise) return this.shutdownPromise;
    const graceMs = options.graceMs ?? 3_000;
    const termMs = options.termMs ?? 1_000;
    const killMs = options.killMs ?? 1_000;

    this.shutdownPromise = (async () => {
      if (this.exitInfo) return this.exitInfo;
      if (!this.child) {
        return { code: null, signal: null, error: "Pi process was never started" };
      }

      this.closeStdin();
      if (await this.waitForExitWithin(graceMs)) return this.exitInfo!;

      this.sendSignal("SIGTERM");
      if (await this.waitForExitWithin(termMs)) return this.exitInfo!;

      this.sendSignal("SIGKILL");
      if (await this.waitForExitWithin(killMs)) return this.exitInfo!;

      return (
        this.exitInfo ?? { code: null, signal: null, error: "Pi process did not exit" }
      );
    })();

    return this.shutdownPromise;
  }

  private writeSerialized(line: string): Promise<void> {
    const run = (): Promise<void> => this.writeNow(line);
    const result = this.writeChain.then(run, run);
    this.writeChain = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private writeNow(line: string): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const child = this.child;
      if (
        !child ||
        this.exitInfo ||
        !child.stdin.writable ||
        child.stdin.destroyed ||
        child.stdin.writableEnded
      ) {
        reject(new Error("Pi process is not accepting input"));
        return;
      }

      const stdin = child.stdin;
      let settled = false;
      let callbackDone = false;
      let drained = true;

      const finish = (error?: Error): void => {
        if (settled) return;
        settled = true;
        stdin.off("error", onError);
        stdin.off("drain", onDrain);
        unsubscribeExit();
        if (error) reject(error);
        else resolve();
      };
      const maybeFinish = (): void => {
        if (!settled && callbackDone && drained) finish();
      };
      const onError = (error: Error): void => finish(error);
      const onDrain = (): void => {
        drained = true;
        maybeFinish();
      };
      const unsubscribeExit = this.onExit(() => {
        finish(new Error("Pi process exited while writing a record"));
      });

      stdin.once("error", onError);

      let ok: boolean;
      try {
        ok = stdin.write(line, (error?: Error | null) => {
          if (error) {
            finish(error);
            return;
          }
          callbackDone = true;
          maybeFinish();
        });
      } catch (error) {
        finish(error instanceof Error ? error : new Error(String(error)));
        return;
      }

      if (ok) {
        drained = true;
      } else {
        drained = false;
        stdin.once("drain", onDrain);
      }
    });
  }

  private handleStdout(chunk: Buffer): void {
    for (const result of this.decoder.push(chunk)) {
      if (result.ok) {
        for (const listener of [...this.recordListeners]) {
          try {
            listener(result.record);
          } catch (error) {
            this.emitError(error instanceof Error ? error : new Error(String(error)));
          }
        }
      } else {
        this.emitParseError(result.error);
      }
    }
  }

  private handleStderr(chunk: Buffer): void {
    const text = this.stderrDecoder.write(chunk);
    if (text.length > 0) this.handleStderrText(text);
  }

  private handleStderrText(text: string): void {
    this.stderrBuffer += text;
    let newline = this.stderrBuffer.indexOf("\n");
    while (newline !== -1) {
      let line = this.stderrBuffer.slice(0, newline);
      this.stderrBuffer = this.stderrBuffer.slice(newline + 1);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      this.emitStderrLine(line);
      newline = this.stderrBuffer.indexOf("\n");
    }
    if (this.stderrBuffer.length > MAX_STDERR_BUFFER_CHARS) {
      const overflow = this.stderrBuffer.slice(0, MAX_STDERR_BUFFER_CHARS);
      this.stderrBuffer = "";
      this.emitStderrLine(overflow);
    }
  }

  private flushStderrBuffer(): void {
    if (this.stderrBuffer.length === 0) return;
    const line = this.stderrBuffer;
    this.stderrBuffer = "";
    this.emitStderrLine(line);
  }

  private emitStderrLine(line: string): void {
    if (line.length === 0) return;
    const bounded =
      line.length > MAX_STDERR_LINE_CHARS
        ? `${line.slice(0, MAX_STDERR_LINE_CHARS)}…[truncated]`
        : line;
    for (const listener of [...this.stderrListeners]) {
      try {
        listener(bounded);
      } catch {
        // Listener failures must not break stdout draining.
      }
    }
  }

  private emitParseError(error: JsonlParseError): void {
    for (const listener of [...this.parseErrorListeners]) {
      try {
        listener(error);
      } catch {
        // Ignore listener failures.
      }
    }
  }

  private emitError(error: Error): void {
    for (const listener of [...this.errorListeners]) {
      try {
        listener(error);
      } catch {
        // Ignore listener failures.
      }
    }
  }

  private finalize(
    code: number | null,
    signal: NodeJS.Signals | null,
    error?: string,
  ): void {
    if (this.finalized) return;
    this.finalized = true;
    this.options.sandbox?.close();
    const info: PiExitInfo = {
      code,
      signal,
      ...(error !== undefined ? { error } : {}),
    };
    this.exitInfo = info;
    this.resolveExited(info);
    for (const listener of [...this.exitListeners]) {
      try {
        listener(info);
      } catch {
        // Ignore listener failures.
      }
    }
  }
}
