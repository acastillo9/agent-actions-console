export type MetricLabels = Record<string, string>;

function labelKey(labels: MetricLabels | undefined): string {
  if (labels === undefined) return "";
  return Object.keys(labels)
    .sort()
    .map((key) => `${key}=${labels[key]}`)
    .join(",");
}

/**
 * Content-free in-memory metrics. Keys/labels are fixed counters only; event
 * content, prompts, tokens, repository text, and user identity are never accepted.
 */
export class MetricsRegistry {
  private readonly counters = new Map<string, number>();
  private readonly gauges = new Map<string, number>();
  private readonly durations = new Map<string, { count: number; sumMs: number; maxMs: number }>();

  inc(name: string, amount: number = 1): void {
    this.counters.set(name, (this.counters.get(name) ?? 0) + amount);
  }

  set(name: string, value: number): void {
    this.gauges.set(name, value);
  }

  observeDuration(name: string, durationMs: number): void {
    const safe = Number.isFinite(durationMs) && durationMs >= 0 ? durationMs : 0;
    const current = this.durations.get(name) ?? { count: 0, sumMs: 0, maxMs: 0 };
    current.count += 1;
    current.sumMs += safe;
    current.maxMs = Math.max(current.maxMs, safe);
    this.durations.set(name, current);
  }

  snapshot(): {
    counters: Record<string, number>;
    gauges: Record<string, number>;
    durations: Record<string, { count: number; sumMs: number; maxMs: number }>;
    collectedAt: string;
  } {
    return {
      counters: Object.fromEntries([...this.counters.entries()].sort()),
      gauges: Object.fromEntries([...this.gauges.entries()].sort()),
      durations: Object.fromEntries([...this.durations.entries()].sort()),
      collectedAt: new Date().toISOString(),
    };
  }

  private static safeLabel(labels: MetricLabels | undefined): string {
    const key = labelKey(labels);
    // Labels are bounded to fixed enum-like values by callers; never expose free text.
    return key.length > 80 ? "" : key;
  }

  renderPrometheus(): string {
    const lines: string[] = [];
    for (const [name, value] of [...this.counters.entries()].sort()) {
      lines.push(`# TYPE aac_${name.replace(/[^a-zA-Z0-9_]/g, "_")} counter`);
      lines.push(`aac_${name.replace(/[^a-zA-Z0-9_]/g, "_")} ${value}`);
    }
    for (const [name, value] of [...this.gauges.entries()].sort()) {
      lines.push(`# TYPE aac_${name.replace(/[^a-zA-Z0-9_]/g, "_")} gauge`);
      lines.push(`aac_${name.replace(/[^a-zA-Z0-9_]/g, "_")} ${value}`);
    }
    for (const [name, summary] of [...this.durations.entries()].sort()) {
      const safe = name.replace(/[^a-zA-Z0-9_]/g, "_");
      lines.push(`# TYPE aac_${safe}_ms summary`);
      lines.push(`aac_${safe}_ms_count ${summary.count}`);
      lines.push(`aac_${safe}_ms_sum ${summary.sumMs}`);
      lines.push(`aac_${safe}_ms_max ${summary.maxMs}`);
    }
    return `${lines.join("\n")}\n`;
  }
}

export { labelKey as metricLabelKey };
