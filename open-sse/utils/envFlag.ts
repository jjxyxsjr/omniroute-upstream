/**
 * envFlag.ts — single source of truth for boolean env flag parsing across
 * fork modules (iid 260 audit #18: four implementations had already drifted —
 * one honored "yes", one dropped "on", one warned on unknown values).
 *
 * Canonical vocabulary: truthy = 1 / true / on; falsy = 0 / false / off.
 * Unset or unrecognized resolves to "unset" — the caller decides its own
 * default (opt-in gates default off, kill-switch gates default on).
 *
 * fork-module(#205 envFlag) — consolidates the drifted implementations
 */
export type EnvFlagResolution = "on" | "off" | "unset";

export function resolveEnvFlag(raw: string | undefined | null): EnvFlagResolution {
  if (typeof raw !== "string" || raw.trim() === "") return "unset";
  const n = raw.trim().toLowerCase();
  if (n === "1" || n === "true" || n === "on") return "on";
  if (n === "0" || n === "false" || n === "off") return "off";
  return "unset";
}

/** Opt-in gate helper: on only for canonical truthy values. */
export function isEnvFlagOn(raw: string | undefined | null): boolean {
  return resolveEnvFlag(raw) === "on";
}
