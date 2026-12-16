import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { useDecollidedMigrationsDir } from "./helpers/decollidedMigrationsDir.ts";
import {
  buildMessagesTailArtifactForSizeLimit,
  resolveCallLogArtifactMaxBytesOverride,
} from "../../src/lib/usage/callLogTailMessages.ts";

useDecollidedMigrationsDir();
const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-call-log-tail-"));
process.env.DATA_DIR = TEST_DATA_DIR;

const { writeCallArtifact, readCallArtifact, getArtifactMaxBytesForTest } =
  await import("../../src/lib/usage/callLogArtifacts.ts");

const OMITTED = "[omitted: call log artifact size limit exceeded]";

// A Claude-Code-style session: many turns, each turn a big message. The whole
// body serializes well past the 512KB cap — the shape where the old code
// dropped everything to OMITTED and incident triage lost the failure context
// entirely (#91).
function bigChatBody(messageCount: number, perMessageBytes: number) {
  const filler = "x".repeat(perMessageBytes);
  // Both-anchored markers: the tail-shrink keeps the tail of every text (so
  // end-anchored markers survive in the tail) and the #217 head retention
  // keeps the front (so start-anchored markers survive in the head) — the
  // same property a real conversation relies on (the newest words of a turn
  // and the opening words of the system prompt are what matter).
  return {
    model: "glm-5.3",
    stream: true,
    messages: Array.from({ length: messageCount }, (_, i) => ({
      role: i % 2 === 0 ? "user" : "assistant",
      content: [{ type: "text", text: `start-msg-${i} ${filler} end-msg-${i}` }],
    })),
  };
}

function artifact(body: unknown) {
  return {
    schemaVersion: 5 as const,
    summary: {
      id: `tail-${Math.random().toString(16).slice(2)}`,
      timestamp: new Date().toISOString(),
      method: "POST",
      path: "/v1/chat/completions",
      status: 200,
      model: "glm-5.3",
      requestedModel: null,
    },
    requestBody: body,
    responseBody: { choices: [{ message: { content: "ok" } }] },
    error: null,
  } as never;
}

function roundTrip(input: ReturnType<typeof artifact>) {
  const relativePath = `tail-limit/${(input as { summary: { id: string } }).summary.id}.json`;
  assert.ok(writeCallArtifact(input, relativePath), "artifact should be written");
  const { artifact: stored, state } = readCallArtifact(relativePath);
  assert.equal(state, "ready");
  assert.ok(stored, "artifact should be readable");
  return stored as unknown as Record<string, unknown>;
}

test("an oversized chat body keeps tail messages instead of omitting everything", () => {
  // ~48 turns x ~24KB ≈ 1.2MB — 2.4x the default cap.
  const stored = roundTrip(artifact(bigChatBody(48, 24 * 1024)));

  const req = stored.requestBody as Record<string, unknown>;
  const messages = req.messages as Array<Record<string, unknown>>;

  assert.notEqual(stored.requestBody, OMITTED);
  assert.ok(Array.isArray(messages), "messages array should survive");
  assert.ok(
    messages.length > 0 && messages.length < 49,
    `tail messages kept, got ${messages?.length}`
  );
  assert.deepEqual(messages[0], {
    _omniroute_truncated_array: true,
    originalLength: 48,
    retainedHeadItems: 3,
    // everything after the marker, the head slice, and the boundary sentinel
    retainedTailItems: messages.length - 1 - 3 - 1,
  });
  // Head retention (#217 messagesTailHeadKeep): the conversation's opening
  // turns — the first thing a prefix-cache investigation looks at — survive
  // alongside the tail, separated by the same boundary sentinel the
  // logTruncation producer writes.
  const boundaryIdx = messages.findIndex(
    (m) => (m as Record<string, unknown>)?._omniroute_head_tail_boundary === true
  );
  assert.equal(boundaryIdx, 1 + 3, "boundary sits right after the head slice");
  const headJson = JSON.stringify(messages.slice(1, boundaryIdx));
  assert.ok(headJson.includes("start-msg-0"), "head keeps the opening turn (front of its text)");
  assert.ok(headJson.includes("start-msg-2"), "head keeps exactly three entries");
  // Tail retention: the LAST authored turn must be present (the newest turns
  // carry the failure context — the whole point of #91).
  const last = messages[messages.length - 1];
  const lastText = JSON.stringify(last);
  assert.ok(
    lastText.includes("end-msg-47"),
    `last message retained, got tail starting at ${lastText.slice(0, 60)}`
  );
});

