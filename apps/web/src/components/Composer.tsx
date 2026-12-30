import { useState, type FormEvent, type KeyboardEvent } from "react";
import { LIMITS, type RunStatus } from "@agent-actions-console/protocol";

export type ComposerMode = "prompt" | "steer" | "follow_up";

export interface ComposerProps {
  connected: boolean;
  runStatus: RunStatus;
  onSend: (message: string, mode: ComposerMode) => boolean;
}

const CHAR_COUNTER_THRESHOLD = Math.floor(LIMITS.maxMessageChars * 0.75);
const CHAR_COUNTER_WARN_THRESHOLD = Math.floor(LIMITS.maxMessageChars * 0.95);

export function Composer({ connected, runStatus, onSend }: ComposerProps) {
  const [text, setText] = useState("");
  const [streamingChoice, setStreamingChoice] = useState<"steer" | "follow_up" | "">("");
  const [notice, setNotice] = useState<string | null>(null);

  const streaming = runStatus === "streaming";
  const canSend =
    connected && (runStatus === "ready" || runStatus === "streaming");
  const requiresChoice = streaming && streamingChoice === "";
  const disabled = !canSend || requiresChoice || text.trim().length === 0;
  const showCharCounter = text.length > CHAR_COUNTER_THRESHOLD;
  const nearCharLimit = text.length >= CHAR_COUNTER_WARN_THRESHOLD;

  const submitMessage = (): void => {
    const message = text.trim();
    if (message.length === 0 || !canSend) return;
    if (streaming && streamingChoice === "") {
      setNotice("Choose Steer or Follow-up while the agent is streaming.");
      return;
    }
    const mode: ComposerMode =
      streaming && streamingChoice !== "" ? streamingChoice : "prompt";
    const sent = onSend(message, mode);
    if (sent) {
      setText("");
      setStreamingChoice("");
      setNotice(null);
    } else {
      setNotice("Not connected; message was not sent.");
    }
  };

  const handleSubmit = (event: FormEvent): void => {
    event.preventDefault();
    submitMessage();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
      event.preventDefault();
      submitMessage();
    }
  };

  let hint: string;
  if (!connected) hint = "Bridge disconnected. Reconnecting…";
  else if (runStatus === "not_started") hint = "Start the run before sending a prompt.";
  else if (streaming && requiresChoice) hint = "Agent is streaming. Choose Steer or Follow-up explicitly.";
  else if (streaming) hint = `Will send as ${streamingChoice === "steer" ? "Steer" : "Follow-up"}.`;
  else if (runStatus === "ready") hint = "Send a prompt.";
  else if (runStatus === "stopping" || runStatus === "stopped") hint = "Agent is stopping or stopped.";
  else if (runStatus === "failed") hint = "Agent process failed. Restart the bridge to start a new run.";
  else hint = "Waiting for agent…";

  return (
    <form className="composer panel" onSubmit={handleSubmit} data-testid="composer">
      <div className="composer-header">
        <label className="composer-label" htmlFor="composer-input">
          Message
        </label>
        {showCharCounter ? (
          <span
            className={`composer-char-count tabular-nums${nearCharLimit ? " composer-char-count-near" : ""}`}
            data-testid="composer-char-count"
          >
            {text.length} / {LIMITS.maxMessageChars}
          </span>
        ) : null}
      </div>

      <textarea
        id="composer-input"
        className="composer-textarea"
        data-testid="composer-input"
        value={text}
        rows={3}
        maxLength={LIMITS.maxMessageChars}
        disabled={!canSend}
        placeholder="Ask Pi to brainstorm, implement, or review…"
        onChange={(event) => setText(event.target.value)}
        onKeyDown={handleKeyDown}
      />

      {streaming ? (
        <fieldset
          className={`composer-modes${requiresChoice ? " composer-modes-required" : ""}`}
          data-requires-choice={requiresChoice ? "true" : "false"}
        >
          <legend>Streaming delivery (required)</legend>
          <div className="composer-mode-options">
            <label
              className={`composer-mode-pill${streamingChoice === "steer" ? " composer-mode-pill-selected" : ""}`}
            >
              <input
                type="radio"
                name="streaming-mode"
                value="steer"
                data-testid="composer-mode-steer"
                checked={streamingChoice === "steer"}
                disabled={!canSend}
                onChange={() => {
                  setStreamingChoice("steer");
                  setNotice(null);
                }}
              />
              <span className="composer-mode-copy">
                <span className="composer-mode-title">Steer</span>
                <span className="composer-mode-desc">before next model call</span>
              </span>
            </label>
            <label
              className={`composer-mode-pill${streamingChoice === "follow_up" ? " composer-mode-pill-selected" : ""}`}
            >
              <input
                type="radio"
                name="streaming-mode"
                value="follow_up"
                data-testid="composer-mode-follow-up"
                checked={streamingChoice === "follow_up"}
                disabled={!canSend}
                onChange={() => {
                  setStreamingChoice("follow_up");
                  setNotice(null);
                }}
              />
              <span className="composer-mode-copy">
                <span className="composer-mode-title">Follow-up</span>
                <span className="composer-mode-desc">after current work</span>
              </span>
            </label>
          </div>
        </fieldset>
      ) : null}

      <div className="composer-footer">
        <span className="hint" data-testid="composer-hint">
          {hint}
          {notice ? ` ${notice}` : ""}
        </span>
        <button
          type="submit"
          className="primary-button composer-send"
          data-testid="composer-send"
          disabled={disabled}
        >
          <span>Send</span>
          <kbd className="composer-kbd" aria-hidden="true">
            ⌘/Ctrl+↵
          </kbd>
        </button>
      </div>
    </form>
  );
}
