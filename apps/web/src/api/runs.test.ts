import { afterEach, describe, expect, it, vi } from "vitest";
import { RunStore, type BridgeEvent } from "@agent-actions-console/protocol";
import { getRunSnapshot, hydrateRun, hydrateRunEvents } from "./runs";

const id = "11111111-1111-4111-8111-111111111111";
const url = `/api/runs/${id}`;
const run = {
  id, runId: id, status: "running", latestSequence: 2,
  repository: { owner: "acme", name: "demo", id: 42 },
  ref: "main", sha: "a".repeat(40), model: "test", executionMode: "inline", runnerConnected: true,
  createdAt: "2026-12-30T00:00:00Z", startedAt: null, endedAt: null, result: null, errorSummary: null,
};
function message(sequence: number): BridgeEvent {
  return {
    protocolVersion: 1, runId: id, sequence, timestamp: "2026-12-30T00:00:00Z",
    type: "assistant_delta", payload: { messageId: "m", contentIndex: 0, kind: "text", delta: String(sequence) },
  };
}
function page(sequence: number) {
  return {
    runId: id, after: sequence - 1, limit: 1, events: [message(sequence)],
    hasMore: sequence < 2, oldestSequence: 1, latestSequence: 2, nextAfter: sequence,
  };
}
function responses(...results: Response[]) {
  const fetch = vi.fn();
  for (const response of results) fetch.mockResolvedValueOnce(response);
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

afterEach(() => { vi.unstubAllGlobals(); });

describe("run snapshot hydration", () => {
  it("uses one same-origin request and preserves the exact serialized state", async () => {
    const store = new RunStore();
    store.applyEvent(message(1));
    store.applyEvent(message(2));
    const snapshot = { run, state: store.getSnapshot(), atSequence: 2 };
    const fetch = responses(Response.json(snapshot));
    expect(JSON.stringify(await hydrateRun(id))).toBe(JSON.stringify(snapshot));
    expect(fetch).toHaveBeenCalledExactlyOnceWith(`${url}/snapshot`, expect.objectContaining({ credentials: "same-origin" }));
  });

  it("rejects mismatched runs, impossible cursors and malformed state before installation", async () => {
    const store = new RunStore();
    store.applyEvent(message(1));
    store.applyEvent(message(2));
    const state = store.getSnapshot();
    for (const invalid of [
      { run: { ...run, id: "other" } }, { state: { ...state, runId: "other" } },
      ...["source", "jiraSync", "checkpoint", "publication", "orchestration", "result"].map((key) => ({
        run: { ...run, [key]: {} },
      })),
      { atSequence: 3 }, { state: { ...state, lastSequence: 1 } },
      { state: { ...state, tools: [{}] } }, { state: { ...state, messages: null } },
      { state: { ...state, workflowProjection: {} } },
      { state: { ...state, dialogs: [{ method: "select", options: "not an array" }] } },
      { state: { ...state, extensionWidgets: { panel: [{ unsafe: "object" }] } } },
      { state: { ...state, messages: [{ ...state.messages[0], blocks: { 0: { kind: "text", text: 7 } } }] } },
    ]) {
      responses(Response.json({ run, state, atSequence: 2, ...invalid }));
      await expect(getRunSnapshot(id)).rejects.toMatchObject({ code: "INVALID_SNAPSHOT" });
    }
  });

  it.each([404, 409, 413, 503, 200])("replays validated pages when the snapshot is unavailable or invalid (%d)", async (status) => {
    const fetch = responses(
      Response.json({}, { status }), Response.json({ run }),
      Response.json(page(1)), Response.json({ ...page(2), latestSequence: 3 }),
    );
    const result = await hydrateRun(id);
    expect(result?.state.messages[0]?.text).toBe("12");
    // A concurrent write visible to the bounds query is not in these two pages.
    expect(result?.atSequence).toBe(2);
    expect(fetch.mock.calls.map(([path]) => path)).toEqual([
      `${url}/snapshot`, url, `${url}/events?after=0&limit=200`, `${url}/events?after=1&limit=200`,
    ]);
  });

  it.each([401, 403, 429])("does not amplify a denial into pagination (%d)", async (status) => {
    const fetch = responses(Response.json({ error: "DENIED" }, { status }));
    await expect(hydrateRun(id)).rejects.toMatchObject({ status });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("refuses a hole, a cross-run page or a page budget overrun rather than skipping events", async () => {
    for (const invalid of [
      { ...page(1), events: [message(2)] },
      { ...page(1), events: [{ ...message(1), runId: "other" }] },
      { ...page(1), events: [] },
    ]) {
      responses(Response.json(invalid));
      await expect(hydrateRunEvents(id)).rejects.toMatchObject({ code: "INVALID_HISTORY" });
    }
    responses(Response.json(page(1)));
    await expect(hydrateRunEvents(id, { maxPages: 1 })).rejects.toMatchObject({ code: "HISTORY_LIMIT" });
  });
});
