/**
 * fork-module(#61 maxTokens400Forensics) ④ — the forensic trail for a
 * max_tokens 4xx that upstream's `applyMaxTokensRecovery` returns silently.
 *
 * History. nnd.22 ② (#54) carried its own clamp-and-retry block in base.ts,
 * ahead of upstream's. nnd.24 ④ (#61) added two warn branches to it after the
 * 2026-09-11 production suppression left no evidence: the real Ark body escapes
 * `<=` as `\u003c=`, no ceiling parsed, and nothing was logged. Upstream
 * (PR #18407, ba23bdb1b0) now owns the mechanism — clamp-and-retry, learning,
 * 400 and 422, a bounded error-body read, a fingerprint-ordered retry body —
 * so the inline block is retired (nnd.52).
 *
 * What upstream covers itself, and this leaf therefore does NOT repeat:
 *   - retry path: info "Upstream 400 rejected max_tokens on … — clamped to …
 *     and retrying (learned for …)";
 *   - ceiling advertised but the body is already within it: info "… advertised a
 *     max_tokens ceiling of N on … — body already within it, not retrying (…)".
 * What it leaves silent — and the only reason this leaf exists:
 *   - a 4xx that mentions max_tokens with NO parseable ceiling (unparseable
 *     wording, or an empty/unreadable error body). That silence is exactly how
 *     the 9-11 suppression went unnoticed.
 *
 * Logged at warn, tag MAX_TOKENS, same wording as the retired inline branch.
 * Wired from ONE place: base.ts, right after upstream's recovery call (the touchpoint
 * there carries the `maxTokens400Forensics` touchpoint marker).
 * Best-effort by contract: nothing here may fail the request it observes.
 */
import { HTTP_STATUS } from "../config/constants.ts";
import { parseMaxTokensCeiling } from "../services/learnedMaxTokensCaps.ts";
import { readResponseTextWithinCap } from "../utils/responseBodyCap.ts";

type ForensicsLog = { warn?: (tag: string, message: string) => void } | null;

export async function warnUnparsedMaxTokensRejection(params: {
  /** The final response of the attempt (after upstream's recovery ran). Unconsumed. */
  response: Response;
  url: string;
  /** The outbound body, for the reported max_tokens value. */
  body: unknown;
  log?: ForensicsLog;
}): Promise<void> {
  const { response, url, body, log } = params;
  try {
    if (!log?.warn) return;
    if (
      response.status !== HTTP_STATUS.BAD_REQUEST &&
      response.status !== HTTP_STATUS.UNPROCESSABLE_ENTITY
    ) {
      return;
    }
    if (!body || typeof body !== "object") return;
    // An unreadable body carries no text to report — same silence as the retired branch.
    const errText = await readResponseTextWithinCap(response.clone()).catch(() => "");
    if (!/max_tokens/i.test(errText) || parseMaxTokensCeiling(errText) !== null) return;
    log.warn(
      "MAX_TOKENS",
      `Upstream ${response.status} mentioned max_tokens but no ceiling parsed on ${url} — errText head: ${errText.slice(0, 200) || "(empty)"}. Body: max_tokens=${JSON.stringify((body as Record<string, unknown>).max_tokens)}`
    );
  } catch {
    // A forensic hook never breaks the request it observes (consumed body, throwing logger).
  }
}