test("the tail-retained artifact fits the size budget on disk", () => {
  const relPath = `tail-limit/fit-${Math.random().toString(16).slice(2)}.json`;
  assert.ok(writeCallArtifact(artifact(bigChatBody(48, 24 * 1024)), relPath));
  const size = fs.statSync(path.join(TEST_DATA_DIR, "call_logs", relPath)).size;
  assert.ok(size <= 512 * 1024, `artifact must stay under the cap, got ${size}`);
});

// An agentic body where the newest human input sits far from the end: a long
// tool-result train follows it, and earlier conversation history precedes it.
// This is the production shape #92 measured on >400KB sessions (42% carry
// their last human input >60 messages back).
function agenticBody(toolTurns: number, perTurnBytes: number) {
  const turns: Array<{ role: string; content: unknown }> = [];
  // Older conversation history before the newest human input.
  for (let i = 0; i < 20; i++) {
    turns.push({ role: "user", content: `旧历史轮 ${i}` });
    turns.push({ role: "assistant", content: "ok" });
  }
  turns.push({
    role: "user",
    content: [{ type: "text", text: "这是最重要的一条真人输入 end-human" }],
  });
  // Each tool turn = tool_result + assistant ack = 2 messages, so the human
  // input ends up `toolTurns * 2` messages from the end.
  for (let i = 0; i < toolTurns; i++) {
    turns.push({
      role: "user",
      content: [{ type: "tool_result", tool_use_id: `t${i}`, content: "x".repeat(perTurnBytes) }],
    });
    turns.push({ role: "assistant", content: "ok" });
  }
  return { model: "glm-5.3", stream: true, messages: turns };
}

test("window extends back to the newest human input when tools trail it (#92)", () => {
  // Newest human input is 100 messages from the end (50 tool turns trailing).
  const body = agenticBody(50, 16 * 1024); // ~800KB of tool results behind it
  const stored = roundTrip(artifact(body));

  const req = stored.requestBody as Record<string, unknown>;
  assert.notEqual(stored.requestBody, OMITTED);
  const messages = req.messages as Array<Record<string, unknown>>;
  const serialized = JSON.stringify(messages);
  assert.ok(serialized.includes("end-human"), "the newest human input survives the window");
  assert.ok(
    serialized.includes("truncated: call log size limit"),
    "tool-result turns inside the window are shrunk to the small budget"
  );
  assert.ok(
    Buffer.byteLength(JSON.stringify(stored.requestBody)) <= 512 * 1024,
    "extended window still fits the cap"
  );
});

test("translated bodies: tool_result flattened to text parts is still machine context (#92)", () => {
  // The gateway pipeline flattens tool_result parts into plain text parts
  // before the artifact is written — the log never sees the native shape.
  const turns: Array<{ role: string; content: unknown }> = [];
  for (let i = 0; i < 20; i++) {
    turns.push({ role: "user", content: `旧历史轮 ${i}` });
    turns.push({ role: "assistant", content: "ok" });
  }
  turns.push({ role: "user", content: [{ type: "text", text: "真人最新的指令 end-human-T" }] });
  for (let i = 0; i < 50; i++) {
    turns.push({ role: "user", content: [{ type: "text", text: "x".repeat(16 * 1024) }] });
    turns.push({ role: "assistant", content: "ok" });
  }
  const stored = roundTrip(artifact({ model: "glm-5.3", stream: true, messages: turns }));

  const req = stored.requestBody as Record<string, unknown>;
  assert.notEqual(stored.requestBody, OMITTED);
  const serialized = JSON.stringify(req.messages);
  assert.ok(
    serialized.includes("end-human-T"),
    "human input survives when trailing turns are translated text"
  );
  assert.ok(
    Buffer.byteLength(JSON.stringify(stored.requestBody)) <= 512 * 1024,
    "translated bulk turns are budgeted as machine context"
  );
});

test("hunt is capped: a human input beyond 150 messages back stays dropped", () => {
  // 100 tool turns = 200 messages of trailing tools: the input sits 200 back.
  const body = agenticBody(100, 16 * 1024);
  const stored = roundTrip(artifact(body));

  const req = stored.requestBody as Record<string, unknown>;
  assert.notEqual(stored.requestBody, OMITTED);
  const serialized = JSON.stringify(req.messages);
  assert.ok(!serialized.includes("end-human"), "beyond the hunt cap the old input stays dropped");
  assert.ok(
    Buffer.byteLength(JSON.stringify(stored.requestBody)) <= 512 * 1024,
    "capped window fits the budget"
  );
});

