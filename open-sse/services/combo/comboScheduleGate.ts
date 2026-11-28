/**
 * comboScheduleGate.ts — combo 级时间窗开放控制（iid 258，nnd.50 批）。
 *
 * WHY THIS EXISTS: the operator wants per-combo restricted availability — the
 * concrete case is a new "promax" combo that must answer NOTHING during the
 * Beijing daytime peak (12:00–21:00) while staying fully available the rest of
 * the day. Upstream has no per-combo time-window concept: quota_schedules
 * gate quota POOLS at seat level (empty in production), and the anchor guard
 * seals seats via ISO rate_limited_until (a fake upstream state that would
 * poison reset-aware ordering and plannedBlackoutGate if abused for this).
 * A combo-level honest gate is the clean layer.
 *
 * UPGRADE-SAFETY CONTRACT (operator's #1 requirement, iid 258 note 26109):
 * everything lives in THIS file; the only production-tree touch is a 2-line
 * hook at handleComboChat's entry — the same new-file+two-line-hinge shape as
 * plannedBlackoutGate (#189), whose hinge has survived the nnd.48/nnd.49
 * upstream merges with zero conflicts (git -S: single introduction commit).
 *
 * CONFIG (combo record data JSON, whole-blob storage — no migration):
 *
 *   "schedule": {
 *     "block": [ { "days": "*", "start": "12:00", "end": "21:00", "timezone": "Asia/Shanghai" } ]
 *   }
 *
 *   - `allow` rows are also honored: any allow row flips the semantics to a
 *     whitelist (closed by default, allow windows open it) — verbatim
 *     resolveActiveSchedule semantics.
 *   - Window entry fields: `days` "*" | JS getDay() number[] (0=Sun); start/end
 *     "HH:MM" (or raw startMinute/endMinute numbers); `timezone` IANA, DEFAULT
 *     Asia/Shanghai (server clock is UTC — the upstream QuotaSchedule default
 *     of server-local would silently shift windows 8h here). A non-empty
 *     unknown zone is REJECTED at parse (entry dropped + warn): the engine's
 *     catch-and-fallback would otherwise silently shift the window into a real
 *     erroneous ban (F11, iid 260).
 *   - end <= start wraps past midnight (days refer to the START day) — same
 *     rule as quota_schedules.
 *
 * FAIL-OPEN: a missing/malformed schedule must NEVER change behavior — parse
 * errors, unknown shapes and even unexpected throws all fall through to null
 * (no gate). Per-entry: an invalid entry is dropped, not guessed into "*"
 * (dropped entries emit a console.warn so operator misconfigurations stay
 * visible — fail-open means requests pass, never that the config is ignored
 * silently). KILL SWITCH: OMNIROUTE_COMBO_SCHEDULE_GATE=off bypasses the whole
 * module.
 *
 * RESPONSE (window hit, before any upstream call): honest retryable 429 in the
 * plannedBlackoutGate family (#89 exit B → nnd.30 #161 → nnd.44①c) — standard
 * Retry-After header, diagnostics body, Beijing wall-clock recovery hint.
 * Never silently reroutes: "禁止" must be a deterministic refusal.
 */
import {
  resolveActiveSchedule,
  secondsUntilNextWindow,
  MINUTES_PER_DAY,
} from "../../../src/lib/quota/schedules.ts";
import type { QuotaSchedule } from "../../../src/lib/quota/schedules.ts";
import { errorResponseWithComboDiagnostics } from "../../utils/error.ts";
import type { ComboLike } from "./types.ts";

/** Production-fork semantic: BJ is the operator clock (host runs UTC). */
const DEFAULT_TIMEZONE = "Asia/Shanghai";

/**
 * F11 (iid 260): IANA zone allow-list, computed once. A non-empty unknown
 * timezone must NOT be passed through to the engine: its localDayAndMinute
 * catches the Intl throw and falls back to server-local (UTC on the production
 * host), which silently shifts the configured window by hours and can produce
 * real erroneous bans — a direct violation of this module's fail-open contract.
 * `Intl.supportedValuesOf` is ES2022; the typeof guard keeps pre-ES2022
 * runtimes on the probe path instead of crashing the module.
 */
type IntlWithSupportedValues = typeof Intl & { supportedValuesOf?: (key: string) => string[] };
const SUPPORTED_TIMEZONES: readonly string[] | null =
  typeof (Intl as IntlWithSupportedValues).supportedValuesOf === "function"
    ? (Intl as IntlWithSupportedValues).supportedValuesOf("timeZone")
    : null;

/** "Mars/Olympus" → false; "Asia/Shanghai" → true; "UTC" → true (special value). */
function isKnownIanaTimezone(tz: string): boolean {
  if (SUPPORTED_TIMEZONES === null) return probeTimezone(tz);
  return SUPPORTED_TIMEZONES.includes(tz) || probeTimezone(tz);
}

