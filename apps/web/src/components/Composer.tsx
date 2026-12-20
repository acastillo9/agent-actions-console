import { useState, type FormEvent } from "react";
import { LIMITS, type RunStatus } from "@agent-actions-console/protocol";

export type ComposerMode = "prompt" | "steer" | "follow_up";

export interface ComposerProps {
  connected: boolean;
  runStatus: RunStatus;
  onSend: (message: string, mode: ComposerMode) => boolean;
}

export function Composer({ connected, runStatus, onSend }: ComposerProps) {
  const [text, setText] = useState("");
  const [streamingChoice, setStreamingChoice] = useState<"steer" | "follow_up" | "">("");
  const [notice, setNotice] = useState<string | null>(null);

  const streaming = runStatus === "streaming";
  const canSend =
    connected && (runStatus === "ready" || runStatus === "streaming");
  const requiresChoice = streaming && streamingChoice === "";
  const disabled = !canSend || requiresChoice || text.trim().length === 0;

  const handleSubmit = (event: FormEvent): void => {
    event.preventDefault();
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
      <label htmlFor="composer-input">Message</label>
      <textarea
        id="composer-input"
        data-testid="composer-input"
        value={text}
        rows={3}
        maxLength={LIMITS.maxMessageChars}
        disabled={!canSend}
        placeholder="Ask Pi to brainstorm, implement, or review…"
        onChange={(event) => setText(event.target.value)}
      />
      {streaming ? (
        <fieldset className="composer-modes">
          <legend>Streaming delivery (required)</legend>
          <label>
            <input
              type="radio"
              name="streaming-mode"
              value="steer"
              data-testid="composer-mode-steer"
              checked={streamingChoice === "steer"}
              disabled={!canSend}
              onChange={() => setStreamingChoice("steer")}
            />
            Steer (before next model call)
          </label>
          <label>
            <input
              type="radio"
              name="streaming-mode"
              value="follow_up"
              data-testid="composer-mode-follow-up"
              checked={streamingChoice === "follow_up"}
              disabled={!canSend}
              onChange={() => setStreamingChoice("follow_up")}
            />
            Follow-up (after current work)
          </label>
        </fieldset>
      ) : null}
      <div className="composer-footer">
        <span className="hint" data-testid="composer-hint">
          {hint}
          {notice ? ` ${notice}` : ""}
        </span>
        <button type="submit" data-testid="composer-send" disabled={disabled}>
          Send
        </button>
      </div>
    </form>
  );
}
