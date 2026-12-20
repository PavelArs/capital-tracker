import { type AgentOptions, Agent as HttpAgent, globalAgent as httpGlobalAgent } from 'node:http';
import { Agent as HttpsAgent, globalAgent as httpsGlobalAgent } from 'node:https';
import type { AxiosRequestConfig } from 'axios';

// What the chain provider clients share: strict guards for the JSON they read, the bounds of
// every request they send, and the short form of a refusal their logs keep.

class InvalidResponse extends Error {}

export function invalid(): never {
  throw new InvalidResponse();
}
export function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : invalid();
}
export function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : invalid();
}
/** A whole number from 0 to `maximum`. */
export function integer(value: unknown, maximum: number): number {
  return Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= maximum
    ? (value as number)
    : invalid();
}

/** No redirect, a deadline on the whole answer, at most `maxBodyBytes`, every status answered. */
export function boundedRequest(timeoutMs: number, maxBodyBytes: number): AxiosRequestConfig {
  return {
    // axios' timeout is an idle timeout; the signal bounds the whole response.
    timeout: timeoutMs,
    signal: AbortSignal.timeout(timeoutMs),
    maxRedirects: 0,
    maxContentLength: maxBodyBytes,
    responseType: 'text',
    transformResponse: [(data: string) => data],
    validateStatus: () => true,
  };
}

/** Agents that open a new connection for every request (TRON-SYNC). */
export function newConnectionAgents() {
  return {
    httpAgent: new HttpAgent({ keepAlive: false, ...nodeProxy(httpGlobalAgent) }),
    httpsAgent: new HttpsAgent({ keepAlive: false, ...nodeProxy(httpsGlobalAgent) }),
  };
}

/**
 * PROXY-BUSY-LOOP: the proxy settings Node gave its own agent (NODE_USE_ENV_PROXY), for an
 * agent a client creates itself, so Node and not axios tunnels its requests too. Since Node
 * 26.15.0 a request through axios' tunnel can fail with "socket hang up" when the provider's TLS
 * reply arrives before the socket is handed over. Nothing without that setting: such an agent
 * then behaves as before. Every agent a provider client creates must take these.
 */
export function nodeProxy(agent: HttpAgent): Pick<AgentOptions, 'proxyEnv'> {
  // Node keeps every agent's options on it; the types declare them on https.Agent only.
  const proxyEnv = (agent as { options?: AgentOptions }).options?.proxyEnv;
  return proxyEnv ? { proxyEnv } : {};
}

export function errorCode(error: unknown): string {
  const failure = error as { code?: unknown; name?: unknown; cause?: { code?: unknown } };
  for (const value of [failure?.code, failure?.cause?.code, failure?.name])
    if (typeof value === 'string' && value) return value;
  return 'unknown error';
}

const LOGGED_CHARS = 160;
/**
 * The first characters of what a provider said, on one line. `redact` reads the whole answer, so
 * the line holds no part of anything it replaces, and no part of a placeholder ("<key>", "<id>").
 */
export function loggedDetail(detail: string, redact: (text: string) => string): string {
  // Redacted whole, then cut: a key that crossed the end of a redacted window stayed as it was,
  // and its start moved into the line when earlier replacements made the text shorter. The work
  // is bounded by the size limit of the answer. A placeholder split by the cut is dropped.
  const safe = redact(detail);
  const cut =
    safe.length > LOGGED_CHARS ? safe.slice(0, LOGGED_CHARS).replace(/<[a-z]*$/, '') : safe;
  return cut.replace(/\s+/g, ' ').trim();
}
