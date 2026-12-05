/**
 * nnd.44 ① (iid 231): windowAnchorGuard pure classification + the planned
 * blackout encoding discriminator. Pure logic only — no DB, no scheduler.
 */
import assert from "node:assert/strict";
import test from "node:test";

const {
  classifyAnchorPlan,
  isInsideAnchorActionWindow,
  isWeekendInZone,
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
function beijingMs(isoDay: string, hhmm: string): number {
  return Date.parse(`${isoDay}T${hhmm}:00+08:00`);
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

test("weekend policy parses 'ban' opt-in and falls back to 'skip' on anything else", () => {
  assert.equal(
    resolveWindowAnchorGuardConfig({ WINDOW_ANCHOR_GUARD_WEEKENDS: "ban" }).weekendPolicy,
    "ban"
  );
  assert.equal(
    resolveWindowAnchorGuardConfig({ WINDOW_ANCHOR_GUARD_WEEKENDS: " BAN " }).weekendPolicy,
    "ban"
  );
  assert.equal(
    resolveWindowAnchorGuardConfig({ WINDOW_ANCHOR_GUARD_WEEKENDS: "" }).weekendPolicy,
    "skip"
  );
  assert.equal(
    resolveWindowAnchorGuardConfig({ WINDOW_ANCHOR_GUARD_WEEKENDS: "nonsense" }).weekendPolicy,
    "skip"
  );
});

test("isWeekendInZone keys off the Beijing calendar day, not UTC", () => {
  // Sat 2026-11-14 01:30 BJ = Fri 2026-11-13 17:30Z — UTC says Friday, Beijing says Saturday.
  assert.equal(isWeekendInZone(beijingMs("2026-11-14", "01:30"), "Asia/Shanghai"), true);
  assert.equal(isWeekendInZone(beijingMs("2026-11-15", "05:50"), "Asia/Shanghai"), true); // Sun
  assert.equal(isWeekendInZone(beijingMs("2026-11-16", "00:50"), "Asia/Shanghai"), false); // Mon 00:50
  assert.equal(isWeekendInZone(beijingMs("2026-11-13", "03:00"), "Asia/Shanghai"), false); // Fri night
  assert.equal(isWeekendInZone(beijingMs("2026-11-12", "03:00"), "Asia/Shanghai"), false); // Thu
  // Sanity on the shared helper the guard uses.
  assert.equal(localDayAndMinute(beijingMs("2026-11-14", "01:30"), "Asia/Shanghai").day, 6);
  assert.equal(localDayAndMinute(beijingMs("2026-11-15", "05:50"), "Asia/Shanghai").day, 0);
});

test("action window is [00:45, 06:00) Beijing by default", () => {
  assert.equal(isInsideAnchorActionWindow(44, CONFIG), false);
  assert.equal(isInsideAnchorActionWindow(45, CONFIG), true);
  assert.equal(isInsideAnchorActionWindow(300, CONFIG), true);
  assert.equal(isInsideAnchorActionWindow(359, CONFIG), true);
  assert.equal(isInsideAnchorActionWindow(360, CONFIG), false);
});

// ── Weekend stand-down (operator 2026-12-06): whole tick is a no-op on Sat/Sun nights ──

function tickDeps(nowMs: number, config = CONFIG) {
  const log: string[] = [];
  const writes: Array<{ id: string; until: string }> = [];
  let loads = 0;
  return {
    log,
    writes,
    loads: () => loads,
    deps: {
      nowMs,
      config,
      logger: { info: (m: string) => log.push(m), warn: (m: string) => log.push(m) },
      loadConnections: async () => {
        loads += 1;
        return [{ id: "c1", name: "nnd_a", rateLimitedUntil: null }];
      },
      loadSnapshots: async () => {
        loads += 1;
        return new Map([["c1", { resetAtMs: null, createdAtMs: null }]]); // idle account
      },
      writeBlackout: async (id: string, until: string) => {
        writes.push({ id, until });
        return true;
      },
    },
  };
}

test("Saturday night: inside the action window, an idle account that a weekday would ban stays untouched", async () => {
  const t = tickDeps(beijingMs("2026-11-14", "01:00")); // Sat 01:00 BJ, past the 00:55 ban-from
  const r = await runWindowAnchorGuardTick(t.deps);
  assert.equal(r.inWindow, true);
  assert.equal(r.weekendSkip, true);
  assert.equal(r.written, 0);
  assert.deepEqual(t.writes, []);
  assert.equal(t.loads(), 0, "weekend stand-down must not touch the DB");
  assert.ok(t.log.some((m) => m.includes("weekend") && m.includes("Sat")));
});

test("Sunday night (whole window 00:45–05:59): no writes either", async () => {
  for (const hhmm of ["00:45", "03:00", "05:59"]) {
    const t = tickDeps(beijingMs("2026-11-15", hhmm));
    const r = await runWindowAnchorGuardTick(t.deps);
    assert.equal(r.weekendSkip, true, hhmm);
    assert.equal(r.written, 0, hhmm);
    assert.equal(t.loads(), 0, hhmm);
  }
});

test("Friday night is NOT a weekend: idle account is banned as before", async () => {
  const t = tickDeps(beijingMs("2026-11-13", "01:00"));
  const r = await runWindowAnchorGuardTick(t.deps);
  assert.equal(r.weekendSkip, false);
  assert.equal(r.written, 1);
  assert.equal(t.loads(), 2);
  // Ban releases at Friday 05:55 BJ (= 2026-11-12T21:55:00Z).
  assert.equal(t.writes[0]?.until, "2026-11-12T21:55:00.000Z");
});

test("Monday 00:50 is NOT a weekend: weekday path runs and reads state", async () => {
  // Only pins "weekday path taken". Whether a ban lands at 00:50 at all is the
  // pre-existing fromMs-not-honoured deviation (155 ledger #189 / iid 257) —
  // deliberately not asserted here so this test does not cement that bug.
  const t = tickDeps(beijingMs("2026-11-16", "00:50"));
  const r = await runWindowAnchorGuardTick(t.deps);
  assert.equal(r.inWindow, true);
  assert.equal(r.weekendSkip, false);
  assert.equal(t.loads(), 2, "weekday path still reads state");
  assert.ok(!t.log.some((m) => m.includes("weekend")));
});

test("Monday 01:00 bans — the weekend exemption ends with Sunday night", async () => {
  const t = tickDeps(beijingMs("2026-11-16", "01:00"));
  const r = await runWindowAnchorGuardTick(t.deps);
  assert.equal(r.weekendSkip, false);
  assert.equal(r.written, 1);
  // Ban releases at Monday 05:55 BJ (= 2026-11-15T21:55:00Z).
  assert.equal(t.writes[0]?.until, "2026-11-15T21:55:00.000Z");
});

test("WINDOW_ANCHOR_GUARD_WEEKENDS=ban restores the old behaviour on Saturday", async () => {
  const t = tickDeps(beijingMs("2026-11-14", "01:00"), BAN_CONFIG);
  const r = await runWindowAnchorGuardTick(t.deps);
  assert.equal(r.weekendSkip, false);
  assert.equal(r.written, 1);
});

test("outside the action window the tick stays a silent no-op on weekends too", async () => {
  const t = tickDeps(beijingMs("2026-11-14", "12:00")); // Sat noon
  const r = await runWindowAnchorGuardTick(t.deps);
  assert.equal(r.ticked, true);
  assert.equal(r.inWindow, false);
  assert.equal(r.weekendSkip, false);
  assert.equal(t.loads(), 0);
  assert.deepEqual(t.log, []);
});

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
