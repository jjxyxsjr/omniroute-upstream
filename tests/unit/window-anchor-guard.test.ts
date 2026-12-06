/**
 * nnd.44 ① (iid 231): windowAnchorGuard pure classification + the planned
 * blackout encoding discriminator. Pure logic only — no DB, no scheduler.
 * nnd.56 (#211): weekend stand-down, minute-aligned release, fromMs honoured,
 * host-parity ban record, config validation.
 */
import assert from "node:assert/strict";
import test from "node:test";

const {
  classifyAnchorPlan,
  formatBanRecord,
  isInsideAnchorActionWindow,
  isKnownWeekendPolicy,
  isValidTimeZone,
  isWeekendDay,
  resolveWindowAnchorGuardConfig,
  runWindowAnchorGuardTick,
} = await import("../../src/sse/services/windowAnchorGuard.ts");
const { isPlannedBlackoutRateLimitedUntil } =
  await import("../../open-sse/services/accountFallback.ts");
const { localDayAndMinute } = await import("../../src/lib/quota/schedules.ts");

// 2026-11-12T02:00:00+08:00 = 2026-11-11T18:00:00Z — 02:00 Beijing (a Thursday).
const NOW_MS = Date.parse("2026-11-11T18:00:00Z");
const CONFIG = resolveWindowAnchorGuardConfig({});
const BAN_CONFIG = resolveWindowAnchorGuardConfig({ WINDOW_ANCHOR_GUARD_WEEKENDS: "ban" });

// Beijing-calendar days around the NOW_MS base: Thu 11-12, Fri 11-13, Sat 11-14,
// Sun 11-15, Mon 11-16.
function beijingMs(isoDay: string, hhmmss: string): number {
  return Date.parse(`${isoDay}T${hhmmss}+08:00`);
}
function atBeijing(hhmm: string, dayOffsetDays = 0): number {
  // Base midnight is the BJ day of NOW (2026-11-12T00:00+08:00).
  return Date.parse("2026-11-12T00:00:00+08:00") + dayOffsetDays * 86400_000 + hhToMs(hhmm);
}
function hhToMs(hhmm: string): number {
  const [h, m] = hhmm.split(":").map(Number);
  return (h * 60 + m) * 60_000;
}

test("config defaults mirror the operator-ratified guard shape", () => {
  const config = resolveWindowAnchorGuardConfig({});
  assert.deepEqual(config.providers, ["glm-cn"]);
  assert.equal(config.timezone, "Asia/Shanghai");
  assert.equal(config.anchorMinute, 360); // 06:00
  assert.equal(config.releaseMinute, 355); // 05:55
  assert.equal(config.leadMinutes, 15);
  assert.equal(config.windowMs, 5 * 3_600_000);
  assert.equal(config.weekendPolicy, "skip"); // operator 2026-12-06: no weekend blackout
});

test("weekend policy parses 'ban' opt-in, anything else falls back to 'skip', typos are detectable", () => {
  assert.equal(
    resolveWindowAnchorGuardConfig({ WINDOW_ANCHOR_GUARD_WEEKENDS: "ban" }).weekendPolicy,
    "ban"
  );
  assert.equal(
    resolveWindowAnchorGuardConfig({ WINDOW_ANCHOR_GUARD_WEEKENDS: " BAN " }).weekendPolicy,
    "ban"
  );
  for (const raw of ["", "nonsense", "1", "true", "on"]) {
    assert.equal(
      resolveWindowAnchorGuardConfig({ WINDOW_ANCHOR_GUARD_WEEKENDS: raw }).weekendPolicy,
      "skip",
      raw
    );
  }
  assert.equal(isKnownWeekendPolicy(undefined), true);
  assert.equal(isKnownWeekendPolicy(""), true);
  assert.equal(isKnownWeekendPolicy(" skip "), true);
  assert.equal(isKnownWeekendPolicy("ban"), true);
  for (const raw of ["1", "true", "on", "no"]) assert.equal(isKnownWeekendPolicy(raw), false, raw);
});

test("an unknown anchor timezone falls back to the default instead of server-local time", () => {
  assert.equal(isValidTimeZone("Asia/Shanghai"), true);
  assert.equal(isValidTimeZone("UTC"), true);
  assert.equal(isValidTimeZone("Mars/Olympus"), false);
  assert.equal(isValidTimeZone(""), false);
  const config = resolveWindowAnchorGuardConfig({ WINDOW_ANCHOR_GUARD_TIMEZONE: "Mars/Olympus" });
  assert.equal(config.timezone, "Asia/Shanghai");
  // End to end: with the bad zone, Saturday 01:00 BJ is still recognised as the weekend
  // (a UTC fallback would call it Friday 17:00 and ban).
  assert.equal(localDayAndMinute(beijingMs("2026-11-14", "01:00:00"), config.timezone).day, 6);
});

