import type { UiTool } from "../state/run";
import { CopyButton } from "./CopyButton";
import { Check, XCircle } from "./Icons";

function displayValue(value: unknown): string {
  if (value === undefined) return "—";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

export function ToolActivity({ tools }: { tools: UiTool[] }) {
  const runningCount = tools.filter((tool) => tool.state === "running").length;
  const errorCount = tools.filter((tool) => tool.state === "error").length;

  return (
    <section className="panel tools" aria-label="Tool activity" data-testid="tool-activity">
      <div className="tools-header">
        <div className="tools-title-group">
          <h2>Tool activity</h2>
          <span
            className="count-pill tabular-nums"
            data-testid="tool-count-total"
            aria-label={`${tools.length} tool ${tools.length === 1 ? "call" : "calls"}`}
          >
            {tools.length}
          </span>
        </div>
        <div className="tools-summary-badges">
          {runningCount > 0 ? (
            <span
              className="tool-summary-badge tool-summary-badge-running tabular-nums"
              data-testid="tool-count-running"
            >
              <span className="tool-status-dot" aria-hidden="true" />
              {runningCount} running
            </span>
          ) : null}
          {errorCount > 0 ? (
            <span
              className="tool-summary-badge tool-summary-badge-error tabular-nums"
              data-testid="tool-count-error"
            >
              <XCircle size={12} />
              {errorCount} {errorCount === 1 ? "error" : "errors"}
            </span>
          ) : null}
        </div>
      </div>

      {tools.length === 0 ? (
        <p className="empty">No tool activity yet.</p>
      ) : (
        <div className="tool-list">
          {tools.map((tool, index) => {
            const argsText = displayValue(tool.args);
            const latestUpdateText =
              tool.updates.length > 0
                ? displayValue(tool.updates[tool.updates.length - 1])
                : null;
            const resultText =
              tool.result !== undefined ? displayValue(tool.result) : null;

            return (
              <details
                key={`${index}:${tool.id}`}
                className="tool"
                data-testid="tool-item"
                data-tool-id={tool.id}
                data-state={tool.state}
              >
                <summary className="tool-summary">
                  <span className="tool-summary-left">
                    <span
                      className={`tool-status-icon tool-status-icon-${tool.state}`}
                      aria-hidden="true"
                    >
                      {tool.state === "running" ? (
                        <span className="tool-status-dot" />
                      ) : tool.state === "completed" ? (
                        <Check size={13} />
                      ) : (
                        <XCircle size={13} />
                      )}
                    </span>
                    <span className="tool-name" data-testid="tool-name">
                      {tool.name}
                    </span>
                  </span>
                  <span
                    className={`tool-state tool-state-${tool.state} tabular-nums`}
                    data-testid="tool-state"
                  >
                    {tool.state}
                    {tool.durationMs !== undefined ? ` · ${Math.round(tool.durationMs)}ms` : ""}
                  </span>
                </summary>
                <div className="tool-body">
                  <div className="tool-block">
                    <div className="tool-block-header">
                      <h4>Arguments</h4>
                      <CopyButton
                        value={argsText}
                        label={`Copy ${tool.name} arguments`}
                        className="tool-copy-button"
                      />
                    </div>
                    <pre data-testid="tool-args">{argsText}</pre>
                  </div>

                  {latestUpdateText !== null ? (
                    <div className="tool-block">
                      <div className="tool-block-header">
                        <h4>Updates</h4>
                        <CopyButton
                          value={latestUpdateText}
                          label={`Copy ${tool.name} updates`}
                          className="tool-copy-button"
                        />
                      </div>
                      <pre>{latestUpdateText}</pre>
                    </div>
                  ) : null}

                  {resultText !== null ? (
                    <div className="tool-block">
                      <div className="tool-block-header">
                        <h4>{tool.isError ? "Error" : "Result"}</h4>
                        <CopyButton
                          value={resultText}
                          label={`Copy ${tool.name} ${tool.isError ? "error" : "result"}`}
                          className="tool-copy-button"
                        />
                      </div>
                      <pre data-testid="tool-result">{resultText}</pre>
                    </div>
                  ) : null}

                  {tool.error !== undefined ? (
                    <p className="error tool-error-text" data-testid="tool-error">
                      {tool.error}
                    </p>
                  ) : null}
                </div>
              </details>
            );
          })}
        </div>
      )}
    </section>
  );
}