test("bodies without a messages array keep the old minimal-omitted behavior", () => {
  // Non-chat body (string) that trips the cap on its own — the pre-#91 shape.
  const stored = roundTrip(artifact("y".repeat(900 * 1024)));

  assert.equal(stored.requestBody, OMITTED);
});

test("oversized messages individually shrink instead of breaking the budget", () => {
  // Few turns, but one turn is huge: the tail picker must also cut the
  // retained messages' text down, not just drop whole messages.
  const body = bigChatBody(3, 300 * 1024); // ~900KB in 3 messages
  const stored = roundTrip(artifact(body));

  const req = stored.requestBody as Record<string, unknown>;
  assert.notEqual(stored.requestBody, OMITTED);
  const messages = req.messages as Array<Record<string, unknown>>;
  assert.ok(Array.isArray(messages) && messages.length === 3, "all three turns survive");
  assert.ok(
    Buffer.byteLength(JSON.stringify(stored.requestBody)) <= 512 * 1024,
    "retained body fits budget"
  );
  const first = JSON.stringify(messages[0]);
  assert.ok(first.includes("x".repeat(100)), "turn text is cut but kept");
  const last = JSON.stringify(messages[messages.length - 1]);
  assert.ok(last.includes("truncated: call log size limit"), "cut turns say so");
});

// ── nnd.52 X6: the cap override resolver (moved to callLogTailMessages.ts) ──────────────
// OMNIROUTE_CALL_LOG_ARTIFACT_MAX_KB had no test before (env audit: reading point ✓, docs ✓,
// test ✗). The truth table is asserted against BOTH the resolver and the ladder's real cap
// (getArtifactMaxBytesForTest), so the two can never drift.
test("OMNIROUTE_CALL_LOG_ARTIFACT_MAX_KB truth table: override, ceiling, and the lenient parseInt edges", () => {
  const KEY = "OMNIROUTE_CALL_LOG_ARTIFACT_MAX_KB";
  const DEFAULT = 512 * 1024;
  const saved = process.env[KEY];
  const cases: Array<[string | undefined, number | null, number]> = [
    // [raw, resolver, real ladder cap]
    [undefined, null, DEFAULT],
    ["", null, DEFAULT],
    ["0", null, DEFAULT],
    ["-5", null, DEFAULT],
    ["abc", null, DEFAULT],
    ["0x10", null, DEFAULT], // parseInt stops at "x" → 0 → invalid
    ["4096", 4096 * 1024, 4096 * 1024],
    ["16384", 16384 * 1024, 16384 * 1024], // the ceiling itself is allowed
    ["999999", 16384 * 1024, 16384 * 1024], // a typo cannot turn call_logs into a disk-eater
    ["4096abc", 4096 * 1024, 4096 * 1024], // lenient parseInt (pinned as-is — not a documented contract)
    ["1.9", 1024, 1024],
    [" 2048 ", 2048 * 1024, 2048 * 1024],
  ];
  try {
    for (const [raw, resolverExpected, capExpected] of cases) {
      if (raw === undefined) delete process.env[KEY];
      else process.env[KEY] = raw;
      assert.equal(
        resolveCallLogArtifactMaxBytesOverride(raw === undefined ? {} : { [KEY]: raw }),
        resolverExpected,
        `resolver for ${JSON.stringify(raw)}`
      );
      assert.equal(
        getArtifactMaxBytesForTest({ pipeline: undefined } as never),
        capExpected,
        `ladder cap for ${JSON.stringify(raw)}`
      );
    }
  } finally {
    if (saved === undefined) delete process.env[KEY];
    else process.env[KEY] = saved;
  }
});

// ── #217 messagesTailHeadKeep: head retention in the size-limit ladder ──────────────────
// The #217 producer (cloneBoundedMessagesArray in logTruncation.ts) never sees
// cap-tripped artifacts — the #91 messages-tail stage below replaces messages
// first, so this stage is where head retention had to land to cover the
// production rows that actually trip the cap (#340 first read: 22/22 truncated
// messages arrays on post-launch artifacts were still tail-only).

test("short bodies where nothing is dropped from the head keep the plain shape", () => {
  // 3 messages that trip the cap only via per-message size: start==0, no head
  // is dropped, so neither the length marker nor the head/boundary sentinels
  // may appear (start>0 is the only truncation trigger).
  const stored = roundTrip(artifact(bigChatBody(3, 300 * 1024)));

  const req = stored.requestBody as Record<string, unknown>;
  const messages = req.messages as Array<Record<string, unknown>>;
  assert.equal(messages.length, 3, "nothing dropped, nothing added");
  const serialized = JSON.stringify(messages);
  assert.ok(!serialized.includes("_omniroute_head_tail_boundary"), "no boundary sentinel");
  assert.ok(!serialized.includes("retainedHeadItems"), "no head marker fields");
});