/**
 * Probe fallback for zones the canonical list omits but this runtime still
 * resolves (ES2022 special values like "UTC"/"GMT" are absent from
 * supportedValuesOf yet honored by the engine's Intl.DateTimeFormat). A zone
 * that constructs here can never trigger the engine's server-local fallback —
 * so passing it through keeps 宁放行不误禁 without re-introducing the shift.
 */
function probeTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** Kill switch: set OMNIROUTE_COMBO_SCHEDULE_GATE=off to bypass the whole gate. */
function gateDisabledByEnv(): boolean {
  return (
    String(process.env.OMNIROUTE_COMBO_SCHEDULE_GATE ?? "")
      .trim()
      .toLowerCase() === "off"
  );
}

interface ParsedWindow {
  mode: "allow" | "block";
  days: number[];
  startMinute: number;
  endMinute: number;
  timezone: string;
}

/** "12:00" → 720; rejects 24:00+, "9:5", non-strings, negatives. */
function parseHHMM(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const m = value.match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 23 || min > 59) return null;
  return h * 60 + min;
}

/** "*" → every day; number[] (0..6, JS getDay) or "0,1,2" CSV accepted. */
function parseDays(value: unknown): number[] | null {
  if (value === "*") return [0, 1, 2, 3, 4, 5, 6];
  if (Array.isArray(value)) {
    const days = value.map((d) => (typeof d === "number" && Number.isInteger(d) ? d : -1));
    if (days.some((d) => d < 0 || d > 6)) return null;
    return days.length > 0 ? [...new Set(days)].sort((a, b) => a - b) : null;
  }
  if (typeof value === "string") {
    const parts = value.split(",").map((s) => s.trim());
    const days = parts.map((s) => (/^\d$/.test(s) ? Number(s) : -1));
    if (days.some((d) => d < 0 || d > 6)) return null;
    return [...new Set(days)].sort((a, b) => a - b);
  }
  return null;
}

/**
 * Parse-layer contract (F10/F11, iid 260): a dropped entry warns with the combo
 * name — a misconfigured window must stay visible in the logs instead of
 * silently changing (or not changing) behavior. Fail-open: requests pass.
 */
function warnEntryDropped(comboName: string | undefined, mode: string, reason: string): void {
  console.warn(
    `[comboScheduleGate] combo "${comboName ?? "unknown"}": dropped ${mode} schedule entry — ` +
      `${reason} (fail-open: window ignored, requests pass)`
  );
}

/** One entry → QuotaSchedule-compatible shape; null when the entry is invalid. */
function parseWindowEntry(
  mode: "allow" | "block",
  entry: unknown,
  comboName?: string
): ParsedWindow | null {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
  const raw = entry as Record<string, unknown>;
  const days = parseDays(raw.days);
  if (!days) return null;
  const startMinute =
    typeof raw.startMinute === "number" && Number.isInteger(raw.startMinute)
      ? raw.startMinute
      : parseHHMM(raw.start);
  const endMinute =
    typeof raw.endMinute === "number" && Number.isInteger(raw.endMinute)
      ? raw.endMinute
      : parseHHMM(raw.end);
  if (
    startMinute === null ||
    endMinute === null ||
    startMinute < 0 ||
    startMinute >= MINUTES_PER_DAY ||
    endMinute <= 0 ||
    endMinute > MINUTES_PER_DAY
  )
    return null;
  // F10 (iid 260): start === end is a zero-length window by intent, but the
  // upstream engine reads end <= start as "wrap past midnight" — with days "*"
  // that silently turns "12:00-12:00" into a 24h all-day ban (a real erroneous
  // block). The operator cannot have meant that: drop the entry, warn, pass.
  if (startMinute === endMinute) {
    warnEntryDropped(
      comboName,
      mode,
      `start === end (${startMinute}) is a zero window; the engine would wrap it into a 24h block`
    );
    return null;
  }
  const requestedTz = typeof raw.timezone === "string" ? raw.timezone.trim() : "";
  if (requestedTz && !isKnownIanaTimezone(requestedTz)) {
    // F11 (iid 260): an unknown zone string would not throw downstream — the
    // engine's localDayAndMinute catches and falls back to server-local (UTC
    // host), silently shifting the window by hours into a real erroneous ban.
    // Drop the entry (fail-open: requests pass) instead of passing it through.
    warnEntryDropped(
      comboName,
      mode,
      `unknown IANA timezone "${requestedTz}" would silently shift the window via the engine's server-local fallback`
    );
    return null;
  }
  return { mode, days, startMinute, endMinute, timezone: requestedTz || DEFAULT_TIMEZONE };
}

/**
 * Combo record `schedule` field → QuotaSchedule-compatible list for the
 * upstream engine. Only valid entries survive; with none valid the gate is a
 * no-op (fail-open). Zero-window configs ({"block":[]}) also no-op.
 */
