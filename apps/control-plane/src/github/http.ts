export class GitHubApiError extends Error {
  readonly status: number;
  constructor(message: string, status: number = 0) {
    super(message);
    this.name = "GitHubApiError";
    this.status = status;
  }
}

export interface FetchResponseLike {
  ok: boolean;
  status: number;
  headers?: { get(name: string): string | null };
  body?: AsyncIterable<Uint8Array> | null;
  json(): Promise<unknown>;
  text(): Promise<string>;
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<FetchResponseLike>;

// Fetch resolves at the headers. Keep the same deadline through the last byte,
// and bound the decoded body even for chunked responses without Content-Length.
export async function boundedGitHubRequest(
  fetchImpl: FetchLike,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<FetchResponseLike> {
  try {
    const response = await fetchImpl(url, { ...init, redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
    if (response.status === 204 && !response.body) return response;
    if (!response.body) throw new GitHubApiError("Missing GitHub response", response.status);
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of response.body) {
      bytes += chunk.length;
      if (bytes > 2 * 1024 * 1024) throw new GitHubApiError("GitHub response too large", 413);
      chunks.push(Buffer.from(chunk));
    }
    const text = Buffer.concat(chunks).toString("utf8");
    return { ok: response.ok, status: response.status, json: async () => JSON.parse(text), text: async () => text };
  } catch (error) {
    if (error instanceof GitHubApiError) throw error;
    throw new GitHubApiError("GitHub request failed");
  }
}
