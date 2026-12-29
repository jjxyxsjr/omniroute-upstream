import { trackPendingRequest } from "@/lib/usageDb";
import type { PendingRequestIdentity } from "@/lib/usageDb";

export type { PendingRequestIdentity, PendingRequestOwner } from "@/lib/usageDb";

export type PendingCleanup = {
  model: string | null;
  provider: string | null;
  connectionId: string | null;
  pendingRequestId?: PendingRequestIdentity | null;
};

export function clearPendingRequestOnce(seen: { done: boolean }, c: PendingCleanup): void {
  if (seen.done) return;
  seen.done = true;
  trackPendingRequest(
    // fork-module(#434 typecheckStock): String() — the key builder template-literal'd
    // these anyway, so a null model keyed as "null" before and still does.
    String(c.model),
    String(c.provider),
    c.connectionId,
    false,
    undefined,
    c.pendingRequestId ?? undefined
  );
}
