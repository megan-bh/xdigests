/**
 * Operational counters as single-line JSON on stdout. Railway keeps the logs,
 * so `evt=llm_spend` / `evt=external_api_error` are greppable there with no
 * extra backend.
 *
 * Every function is boring on purpose — no aggregation, no async, never
 * throws: emitting a metric must never break the request path.
 */

function emit(evt: string, data: Record<string, unknown>): void {
  try {
    console.log(JSON.stringify({ evt, ts: new Date().toISOString(), ...data }));
  } catch {
    // Serialising a cyclic value shouldn't take down the request.
  }
}

/** Categorization backlog size at the start of a run. */
export function recordCategorizationBacklog(userId: string, pending: number): void {
  emit('categorization_backlog', { userId, pending });
}

/** One AI call (see src/lib/ai/client.ts). Pass `usage.total_tokens` when the API returns it. */
export function recordLlmSpend(userId: string, operation: string, tokens?: number): void {
  emit('llm_spend', { userId, operation, tokens: tokens ?? null });
}

/** Wall time of a route handler, in milliseconds. */
export function recordRouteLatency(route: string, method: string, status: number, ms: number): void {
  emit('route_latency', { route, method, status, ms });
}

/** One failed call to an external API. `operation` names it, e.g. 'embeddings.batch'. */
export function recordExternalApiError(operation: string, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  const status = (error as { status?: number } | null)?.status;
  emit('external_api_error', { operation, message, status: status ?? null });
}
