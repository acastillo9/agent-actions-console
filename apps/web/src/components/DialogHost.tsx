import { useEffect, useId, useState, type FormEvent, type KeyboardEvent } from "react";
import { inferFinishOptionIdFromChoice, type DialogResponse } from "@agent-actions-console/protocol";
import type { UiDialog } from "../state/run";

export interface DialogHostProps {
  dialogs: UiDialog[];
  followup?: boolean;
  connected: boolean;
  onRespond: (requestId: string, response: DialogResponse) => void;
}

export function DialogHost({ dialogs, connected, followup = false, onRespond }: DialogHostProps) {
  const pending = dialogs.filter((dialog) => dialog.status === "pending");
  if (pending.length === 0) {
    return (
      <section
        className="panel dialogs dialogs-idle"
        aria-label="Dialogs"
        data-testid="dialog-host"
        data-state="idle"
      >
        <span className="dialogs-idle-dot" aria-hidden="true" />
        <h2 className="dialogs-idle-heading">Dialogs</h2>
        <p className="empty dialogs-idle-text">No pending dialogs.</p>
      </section>
    );
  }

  return (
    <section
      className="panel dialogs dialogs-pending"
      aria-label="Dialogs"
      data-testid="dialog-host"
      data-state="pending"
    >
      <header className="dialogs-header">
        <h2>Dialogs</h2>
        <span className="badge badge-info dialogs-pending-count tabular-nums">
          {pending.length} pending
        </span>
      </header>
      <div className="dialog-list">
        {pending.map((dialog) => (
          <DialogCard
            key={dialog.requestId}
            dialog={dialog}
            followup={followup && /^Finish approval(?:$|:)/i.test(dialog.title ?? "")}
            connected={connected}
            onRespond={onRespond}
          />
        ))}
      </div>
    </section>
  );
}

function DialogCard({
  dialog,
  followup,
  connected,
  onRespond,
}: {
  dialog: UiDialog;
  followup: boolean;
  connected: boolean;
  onRespond: (requestId: string, response: DialogResponse) => void;
}) {
  const titleId = useId();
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

  const handleKeyDown = (
    event: KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>,
  ): void => {
    if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
      event.preventDefault();
      respond({ value: text });
    }
  };

  const disabled = !connected || sent;

  return (
    <article
      className="dialog"
      data-testid="dialog"
      data-method={dialog.method}
      data-request-id={dialog.requestId}
    >
      <header className="dialog-header">
        <h3 id={titleId} data-testid="dialog-title">
          {dialog.title ?? dialog.method}
        </h3>
        <span className="badge dialog-method-pill" data-testid="dialog-method">
          {dialog.method}
        </span>
      </header>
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
              className="btn-secondary"
              data-testid={`dialog-option-${index}`}
              disabled={disabled || (followup && inferFinishOptionIdFromChoice(option) === "push_pr")}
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
            className="primary-button"
            data-testid="dialog-confirm-yes"
            disabled={disabled}
            onClick={() => respond({ confirmed: true })}
          >
            Yes
          </button>
          <button
            type="button"
            className="btn-secondary"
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
              className="dialog-textarea"
              aria-labelledby={titleId}
              data-testid="dialog-editor"
              value={text}
              rows={5}
              disabled={disabled}
              onChange={(event) => setText(event.target.value)}
              onKeyDown={handleKeyDown}
            />
          ) : (
            <input
              className="dialog-input"
              aria-labelledby={titleId}
              data-testid="dialog-input"
              type="text"
              value={text}
              placeholder={dialog.placeholder ?? ""}
              disabled={disabled}
              onChange={(event) => setText(event.target.value)}
              onKeyDown={handleKeyDown}
            />
          )}
          <div className="dialog-form-actions">
            <button
              type="submit"
              className="primary-button gate-submit-btn"
              data-testid="dialog-submit"
              disabled={disabled}
            >
              <span>Submit</span>
              <kbd className="gate-kbd" aria-hidden="true">
                ⌘/Ctrl+↵
              </kbd>
            </button>
          </div>
        </form>
      ) : null}

      <div className="dialog-footer">
        <button
          type="button"
          className="btn-ghost gate-cancel-btn"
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
