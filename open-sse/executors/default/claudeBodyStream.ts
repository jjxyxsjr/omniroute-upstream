/**
 * fork-module(#80 claudeBodyStream)
 *
 * #80 (nnd.27): claude-format outbound bodies carry the CLIENT's stream flag from translation,
 * but the executor-level stream decision (which may force upstream streaming for non-stream
 * clients — the drain-and-convert path) already drives headers/Accept and the SSE readiness
 * reader. Align the body with that decision or anthropic-compat upstreams answer JSON (body
 * wins) while the gateway consumes SSE — STREAM_EARLY_EOF (2026-09-16 trial catch). Idempotent
 * when no forcing is active: executor stream then equals the client stream the translator
 * already emitted.
 *
 * nnd.31: gated on targetFormat too — detectFormat's max_tokens heuristic misfires "claude" on
 * plain openai bodies (e.g. the azure param test), and the alignment only matters when the
 * outbound wire is actually claude-shaped. Hence both formats must say claude.
 */
export function alignClaudeBodyStreamFlag<T>(
  body: T,
  requestFormat: string,
  targetFormat: string,
  stream: boolean
): T {
  if (requestFormat !== "claude" || targetFormat !== "claude") return body;
  if (typeof body !== "object" || body === null || Array.isArray(body)) return body;
  return { ...(body as Record<string, unknown>), stream } as T;
}
