// fork-module(#80 claudeBodyStream): claude→claude bodies take the executor-level stream decision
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
