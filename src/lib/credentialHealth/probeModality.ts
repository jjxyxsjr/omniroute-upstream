/**
 * fork-module(#434 probeModalitySplit) — probe modality resolution for
 * credential-health checks (GitLab #440; #417 note 55680 forensics).
 *
 * A connection whose every model entry is a non-chat modality (rerank,
 * embeddings, …) cannot be probed with the generic chat pair (GET /models +
 * POST /chat/completions): a rerank endpoint 404s both, so the hourly sweep
 * wrote a 404 task_not_found wall line every hour and health state flipped on
 * noise. The probe must follow the connection's own modality — the upstream
 * gap #13070 (Responses-type connections probed with /chat/completions) is
 * the same shape and already fixed there.
 *
 * Pure on the connection row: no DB, no network. Fail-open — any chat-format
 * entry, an empty list, or an absent list reads as the chat modality so an
 * all-chat connection's probe sequence is byte-for-byte what it was.
 */

export type ProbeModality = "chat" | "rerank" | "embeddings";

export interface ProbeModelEntry {
  id?: string;
  apiFormat?: string | null;
}

const CHAT_FORMATS = new Set(["chat-completions", "chat", "responses", ""]);
const RERANK_FORMATS = new Set(["rerank"]);
const EMBEDDING_FORMATS = new Set(["embeddings", "embedding"]);

/** Map a single entry's apiFormat to a probe modality; unknown formats are skipped. */
function entryModality(apiFormat: string | null | undefined): ProbeModality | null {
  const fmt = typeof apiFormat === "string" ? apiFormat.trim().toLowerCase() : "";
  if (RERANK_FORMATS.has(fmt)) return "rerank";
  if (EMBEDDING_FORMATS.has(fmt)) return "embeddings";
  if (CHAT_FORMATS.has(fmt)) return "chat";
  return null;
}

/**
 * The probe modality for a connection's model entries. "chat" whenever ANY
 * entry is chat-shaped (a mixed connection still speaks chat), or when the
 * entries say nothing — only a list that is non-empty and entirely one
 * non-chat modality reroutes the probe.
 */
export function resolveProbeModality(input: {
  models?: ProbeModelEntry[] | null;
}): ProbeModality {
  const models = Array.isArray(input?.models) ? input.models : [];
  if (models.length === 0) return "chat";

  let rerank = 0;
  let embeddings = 0;
  for (const entry of models) {
    const modality = entryModality(entry?.apiFormat);
    if (modality === "chat") return "chat";
    if (modality === "rerank") rerank++;
    if (modality === "embeddings") embeddings++;
  }
  // No recognized format at all (operator free-text) → keep the chat probe.
  if (rerank === 0 && embeddings === 0) return "chat";
  return embeddings > 0 && rerank === 0 ? "embeddings" : "rerank";
}
