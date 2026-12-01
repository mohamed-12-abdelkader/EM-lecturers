import { logger } from '../utils';

/** HTTP statuses worth retrying: rate limit and provider/gateway errors (incl. Cloudflare 52x). */
export function isTransientStatus(status: number): boolean {
  return status === 408 || status === 429 || (status >= 500 && status <= 599);
}

/**
 * fetch() that retries transient failures (429, 5xx, network errors) with backoff.
 * Non-transient responses (4xx) are returned at once so callers keep their handling.
 */
export async function fetchWithRetry(
  url: string,
  init: RequestInit,
  opts: { retries?: number; label?: string; delaysMs?: number[]; timeoutMs?: number } = {},
): Promise<Response> {
  const retries = opts.retries ?? 2;
  const delays = opts.delaysMs ?? [2000, 6000, 12000];
  let lastError: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const started = Date.now();
    try {
      // A provider call that hangs (gateway 520 after minutes) must not block the request.
      const response = await fetch(
        url,
        opts.timeoutMs ? { ...init, signal: AbortSignal.timeout(opts.timeoutMs) } : init,
      );
      const took = Date.now() - started;
      if (took > 20000) {
        logger.warn({ label: opts.label, status: response.status, ms: took }, 'slow provider call');
      }
      if (!isTransientStatus(response.status) || attempt === retries) return response;
      const retryAfter = Number(response.headers.get('retry-after'));
      const wait =
        Number.isFinite(retryAfter) && retryAfter > 0
          ? Math.min(retryAfter * 1000, 20000)
          : delays[attempt];
      logger.warn(
        { status: response.status, attempt: attempt + 1, label: opts.label },
        'transient API error — retrying',
      );
      await response.body?.cancel().catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, wait));
    } catch (error) {
      lastError = error;
      if (attempt === retries) throw error;
      logger.warn(
        { err: error, attempt: attempt + 1, label: opts.label },
        'network error — retrying',
      );
      await new Promise((resolve) => setTimeout(resolve, delays[attempt]));
    }
  }
  throw lastError ?? new Error('fetchWithRetry: no response');
}
