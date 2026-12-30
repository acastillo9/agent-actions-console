import {
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type ReactElement,
} from "react";
import {
  getSupportedThinkingLevels,
  isThinkingLevel,
  type ThinkingLevel,
} from "@agent-actions-console/protocol";
import {
  ApiError,
  dispatchRun,
  type SessionRepositoryRole,
} from "../api/runs";
import { Play } from "./Icons";

export interface NewRunProps {
  repositories: SessionRepositoryRole[];
  allowedModels?: string[];
  onCreated?: (runId: string) => void;
  onClose?: () => void;
}

const DEFAULT_MODELS = ["kimi-k3.1-pro"];

function newIdempotencyKey(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `ui-${crypto.randomUUID()}`;
  }
  return `ui-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export function NewRun({
  repositories,
  allowedModels,
  onCreated,
  onClose,
}: NewRunProps): ReactElement | null {
  const adminRepos = repositories.filter((repo) => repo.role === "admin");
  const models =
    allowedModels !== undefined && allowedModels.length > 0 ? allowedModels : DEFAULT_MODELS;
  const [repository, setRepository] = useState(() => {
    const first = adminRepos[0];
    return first ? `${first.owner}/${first.name}` : "";
  });
  const [targetRef, setTargetRef] = useState("main");
  const [objective, setObjective] = useState("");
  const [model, setModel] = useState(() => models[0] ?? "kimi-k3.1-pro");
  const supportedEfforts = getSupportedThinkingLevels(model);
  const [thinkingLevel, setThinkingLevel] = useState<"" | ThinkingLevel>("");
  const [executionMode, setExecutionMode] = useState<"inline" | "subagent">("inline");
  const [startMode, setStartMode] = useState<"manual" | "automatic">("manual");
  const [supervisionPolicy, setSupervisionPolicy] = useState<"legacy" | "factory_v1">("legacy");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const submittingRef = useRef(false);

  useEffect(() => {
    if (adminRepos.length === 0) return;
    const available = adminRepos.map((repo) => `${repo.owner}/${repo.name}`);
    if (repository.length === 0 || !available.includes(repository)) {
      setRepository(available[0] ?? "");
    }
  }, [adminRepos, repository]);

  useEffect(() => {
    if (!models.includes(model)) {
      setModel(models[0] ?? "kimi-k3.1-pro");
    }
  }, [model, models]);

  useEffect(() => {
    if (thinkingLevel !== "" && !supportedEfforts.includes(thinkingLevel)) {
      setThinkingLevel("");
    }
  }, [supportedEfforts, thinkingLevel]);

  if (adminRepos.length === 0) return null;

  const canSubmit = !busy && repository.length > 0 && objective.trim().length > 0;

  const executeDispatch = async (): Promise<void> => {
    if (submittingRef.current || busy || repository.length === 0 || objective.trim().length === 0) {
      return;
    }
    submittingRef.current = true;
    setBusy(true);
    setError(null);
    setStatus(null);
    try {
      const response = await dispatchRun(
        {
          repository,
          targetRef: targetRef.trim(),
          objective,
          model,
          ...(thinkingLevel !== "" ? { thinkingLevel } : {}),
          executionMode,
          ...(startMode !== "manual" || supervisionPolicy !== "legacy"
            ? { startMode, supervisionPolicy }
            : {}),
        },
        newIdempotencyKey(),
      );
      setStatus(
        `Dispatched run ${response.run.id} (${response.dispatch.state}${
          response.dispatch.idempotentReplay ? ", idempotent replay" : ""
        }). It is queued until the runner connects.`,
      );
      setObjective("");
      onCreated?.(response.run.id);
    } catch (caught) {
      if (caught instanceof ApiError) {
        setError(`${caught.code ?? "DISPATCH_FAILED"}: ${caught.message}`);
      } else {
        setError(caught instanceof Error ? caught.message : "Unable to dispatch run");
      }
    } finally {
      submittingRef.current = false;
      setBusy(false);
    }
  };

  const handleSubmit = (event: FormEvent): void => {
    event.preventDefault();
    void executeDispatch();
  };

  const handleObjectiveKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.nativeEvent.isComposing || event.repeat) return;
    if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
      event.preventDefault();
      void executeDispatch();
    }
  };

  return (
    <section className="panel new-run-panel" aria-label="Dispatch run" data-testid="new-run-panel">
      <div className="new-run-header">
        <div className="new-run-heading">
          <h2>Dispatch trusted workflow</h2>
          <p className="muted new-run-description">
            Uses a least-privilege GitHub App to start the reviewed workflow on an allowlisted
            repository and ref. Inputs are validated; no shell or arbitrary YAML is accepted.
          </p>
        </div>
        {onClose ? (
          <button
            type="button"
            className="btn-ghost new-run-close"
            data-testid="new-run-close"
            onClick={onClose}
          >
            Close
          </button>
        ) : null}
      </div>

      <form className="new-run-form new-run-grid" onSubmit={handleSubmit}>
        <div className="new-run-row new-run-row-2">
          <div className="new-run-field">
            <label htmlFor="new-run-repository">Repository</label>
            <select
              id="new-run-repository"
              data-testid="new-run-repository"
              value={repository}
              onChange={(event) => setRepository(event.target.value)}
              disabled={busy}
            >
              {adminRepos.map((repo) => {
                const value = `${repo.owner}/${repo.name}`;
                return (
                  <option key={value} value={value}>
                    {value}
                  </option>
                );
              })}
            </select>
          </div>
          <div className="new-run-field">
            <label htmlFor="new-run-ref">Target ref</label>
            <input
              id="new-run-ref"
              data-testid="new-run-ref"
              value={targetRef}
              onChange={(event) => setTargetRef(event.target.value)}
              disabled={busy}
              maxLength={200}
            />
          </div>
        </div>

        <div className="new-run-row new-run-row-3">
          <div className="new-run-field">
            <label htmlFor="new-run-model">Model</label>
            <select
              id="new-run-model"
              data-testid="new-run-model"
              value={model}
              onChange={(event) => setModel(event.target.value)}
              disabled={busy}
            >
              {models.map((candidate) => (
                <option key={candidate} value={candidate}>
                  {candidate}
                </option>
              ))}
            </select>
          </div>
          <div className="new-run-field">
            <label htmlFor="new-run-effort">Effort</label>
            <select
              id="new-run-effort"
              data-testid="new-run-effort"
              value={thinkingLevel}
              onChange={(event) => {
                const value = event.target.value;
                setThinkingLevel(isThinkingLevel(value) ? value : "");
              }}
              disabled={busy}
            >
              <option value="">default (model default)</option>
              {supportedEfforts.map((level) => (
                <option key={level} value={level}>
                  {level}
                </option>
              ))}
            </select>
          </div>
          <div className="new-run-field">
            <label htmlFor="new-run-mode">Execution mode</label>
            <select
              id="new-run-mode"
              data-testid="new-run-mode"
              value={executionMode}
              onChange={(event) =>
                setExecutionMode(event.target.value === "subagent" ? "subagent" : "inline")
              }
              disabled={busy}
            >
              <option value="inline">inline</option>
              <option value="subagent">subagent</option>
            </select>
          </div>
        </div>

        <div className="new-run-row new-run-row-full">
          <div className="new-run-field">
            <label htmlFor="new-run-objective">Objective</label>
            <textarea
              id="new-run-objective"
              data-testid="new-run-objective"
              value={objective}
              onChange={(event) => setObjective(event.target.value)}
              onKeyDown={handleObjectiveKeyDown}
              disabled={busy}
              rows={3}
              maxLength={16000}
              placeholder="Describe the objective for the agent run…"
            />
          </div>
        </div>

        <div className="new-run-row new-run-row-2">
          <div className="new-run-field">
            <label htmlFor="new-run-start-mode">Start mode</label>
            <select
              id="new-run-start-mode"
              data-testid="new-run-start-mode"
              value={startMode}
              onChange={(event) =>
                setStartMode(event.target.value === "automatic" ? "automatic" : "manual")
              }
              disabled={busy}
            >
              <option value="manual">manual (browser Start/Prompt)</option>
              <option value="automatic">automatic (host bootstrap once)</option>
            </select>
          </div>
          <div className="new-run-field">
            <label htmlFor="new-run-policy">Supervision policy</label>
            <select
              id="new-run-policy"
              data-testid="new-run-policy"
              value={supervisionPolicy}
              onChange={(event) =>
                setSupervisionPolicy(
                  event.target.value === "factory_v1" ? "factory_v1" : "legacy",
                )
              }
              disabled={busy}
            >
              <option value="legacy">legacy (normal completion)</option>
              <option value="factory_v1">factory_v1 (host completion gates)</option>
            </select>
          </div>
        </div>

        {error ? (
          <p className="error new-run-feedback" role="alert" data-testid="new-run-error">
            {error}
          </p>
        ) : null}
        {status ? (
          <p className="muted new-run-feedback" data-testid="new-run-status">
            {status}
          </p>
        ) : null}

        <div className="new-run-footer">
          <span className="hint new-run-shortcut">Press Cmd/Ctrl+Enter in Objective to dispatch</span>
          <button
            type="submit"
            className="btn-primary new-run-submit"
            data-testid="new-run-submit"
            disabled={!canSubmit}
          >
            <Play size={14} />
            <span>{busy ? "Dispatching…" : "Dispatch run"}</span>
          </button>
        </div>
      </form>
    </section>
  );
}
