/** `fetch` with a hard timeout. Throws a `TimeoutError` when the time runs out. */
export async function fetchWithTimeout(
  doFetch: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const signal = AbortSignal.timeout(timeoutMs);
  return doFetch(url, { ...init, signal });
}
