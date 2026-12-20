import { useEffect, useState, type FormEvent } from "react";
import type { DialogResponse } from "@agent-actions-console/protocol";
import type { UiDialog } from "../state/run";

export interface DialogHostProps {
  dialogs: UiDialog[];
  connected: boolean;
  onRespond: (requestId: string, response: DialogResponse) => void;
}

export function DialogHost({ dialogs, connected, onRespond }: DialogHostProps) {
  const pending = dialogs.filter((dialog) => dialog.status === "pending");
  return (
    <section className="panel dialogs" aria-label="Dialogs" data-testid="dialog-host">
      <h2>Dialogs</h2>
      {pending.length === 0 ? (
        <p className="empty">No pending dialogs.</p>
      ) : (
        <div className="dialog-list">
          {pending.map((dialog) => (
            <DialogCard
              key={dialog.requestId}
              dialog={dialog}
              connected={connected}
              onRespond={onRespond}
            />
          ))}
        </div>
      )}
    </section>
  );
}

function DialogCard({
  dialog,
  connected,
  onRespond,
}: {
  dialog: UiDialog;
  connected: boolean;
  onRespond: (requestId: string, response: DialogResponse) => void;
}) {
  const [text, setText] = useState(
    dialog.method === "editor" ? (dialog.prefill ?? "") : "",
  );
  const [sent, setSent] = useState(false);

  useEffect(() => {
    if (!sent) return;
    const timer = setTimeout(() => setSent(false), 3_000);
    return () => clearTimeout(timer);
  }, [sent]);

  const respond = (response: DialogResponse): void => {
    if (!connected || sent) return;
    setSent(true);
    onRespond(dialog.requestId, response);
  };

  const disabled = !connected || sent;

  return (
    <article
      className="dialog"
      data-testid="dialog"
      data-method={dialog.method}
      data-request-id={dialog.requestId}
    >
      <h3 data-testid="dialog-title">{dialog.title ?? dialog.method}</h3>
      {dialog.message ? (
        <p className="dialog-message" data-testid="dialog-message">
          {dialog.message}
        </p>
      ) : null}

      {dialog.method === "select" ? (
        <div className="dialog-options">
          {(dialog.options ?? []).map((option, index) => (
            <button
              key={`${index}-${option}`}
              type="button"
              data-testid={`dialog-option-${index}`}
              disabled={disabled}
              onClick={() => respond({ value: option })}
            >
              {option}
            </button>
          ))}
        </div>
      ) : null}

      {dialog.method === "confirm" ? (
        <div className="dialog-actions">
          <button
            type="button"
            data-testid="dialog-confirm-yes"
            disabled={disabled}
            onClick={() => respond({ confirmed: true })}
          >
            Yes
          </button>
          <button
            type="button"
            data-testid="dialog-confirm-no"
            disabled={disabled}
            onClick={() => respond({ confirmed: false })}
          >
            No
          </button>
        </div>
      ) : null}

      {dialog.method === "input" || dialog.method === "editor" ? (
        <form
          className="dialog-form"
          onSubmit={(event: FormEvent) => {
            event.preventDefault();
            respond({ value: text });
          }}
        >
          {dialog.method === "editor" ? (
            <textarea
              data-testid="dialog-editor"
              value={text}
              rows={5}
              disabled={disabled}
              onChange={(event) => setText(event.target.value)}
            />
          ) : (
            <input
              data-testid="dialog-input"
              type="text"
              value={text}
              placeholder={dialog.placeholder ?? ""}
              disabled={disabled}
              onChange={(event) => setText(event.target.value)}
            />
          )}
          <button type="submit" data-testid="dialog-submit" disabled={disabled}>
            Submit
          </button>
        </form>
      ) : null}

      <div className="dialog-actions">
        <button
          type="button"
          data-testid="dialog-cancel"
          disabled={disabled}
          onClick={() => respond({ cancelled: true })}
        >
          Cancel
        </button>
      </div>
    </article>
  );
}