test("weekend day keys off the Beijing calendar day, not UTC", () => {
  const day = (ms: number) => localDayAndMinute(ms, "Asia/Shanghai").day;
  // Sat 2026-11-14 01:30 BJ = Fri 2026-11-13 17:30Z — UTC says Friday, Beijing says Saturday.
  assert.equal(isWeekendDay(day(beijingMs("2026-11-14", "01:30:00"))), true);
  assert.equal(isWeekendDay(day(beijingMs("2026-11-15", "05:50:00"))), true); // Sun
  assert.equal(isWeekendDay(day(beijingMs("2026-11-16", "00:50:00"))), false); // Mon 00:50
  assert.equal(isWeekendDay(day(beijingMs("2026-11-13", "03:00:00"))), false); // Fri night
  assert.equal(isWeekendDay(day(beijingMs("2026-11-12", "03:00:00"))), false); // Thu
});

test("action window is [00:45, 06:00) Beijing by default", () => {
  assert.equal(isInsideAnchorActionWindow(44, CONFIG), false);
  assert.equal(isInsideAnchorActionWindow(45, CONFIG), true);
  assert.equal(isInsideAnchorActionWindow(300, CONFIG), true);
  assert.equal(isInsideAnchorActionWindow(359, CONFIG), true);
  assert.equal(isInsideAnchorActionWindow(360, CONFIG), false);
});

// ── Tick behaviour: everything below drives the real tick with injected state ──

interface TickConnection {
  name?: string;
  rateLimitedUntil?: string | number | null;
  resetAtMs?: number | null;
}

function tickDeps(nowMs: number, config = CONFIG, connection: TickConnection = {}) {
  const log: string[] = [];
  const writes: Array<{ id: string; until: string }> = [];
  const records: string[] = [];
  let loads = 0;
  return {
    log,
    writes,
    records,
    loads: () => loads,
    deps: {
      nowMs,
      config,
      logger: { info: (m: string) => log.push(m), warn: (m: string) => log.push(m) },
      loadConnections: async () => {
        loads += 1;
        return [
          {
            id: "c1",
            name: connection.name ?? "nnd_a",
            rateLimitedUntil: connection.rateLimitedUntil ?? null,
          },
        ];
      },
      loadSnapshots: async () => {
        loads += 1;
        // Idle account by default: no session snapshot → a weekday bans it from 00:55.
        return new Map([["c1", { resetAtMs: connection.resetAtMs ?? null, createdAtMs: null }]]);
      },
      writeBlackout: async (id: string, until: string) => {
        writes.push({ id, until });
        return true;
      },
      recordBan: (line: string) => {
        records.push(line);
      },
    },
  };
}

test("Saturday night: an idle account a weekday would ban stays untouched — no DB reads, no writes", async () => {
  const t = tickDeps(beijingMs("2026-11-14", "01:00:00")); // Sat 01:00 BJ
  const r = await runWindowAnchorGuardTick(t.deps);
  assert.equal(r.inWindow, true);
  assert.equal(r.weekendSkip, true);
  assert.equal(r.written, 0);
  assert.deepEqual(t.writes, []);
  assert.deepEqual(t.records, []);
  assert.equal(t.loads(), 0, "weekend stand-down must not touch the DB");
  assert.ok(t.log.some((m) => m.includes("weekend") && m.includes("Sat")));
});

test("Sunday night (whole window 00:45–05:59): no writes either", async () => {
  for (const hhmmss of ["00:45:00", "03:00:00", "05:59:00"]) {
    const t = tickDeps(beijingMs("2026-11-15", hhmmss));
    const r = await runWindowAnchorGuardTick(t.deps);
    assert.equal(r.weekendSkip, true, hhmmss);
    assert.equal(r.written, 0, hhmmss);
    assert.equal(t.loads(), 0, hhmmss);
  }
});

