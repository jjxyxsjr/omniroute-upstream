/**
 * Head+tail retention for oversized `messages` arrays (#340 cache forensics).
 *
 * Tail-only retention hid exactly the evidence a prefix-cache investigation
 * needs: the conversation's opening turns (system prompt, first user message)
 * — the 2026-12-16 collapsed-session case could not be attributed because the
 * head of a 720-message history was dropped. The messages key now keeps a
 * bounded head slice (first 3 entries) alongside the tail; every other array
 * keeps the tail-only shape, and the >1MB summary path carries a bounded
 * messagesHead too.
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
  cloneBoundedChatLogPayload,
  truncateForLog,
} from "../../open-sse/handlers/chatCore/logTruncation.ts";
import { getChatLogArrayTailItems } from "../../src/lib/logEnv.ts";

const TAIL_ITEMS = getChatLogArrayTailItems();

function longMessageBody(messageCount: number): Record<string, unknown> {
  const messages: Array<Record<string, unknown>> = [];
  for (let i = 0; i < messageCount; i++) {
    messages.push({ role: i % 2 === 0 ? "user" : "assistant", content: `turn ${i}` });
  }
  return { model: "glm-cn/glm-5.4", messages };
}

test("oversized messages arrays keep the head slice alongside the tail", () => {
  const total = TAIL_ITEMS + 200; // safely over the tail budget
  const out = cloneBoundedChatLogPayload(longMessageBody(total)) as Record<string, unknown>;
  const msgs = out.messages as Array<Record<string, unknown>>;
  assert.equal(msgs[0]._omniroute_truncated_array, true);
  assert.equal(msgs[0].originalLength, total);
  assert.equal(msgs[0].retainedHeadItems, 3);
  assert.equal(msgs[0].retainedTailItems, TAIL_ITEMS - 3);
  // Boundary marker separates head from tail.
  const boundary = msgs.findIndex((m) => m._omniroute_head_tail_boundary);
  assert.ok(boundary > 0, "head/tail boundary marker missing");
  // Head holds turns 0..2, in order.
  assert.equal((msgs[1] as Record<string, unknown>).content, "turn 0");
  assert.equal((msgs[2] as Record<string, unknown>).content, "turn 1");
  assert.equal((msgs[3] as Record<string, unknown>).content, "turn 2");
  // Tail starts at the newest (total - (TAIL_ITEMS - 3)) turns.
  assert.equal(
    (msgs[boundary + 1] as Record<string, unknown>).content,
    `turn ${total - (TAIL_ITEMS - 3)}`
  );
  assert.equal((msgs[msgs.length - 1] as Record<string, unknown>).content, `turn ${total - 1}`);
});

test("non-messages arrays keep the tail-only shape", () => {
  const body = {
    tools: Array.from({ length: TAIL_ITEMS + 200 }, (_, i) => ({ name: `tool_${i}` })),
  };
  const out = cloneBoundedChatLogPayload(body) as Record<string, unknown>;
  const tools = out.tools as Array<Record<string, unknown>>;
  assert.equal(tools[0]._omniroute_truncated_array, true);
  assert.equal(tools[0].retainedHeadItems, undefined, "tail-only shape must not gain a head");
});

test("small messages arrays pass through without any truncation markers", () => {
  const out = cloneBoundedChatLogPayload(longMessageBody(5)) as Record<string, unknown>;
  const msgs = out.messages as Array<Record<string, unknown>>;
  assert.equal(msgs.length, 5);
  assert.equal(msgs[0]._omniroute_truncated_array, undefined);
});

test("the >1MB summary path carries a bounded messagesHead", () => {
  const filler = "x".repeat(1200);
  const big: Record<string, unknown> = {
    model: "glm-cn/glm-5.4",
    messages: [
      { role: "system", content: "opening system prompt" },
      { role: "user", content: "first user turn" },
      { role: "assistant", content: "first answer" },
      ...Array.from({ length: 2500 }, (_, i) => ({
        role: i % 2 === 0 ? "user" : "assistant",
        content: `filler ${i} — ${filler}`,
      })),
    ],
  };
  const summary = truncateForLog(big);
  assert.ok(summary, "summary expected for an oversized body");
  assert.equal(summary._truncated, true);
  const head = summary.messagesHead as Array<Record<string, unknown>>;
  assert.ok(Array.isArray(head) && head.length === 3, "messagesHead keeps the first 3 entries");
  assert.equal(
    String((head[0] as Record<string, unknown>).content),
    "opening system prompt",
    "the head must include the system prompt"
  );
});