function parseComboSchedule(rawSchedule: unknown, comboName?: string): QuotaSchedule[] | null {
  if (!rawSchedule || typeof rawSchedule !== "object" || Array.isArray(rawSchedule)) return null;
  const out: QuotaSchedule[] = [];
  let index = 0;
  for (const mode of ["allow", "block"] as const) {
    const rows = (rawSchedule as Record<string, unknown>)[mode];
    if (!Array.isArray(rows)) continue;
    for (const entry of rows) {
      const w = parseWindowEntry(mode, entry, comboName);
      if (!w) continue;
      // Only isScheduleActive/resolveActiveSchedule fields matter; the rest are
      // neutral fills required by the QuotaSchedule type.
      out.push({
        id: `combo-schedule-${mode}-${index++}`,
        poolId: "combo-schedule",
        days: w.days,
        startMinute: w.startMinute,
        endMinute: w.endMinute,
        timezone: w.timezone,
        mode: w.mode,
        reserves: [],
        budgetWindow: "daily",
        priority: 0,
        enabled: true,
      });
    }
  }
  return out.length > 0 ? out : null;
}

/** Minute-of-day 1260 → "21:00" (wall clock as configured). */
function formatMinute(minute: number): string {
  const h = Math.floor(minute / 60) % 24;
  const m = minute % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

/** Seconds until `minuteOfDay` next happens in local wall time (minute-precision). */
function secondsUntilMinuteOfDay(minuteOfDay: number, nowMinuteOfDay: number): number {
  let delta = minuteOfDay - nowMinuteOfDay;
  if (delta <= 0) delta += MINUTES_PER_DAY;
  return delta * 60;
}

/**
 * The gate. Returns an honest 429 Response when the combo is schedule-blocked
 * at `nowMs`, null otherwise (pass-through). Never throws.
 */
export async function comboScheduleGateResponse(
  combo: ComboLike | null | undefined,
  nowMs: number = Date.now()
): Promise<Response | null> {
  try {
    if (gateDisabledByEnv()) return null;
    const rawSchedule = (combo as { schedule?: unknown } | null | undefined)?.schedule;
    const comboName =
      combo && typeof (combo as { name?: unknown }).name === "string"
        ? (combo as { name: string }).name
        : "unknown-combo";
    const schedules = parseComboSchedule(rawSchedule, comboName);
    if (!schedules) return null;

    const verdict = resolveActiveSchedule(schedules, nowMs);
    if (verdict.kind !== "closed") return null; // active | unscheduled → pass

    const localNow = (() => {
      // Mirror localDayAndMinute via the verdict schedule's own tz (all our
      // windows carry the same DEFAULT_TIMEZONE unless configured otherwise).
      const tz = verdict.schedule?.timezone ?? DEFAULT_TIMEZONE;
      const parts = new Intl.DateTimeFormat("en-US", {
        timeZone: tz,
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      }).formatToParts(new Date(nowMs));
      const hour = Number(parts.find((p) => p.type === "hour")?.value);
      const minute = Number(parts.find((p) => p.type === "minute")?.value);
      return (hour % 24) * 60 + minute || 0;
    })();

    let retryAfterSeconds: number | undefined;
    let windowText: string;
    let recoveryAt: string;
    let reasonText: string;
    if (verdict.reason === "blackout" && verdict.schedule) {
      // Blocked inside a block window: recovery = the window's end wall clock.
      retryAfterSeconds = secondsUntilMinuteOfDay(verdict.schedule.endMinute, localNow);
      windowText = `${formatMinute(verdict.schedule.startMinute)}–${formatMinute(verdict.schedule.endMinute)}`;
      recoveryAt = formatMinute(verdict.schedule.endMinute);
      reasonText = "scheduled blackout window";
    } else {
      // Whitelist semantics: closed because no allow window is open right now.
      retryAfterSeconds = verdict.retryAfterSeconds ?? secondsUntilNextWindow(schedules, nowMs);
      const openWindows = schedules
        .filter((s) => s.mode === "allow")
        .map((s) => `${formatMinute(s.startMinute)}–${formatMinute(s.endMinute)}`)
        .join(", ");
      windowText = openWindows || "configured allow windows";
      recoveryAt = "next allow window";
      reasonText = "outside its configured allow windows";
    }
    if (!Number.isFinite(retryAfterSeconds) || (retryAfterSeconds ?? 0) < 1) retryAfterSeconds = 60;

    const tz = verdict.schedule?.timezone ?? DEFAULT_TIMEZONE;
    const message =
      `Combo "${comboName}" is time-gated (${reasonText}: ${windowText} ${tz}) — ` +
      `recovers at ${recoveryAt} — retry after ${retryAfterSeconds}s`;
    return errorResponseWithComboDiagnostics(
      429,
      message,
      {
        poolSize: 0,
        attempted: 0,
        excluded: [],
        attemptOrder: [],
        terminalReason: "combo_schedule_blocked",
        recovery: {
          action: "wait",
          next_step: `组合 ${comboName} 处于时间窗禁用时段（${windowText} ${tz}），约 ${retryAfterSeconds}s 后恢复，届时重试`,
          retry_after_seconds: retryAfterSeconds,
        },
      },
      {
        code: "COMBO_SCHEDULED_BLACKOUT",
        type: "rate_limit_error",
        retryAfterSeconds,
      }
    );
  } catch {
    return null; // fail-open by contract: the gate must never create a new failure mode
  }
}