test("Friday night is NOT a weekend: idle account is banned as before, with a host-parity record", async () => {
  const t = tickDeps(beijingMs("2026-11-13", "01:00:00"));
  const r = await runWindowAnchorGuardTick(t.deps);
  assert.equal(r.weekendSkip, false);
  assert.equal(r.written, 1);
  assert.equal(t.loads(), 2);
  // Ban releases at Friday 05:55 BJ (= 2026-11-12T21:55:00Z), minute-aligned.
  assert.equal(t.writes[0]?.until, "2026-11-12T21:55:00.000Z");
  assert.equal(t.records.length, 1);
  assert.match(
    t.records[0] as string,
    /^\[2026-11-13 01:00:00 BJ\] ✍️ nnd_a（.*） 已封至 05:55（原 无）｜ /
  );
});

test("Monday 00:50 is NOT a weekend and honours the ratified 00:55 ban-from: weekday path, no write yet", async () => {
  const t = tickDeps(beijingMs("2026-11-16", "00:50:00"));
  const r = await runWindowAnchorGuardTick(t.deps);
  assert.equal(r.inWindow, true);
  assert.equal(r.weekendSkip, false);
  assert.equal(t.loads(), 2, "weekday path still reads state");
  assert.equal(r.written, 0, "00:50 < 00:55 ban-from → nothing written");
  assert.ok(t.log.some((m) => m.includes("not yet")));
  assert.ok(!t.log.some((m) => m.includes("weekend")));
});

test("Monday 00:55 bans — the ban-from moment is reached", async () => {
  const t = tickDeps(beijingMs("2026-11-16", "00:55:07"));
  const r = await runWindowAnchorGuardTick(t.deps);
  assert.equal(r.weekendSkip, false);
  assert.equal(r.written, 1);
  assert.equal(t.writes[0]?.until, "2026-11-15T21:55:00.000Z"); // Mon 05:55 BJ
});

test("WINDOW_ANCHOR_GUARD_WEEKENDS=ban restores the old behaviour on Saturday", async () => {
  const t = tickDeps(beijingMs("2026-11-14", "01:00:00"), BAN_CONFIG);
  const r = await runWindowAnchorGuardTick(t.deps);
  assert.equal(r.weekendSkip, false);
  assert.equal(r.written, 1);
});

test("outside the action window the tick stays a silent no-op on weekends too", async () => {
  const t = tickDeps(beijingMs("2026-11-14", "12:00:00")); // Sat noon
  const r = await runWindowAnchorGuardTick(t.deps);
  assert.equal(r.ticked, true);
  assert.equal(r.inWindow, false);
  assert.equal(r.weekendSkip, false);
  assert.equal(t.loads(), 0);
  assert.deepEqual(t.log, []);
});

test("release is minute-aligned and the stored ban is not rewritten on later ticks", async () => {
  // Tick at 01:00:07 — without alignment the release would carry :00.007… and every
  // later tick would see the stored value as "not yet covered" and rewrite it.
  const first = tickDeps(beijingMs("2026-11-13", "01:00:07"));
  await runWindowAnchorGuardTick(first.deps);
  assert.equal(first.writes[0]?.until, "2026-11-12T21:55:00.000Z");
  const second = tickDeps(beijingMs("2026-11-13", "01:01:07"), CONFIG, {
    rateLimitedUntil: first.writes[0]?.until,
  });
  const r = await runWindowAnchorGuardTick(second.deps);
  assert.equal(r.written, 0);
  assert.equal(r.skipped, 1);
  assert.deepEqual(second.writes, []);
  assert.deepEqual(second.records, [], "a rewrite must not produce a second ban record");
});

test("snapping the release does not move the anchor: a window ending 06:00:30 is still safe", () => {
  for (const [hhmmss, kind] of [
    ["05:56:00", "safe"],
    ["06:00:30", "safe"],
    ["06:01:00", "ruined"],
  ] as const) {
    const nowMs = beijingMs("2026-11-13", "02:00:30");
    const { minute } = localDayAndMinute(nowMs, "Asia/Shanghai");
    const plan = classifyAnchorPlan({
      nowMs,
      config: CONFIG,
      nowMinuteOfDay: minute,
      resetAtMs: beijingMs("2026-11-13", hhmmss),
    });
    assert.equal(plan.kind, kind, hhmmss);
  }
});