test("fit-guard: a cap with no headroom keeps the ladder slot via the tail-only shape", () => {
  // Direct stage call with an injected cap: between the tail-only size and the
  // head-augmented size there is a window where returning the head variant
  // would make the ladder skip this stage entirely (its candidate would not
  // fit) and fall through to bodies-omitted — losing the tail too. The stage
  // must drop the head (never the slot) in that window.
  const capHelpers = (cap: number) => ({
    omitOversizedPipeline: (a: unknown) => a,
    preserveErrorForSizeLimit: (e: unknown) => e,
    maxBytes: () => cap,
  });

  const big = artifact(bigChatBody(48, 24 * 1024));
  const generous = buildMessagesTailArtifactForSizeLimit(
    big,
    capHelpers(Number.MAX_SAFE_INTEGER) as never
  ) as { requestBody: { messages: Array<Record<string, unknown>> } };
  const withHead = generous.requestBody.messages;
  assert.equal(withHead[0].retainedHeadItems, 3, "a generous cap keeps the head (sanity)");

  const augmentedBytes = Buffer.byteLength(JSON.stringify(generous));
  const tight = buildMessagesTailArtifactForSizeLimit(
    big,
    capHelpers(augmentedBytes - 1) as never
  ) as { requestBody: { messages: Array<Record<string, unknown>> } };
  const tightMsgs = tight.requestBody.messages;
  assert.equal(
    (tightMsgs[0] as Record<string, unknown>).retainedHeadItems,
    undefined,
    "head dropped when it would cross the cap"
  );
  assert.equal(
    (tightMsgs[0] as Record<string, unknown>)._omniroute_truncated_array,
    true,
    "tail-only shape still carries the length marker"
  );
  assert.ok(
    !JSON.stringify(tightMsgs).includes("_omniroute_head_tail_boundary"),
    "no boundary sentinel in the tail-only fallback"
  );
  assert.equal(
    tightMsgs.length,
    withHead.length - 4,
    "fallback = augmented minus the head slice and the boundary sentinel"
  );
});

test("#217 head texts keep their beginning, not their end (prefix-cache forensics wants the opening)", () => {
  // ZCode-style clients carry multi-KB system prompts; a tail-direction shrink
  // of the head would keep the wrong end — the opening of the system prompt is
  // exactly the bytes a prefix-cache investigation matches on. The head must
  // cut from the end and keep the front; and it never uses the role-blind
  // machine-context (256B) tier, so a >2KB text-only user turn in the head
  // keeps its full 8KB-budget text.
  const bulk = bigChatBody(42, 24 * 1024);
  const body = {
    model: "glm-5.3",
    stream: true,
    messages: [
      { role: "system", content: `SYS-OPEN ${"x".repeat(40 * 1024)} SYS-END` },
      { role: "user", content: [{ type: "text", text: `USER-HEAD-FULL ${"y".repeat(5 * 1024)}` }] },
      ...bulk.messages,
    ],
  };
  const stored = roundTrip(artifact(body));

  const req = stored.requestBody as Record<string, unknown>;
  const messages = req.messages as Array<{ content?: Array<{ text?: string }> }>;
  const boundaryIdx = messages.findIndex(
    (m) => (m as unknown as Record<string, unknown>)?._omniroute_head_tail_boundary === true
  );
  assert.equal(boundaryIdx, 4, "head = system + 5KB user turn + first bulk turn");
  const systemRaw = (messages[1] as { content?: unknown }).content;
  const system = typeof systemRaw === "string" ? systemRaw : JSON.stringify(systemRaw);
  assert.ok(system.startsWith("SYS-OPEN"), "system head keeps the opening bytes");
  assert.ok(!system.includes("SYS-END"), "system tail end is cut");
  assert.ok(system.includes("head-truncated"), "a cut head says it was cut from the end");
  const user5k = JSON.stringify(messages[2]);
  assert.ok(user5k.includes("USER-HEAD-FULL"), "5KB user head text survives");
  assert.ok(
    !user5k.includes("head-truncated") && !user5k.includes("truncated: call log size limit"),
    "head never uses the 256B machine-context tier (role-blind classification is tail-only)"
  );
  assert.ok(JSON.stringify(messages).includes("end-msg-41"), "tail keeps the newest turn");
});
