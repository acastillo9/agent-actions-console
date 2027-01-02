import { useEffect, useState } from "react";
import type { RunTimer } from "@agent-actions-console/protocol";
import { AlertTriangle, Clock } from "./Icons";

const labels: Record<RunTimer["reason"], string> = {
  checkpoint_inactivity: "Idle checkpoint",
  inactivity_timeout: "Inactivity timeout",
  awaiting_human_timeout: "Dialog timeout",
  checkpoint_deadline: "Run deadline",
};

function formatTime(seconds: number): string {
  const parts = [Math.floor(seconds / 60) % 60, seconds % 60];
  if (seconds >= 3_600) parts.unshift(Math.floor(seconds / 3_600));
  return parts.map((part) => String(part).padStart(2, "0")).join(":");
}

export function RunCountdown({ timer }: { timer: RunTimer }) {
  const [remaining, setRemaining] = useState(timer.remainingMs);
  useEffect(() => {
    // Anchor to the runner's remaining interval, independent of client clock skew.
    const until = Date.now() + timer.remainingMs;
    setRemaining(timer.remainingMs);
    if (timer.remainingMs === 0) return;
    const interval = window.setInterval(() => {
      const next = Math.max(0, until - Date.now());
      setRemaining(next);
      if (next === 0) window.clearInterval(interval);
    }, 1_000);
    return () => window.clearInterval(interval);
  }, [timer]);

  const warning = remaining <= 300_000;
  const label = labels[timer.reason];
  return (
    <span className={`badge run-countdown${warning ? " badge-warning" : ""}`} data-testid="run-timer">
      {warning ? <AlertTriangle size={13} aria-hidden="true" /> : <Clock size={13} aria-hidden="true" />}
      {warning ? (
        <strong role="status" data-testid="timer-warning" aria-label={remaining === 0
          ? `${label}: waiting for the runner` : `${label} in five minutes or less`}>
          {remaining === 0 ? "Waiting for runner" : "5 min or less"} ·
        </strong>
      ) : null}
      {label}
      <span role="timer" aria-label={label} className="tabular-nums">{formatTime(Math.ceil(remaining / 1_000))}</span>
    </span>
  );
}