test("ban record matches the host morning-verify line format (who banned when, until when, over what)", () => {
  const line = formatBanRecord(
    beijingMs("2026-12-07", "01:47:38"),
    "Asia/Shanghai",
    "nnd_13360006821",
    "2026-12-06T21:55:00.000Z",
    beijingMs("2026-12-07", "04:30:00"),
    "R in danger zone — ban now"
  );
  // glm-anchor-guard.js morning(): /^\[([\d-]+ [\d:]+) BJ\] ✍️ (\S+?)（.*已封至/
  const m = line.match(
    /^\[([\d-]+ [\d:]+) BJ\] ✍️ (\S+?)（.*已封至 (\d\d:\d\d)（原 (\S+)）｜ (.*)$/
  );
  assert.ok(m, line);
  assert.equal(m[1], "2026-12-07 01:47:38");
  assert.equal(m[2], "nnd_13360006821");
  assert.equal(m[3], "05:55");
  assert.equal(m[4], "04:30");
  assert.equal(m[5], "R in danger zone — ban now");
  // No previous ban → 原 无; midnight is spelled 00 (not 24) in the stamp.
  assert.match(
    formatBanRecord(
      beijingMs("2026-12-07", "00:55:00"),
      "Asia/Shanghai",
      "nnd_x",
      "2026-12-06T21:55:00.000Z",
      null,
      "n"
    ),
    /^\[2026-12-07 00:55:00 BJ\] ✍️ nnd_x（.*） 已封至 05:55（原 无）｜ n$/
  );
});

// ── Classification (nnd.44, unchanged semantics) ──────────────────────────────

test("R NULL or stale parks the idle account from night start (00:55)", () => {
  for (const resetAtMs of [null, NOW_MS - 1, NOW_MS + 6 * 3_600_000]) {
    const plan = classifyAnchorPlan({
      nowMs: NOW_MS,
      config: CONFIG,
      nowMinuteOfDay: 120, // 02:00 BJ
      resetAtMs,
    });
    assert.equal(plan.kind, "ban", `reset=${resetAtMs}`);
    if (plan.kind === "ban") {
      // 00:55 the same BJ night
      assert.equal(plan.fromMs, atBeijing("00:55"));
      assert.equal(plan.releaseMs, atBeijing("05:55"));
    }
  }
});

test("R in the danger zone bans from R minus lead minutes", () => {
  // R=02:05 → banFrom=01:50, already past now (02:00) → immediate ban
  const reset = atBeijing("02:05");
  const plan = classifyAnchorPlan({
    nowMs: NOW_MS,
    config: CONFIG,
    nowMinuteOfDay: 120,
    resetAtMs: reset,
  });
  assert.equal(plan.kind, "ban");
  if (plan.kind === "ban") assert.equal(plan.fromMs, reset - 15 * 60_000);
});

test("R still in the future but inside tonight's danger zone reports a future ban", () => {
  const reset = atBeijing("04:30");
  const plan = classifyAnchorPlan({
    nowMs: NOW_MS,
    config: CONFIG,
    nowMinuteOfDay: 120,
    resetAtMs: reset,
  });
  assert.equal(plan.kind, "future");
  if (plan.kind === "future") assert.equal(plan.banFromMs, reset - 15 * 60_000);
});

test("R ending in the (05:55, 06:00] seam is naturally safe", () => {
  for (const hhmm of ["05:56", "06:00"]) {
    const plan = classifyAnchorPlan({
      nowMs: NOW_MS,
      config: CONFIG,
      nowMinuteOfDay: 120,
      resetAtMs: atBeijing(hhmm),
    });
    assert.equal(plan.kind, "safe", hhmm);
  }
});

test("R outliving the anchor marks the night ruined — no action", () => {
  const plan = classifyAnchorPlan({
    nowMs: NOW_MS,
    config: CONFIG,
    nowMinuteOfDay: 120,
    // R=06:30 — inside the 5h staleness bound (now+5h=07:00) but past the
    // 06:00 anchor: the current window will still cover the ball tonight.
    resetAtMs: atBeijing("06:30"),
  });
  assert.equal(plan.kind, "ruined");
});

test("planned blackout discriminator keys off the raw encoding", () => {
  assert.equal(isPlannedBlackoutRateLimitedUntil("2026-11-12T05:55:00.000Z"), true);
  assert.equal(isPlannedBlackoutRateLimitedUntil("1781696905131"), false); // epoch string
  assert.equal(isPlannedBlackoutRateLimitedUntil("1781696905131.0"), false); // decimal tail
  assert.equal(isPlannedBlackoutRateLimitedUntil(1781696905131), false); // number
  assert.equal(isPlannedBlackoutRateLimitedUntil(""), false);
  assert.equal(isPlannedBlackoutRateLimitedUntil(null), false);
  assert.equal(isPlannedBlackoutRateLimitedUntil(undefined), false);
  assert.equal(isPlannedBlackoutRateLimitedUntil("not a date"), false);
});
