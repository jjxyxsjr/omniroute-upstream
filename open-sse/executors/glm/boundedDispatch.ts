import { STREAM_READINESS_MAX_TIMEOUT_MS } from "../../config/constants.ts";
import {
  directFetchWithBoundedResponseStart,
  resolveDirectHeadersTimeoutMs,
  resolveNonStreamTotalBudgetMs,
} from "../../utils/directResponseStartTimeout.ts";

type GlmDispatch = (url: string, opts: RequestInit) => Promise<Response>;

/**
 * fork-module(#39 glmBoundedDispatch)
 * GLM's own fetch path (glm.ts never runs base.ts's execute loop, #7364). Streaming keeps its
 * readiness/deadline machinery untouched; a NON-stream request gets a response-start bound it
 * otherwise did not have (301s client-timeout hangs, 2026-09-03 storm's 17 rows).
 *
 * The bound is a TOTAL outer budget sized to the inner worst case, NOT a flat copy of the
 * pooled window: `dispatch` resolves to the ambient patched fetch (proxyFetch), whose direct
 * path already runs the two-segment logic (pooled poisoning probe → fresh socket up to the
 * stream-readiness ceiling). A flat 45s outer bound short-circuited all of that (2026-09-10
 * storm: 124KB context-handoff bodies on glm-5.3-flash). #96 binds the serialized body so the
 * floor carries the #88 volume tiers + reasoning-effort awareness.
 *
 * `dispatch` is the executor's guarded door (this.dispatchRequest — redirect/connect guard),
 * so BOTH arms keep it.
 */
export function dispatchGlmRequest(args: {
  url: string;
  fetchOpts: RequestInit;
  stream: boolean;
  dispatch: GlmDispatch;
}): Promise<Response> {
  // Not async on purpose: each arm returns the promise it was given, so neither adds a frame
  // over the inline form this replaced.
  if (args.stream) return args.dispatch(args.url, args.fetchOpts);
  const fetchOpts = args.fetchOpts;
  // #96: the floor carries the #88 volume tiers + reasoning-effort awareness
  // #53: TOTAL outer budget (pooled + fresh-socket ceiling + slack), never a flat copy
  return directFetchWithBoundedResponseStart(
    args.url,
    fetchOpts,
    (dispatchUrl, dispatchOpts) =>
      args.dispatch(dispatchUrl as string, dispatchOpts as RequestInit),
    resolveNonStreamTotalBudgetMs(
      resolveDirectHeadersTimeoutMs(
        process.env,
        typeof fetchOpts.body === "string" ? fetchOpts.body : null
      ),
      STREAM_READINESS_MAX_TIMEOUT_MS
    )
  );
}
