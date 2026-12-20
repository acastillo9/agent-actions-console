import type { UiTool } from "../state/run";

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
  return (
    <section className="panel tools" aria-label="Tool activity" data-testid="tool-activity">
      <h2>Tool activity</h2>
      {tools.length === 0 ? (
        <p className="empty">No tool activity yet.</p>
      ) : (
        <div className="tool-list">
          {tools.map((tool) => (
            <details
              key={tool.id}
              className="tool"
              data-testid="tool-item"
              data-tool-id={tool.id}
              data-state={tool.state}
            >
              <summary>
                <span className="tool-name" data-testid="tool-name">
                  {tool.name}
                </span>
                <span className={`tool-state tool-state-${tool.state}`} data-testid="tool-state">
                  {tool.state}
                  {tool.durationMs !== undefined ? ` · ${Math.round(tool.durationMs)}ms` : ""}
                </span>
              </summary>
              <div className="tool-body">
                <h4>Arguments</h4>
                <pre data-testid="tool-args">{displayValue(tool.args)}</pre>
                {tool.updates.length > 0 ? (
                  <>
                    <h4>Updates</h4>
                    <pre>{displayValue(tool.updates[tool.updates.length - 1])}</pre>
                  </>
                ) : null}
                {tool.result !== undefined ? (
                  <>
                    <h4>{tool.isError ? "Error" : "Result"}</h4>
                    <pre data-testid="tool-result">{displayValue(tool.result)}</pre>
                  </>
                ) : null}
                {tool.error !== undefined ? (
                  <p className="error" data-testid="tool-error">
                    {tool.error}
                  </p>
                ) : null}
              </div>
            </details>
          ))}
        </div>
      )}
    </section>
  );
}
