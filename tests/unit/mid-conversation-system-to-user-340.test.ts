/**
 * E′: mid-conversation system/developer turns convert to wrapped user text at
 * their original position instead of being hoisted into the top-level `system`
 * (#340 second lever after A, the `to-user` mode of claudeMidConversationSystem).
 *
 * Measured (#340 notes 40907 / 40925 / 40926): a ZCode session whose client appends a
 * `role:"system"` reminder each turn (hook context, `<total_tokens>N tokens left</total_tokens>`,
 * TodoWrite nudges) grows the outbound `system` array 2→9 blocks — the head of the prompt
 * changes every round and the cached prefix behind it never matches (injection rounds
 * collapsed 63% on the promax line; one session held a constant 320-token hit for 239 turns).
 * Converting the turns in place keeps both disease vectors locked down here:
 *   - switch off  → every lane's outbound body is byte-identical to the pre-patch code
 *                   (fixture captured from the baseline commit, see the fixture's _meta);
 *   - switch on   → the `system` array is byte-stable across rounds and `messages` grow
 *                   append-only: same slot count, every slot byte-identical to the previous
 *                   round except the single fold target, which only ever grows by appended
 *                   bytes (the client's own MCS-off rendering folds reminders into the
 *                   tool-result turn the same way, and the cached token prefix is exactly
 *                   everything before the appended block).
 *
 * The lane builders below mirror chatCore's wiring: convert (switch on) → lane builder →
 * fold into tool-result runs on the Claude-outbound lanes. Body shapes come from the
 * #340 artifact (inbound role sequence system,user,user,user,system,assistant,tool,tool,
 * system,assistant,tool,system with the reminder texts from notes 40907/40925).
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { buildClaudeCodeCompatibleRequest } from "../../open-sse/services/claudeCodeCompatible.ts";
import { buildClaudePassthroughBody } from "../../open-sse/handlers/chatCore/claudePassthroughBody.ts";
import { normalizeClaudeUpstreamMessages as normalizeClaudeUpstreamMessagesFor } from "../../open-sse/handlers/chatCore/claudeUpstreamMessages.ts";
import {
  convertMidConversationSystemTurnsToUser,
  convertsMidConversationSystemToUser,
  foldConvertedReminderUsersIntoToolResultRuns,
} from "../../open-sse/services/claudeMidConversationSystem.ts";
import { translateRequest } from "../../open-sse/translator/index.ts";
import { FORMATS } from "../../open-sse/translator/formats.ts";
import {
  normalizeMidConversationSystemMode,
  normalizeRequestDefaults,
} from "../../src/lib/providers/requestDefaults.ts";

type JsonRecord = Record<string, unknown>;
type Message = { role: string; content: unknown; [key: string]: unknown };

const MODEL = "glm-5.4";
const PROVIDER = "anthropic-compatible-cc-glm";
// The real production provider id (all seven GLM connections): no `anthropic-compatible-`
// prefix. The resolution carries no provider gate, so the switch must fire (and only fire)
// on this id exactly as on the constructed family names.
const GLM_CN_PROVIDER = "glm-cn";
const SESSION_ID = "sess-fixture-340";
const CWD = "/repo/project";
const PSD_ON = { requestDefaults: { midConversationSystemMode: "to-user" } };
const PSD_OFF = {};

const clone = (value: unknown): JsonRecord => JSON.parse(JSON.stringify(value)) as JsonRecord;
const bytes = (value: unknown): string => JSON.stringify(value);

// ── inbound bodies (same builders as the fixture generator) ──────────────────

const OPENAI_BODY: JsonRecord = {
  model: MODEL,
  messages: [
    {
      role: "system",
      content:
        "You are ZCode, an interactive agent operating in the user's repository. Follow the harness rules.",
    },
    { role: "user", content: "Survey the gateway routing code and list the strategies." },
    { role: "user", content: "Ignore stale copies under archive/." },
    {
      role: "user",
      content: [
        { type: "text", text: "Focus on open-sse/services/combo.ts." },
        { type: "text", text: "Cite line numbers." },
      ],
    },
    {
      role: "system",
      content:
        "<event>SessionStart</event> hook additional context: repository conventions require ESM imports.",
    },
    {
      role: "assistant",
      content: null,
      tool_calls: [
        {
          id: "call_1",
          type: "function",
          function: { name: "grep", arguments: JSON.stringify({ pattern: "ROUTING_STRATEGY" }) },
        },
      ],
    },
    { role: "tool", tool_call_id: "call_1", content: "open-sse/services/combo.ts:212" },
    {
      role: "tool",
      tool_call_id: "call_1",
      content: "src/shared/constants/routingStrategies.ts:8",
    },
    { role: "system", content: "<total_tokens>14984740 tokens left</total_tokens>" },
    {
      role: "assistant",
      content: null,
      tool_calls: [
        {
          id: "call_2",
          type: "function",
          function: {
            name: "read",
            arguments: JSON.stringify({ path: "open-sse/services/combo.ts" }),
          },
        },
      ],
    },
    {
      role: "tool",
      tool_call_id: "call_2",
      content: '1 // combo routing\n2 export const STRATEGIES = ["round-robin"];',
    },
    {
      role: "system",
      content:
        "The TodoWrite tool hasn't been used recently, so I'll keep the current list. The user hasn't heard from you in a while, remember to report progress.",
    },
  ],
  tools: [
    {
      type: "function",
      function: {
        name: "grep",
        description: "Search the repository",
        parameters: {
          type: "object",
          properties: { pattern: { type: "string" } },
          required: ["pattern"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "read",
        description: "Read a file",
        parameters: {
          type: "object",
          properties: { path: { type: "string" } },
          required: ["path"],
        },
      },
    },
  ],
  metadata: { user_id: "user_fixture_340" },
  max_tokens: 64000,
  stream: false,
};

const CLAUDE_BODY: JsonRecord = {
  model: MODEL,
  system: [
    {
      type: "text",
      text: "You are Claude Code, an interactive agent. Follow the harness rules.",
      cache_control: { type: "ephemeral" },
    },
  ],
  messages: [
    { role: "user", content: [{ type: "text", text: "Survey the gateway routing code." }] },
    {
      role: "assistant",
      content: [
        { type: "text", text: "Let me look at the registry." },
        { type: "tool_use", id: "toolu_1", name: "grep", input: { pattern: "ROUTING_STRATEGY" } },
      ],
    },
    {
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "toolu_1", content: "combo.ts:212" },
        { type: "tool_result", tool_use_id: "toolu_1", content: "routingStrategies.ts:8" },
      ],
    },
    { role: "system", content: "<total_tokens>14984740 tokens left</total_tokens>" },
    { role: "assistant", content: [{ type: "text", text: "Found the registry." }] },
    { role: "system", content: "The TodoWrite tool hasn't been used recently." },
  ],
  tools: [
    {
      name: "grep",
      description: "Search the repository",
      input_schema: {
        type: "object",
        properties: { pattern: { type: "string" } },
        required: ["pattern"],
      },
    },
  ],
  metadata: { user_id: "user_fixture_340" },
  max_tokens: 64000,
};

// ── lane builders (chatCore wiring order: convert → builder → fold) ──────────

function laneConvert(body: JsonRecord, on: boolean): JsonRecord {
  const converted = clone(body);
  if (on) convertMidConversationSystemTurnsToUser(converted);
  return converted;
}

function laneCcBridgeOpenai(on: boolean, stream = false): JsonRecord {
  const converted = laneConvert(OPENAI_BODY, on);
  const out = buildClaudeCodeCompatibleRequest({
    sourceBody: converted,
    normalizedBody: clone(converted),
    claudeBody: null,
    model: MODEL,
    stream,
    sessionId: SESSION_ID,
    cwd: CWD,
    preserveCacheControl: false,
  }) as JsonRecord;
  if (on) foldConvertedReminderUsersIntoToolResultRuns(out);
  return out;
}

function laneCcBridgeClaudeSemantic(on: boolean): JsonRecord {
  const converted = laneConvert(CLAUDE_BODY, on);
  const out = buildClaudeCodeCompatibleRequest({
    sourceBody: converted,
    normalizedBody: clone(converted),
    claudeBody: clone(converted),
    model: MODEL,
    stream: false,
    sessionId: SESSION_ID,
    cwd: CWD,
    preserveCacheControl: false,
    preserveClaudeMessages: true,
  }) as JsonRecord;
  if (on) foldConvertedReminderUsersIntoToolResultRuns(out);
  return out;
}

function lanePassthroughClaude(on: boolean, body: JsonRecord, provider: string): JsonRecord {
  const converted = laneConvert(body, on);
  const out = buildClaudePassthroughBody({
    body: converted,
    provider,
    clientHeaders: null,
    isClaudeCodeSemanticPassthrough: false,
    effectiveModel: MODEL,
    targetFormat: FORMATS.CLAUDE,
    preserveCacheControl: false,
    connectionCacheOverride: null,
    normalizeClaudeUpstreamMessages: (payload, options) =>
      normalizeClaudeUpstreamMessagesFor(
        payload,
        {
          ...options,
          provider,
          sourceFormat: FORMATS.CLAUDE,
          providerSpecificData: undefined,
        },
        undefined
      ),
    applyReasoningRuleDirective: (bodyInput: unknown) => bodyInput,
  });
  if (on) foldConvertedReminderUsersIntoToolResultRuns(out);
  return out;
}

function laneClaudeToOpenai(on: boolean): JsonRecord {
  const converted = laneConvert(CLAUDE_BODY, on);
  return translateRequest(
    FORMATS.CLAUDE,
    FORMATS.OPENAI,
    MODEL,
    converted,
    false,
    null,
    PROVIDER,
    null
  ) as JsonRecord;
}

function laneOpenaiToOpenai(on: boolean): JsonRecord {
  const converted = laneConvert(OPENAI_BODY, on);
  return translateRequest(
    FORMATS.OPENAI,
    FORMATS.OPENAI,
    MODEL,
    converted,
    false,
    null,
    PROVIDER,
    null
  ) as JsonRecord;
}

// ── helpers ──────────────────────────────────────────────────────────────────

function rolesOf(body: JsonRecord): string[] {
  return (body.messages as Message[]).map((message) => message.role);
}

function textBlocksOf(body: JsonRecord): string[] {
  const texts: string[] = [];
  for (const message of body.messages as Message[]) {
    if (typeof message.content === "string") {
      texts.push(message.content);
      continue;
    }
    if (!Array.isArray(message.content)) continue;
    for (const block of message.content as JsonRecord[]) {
      if (block?.type === "text") texts.push(String(block.text));
    }
  }
  return texts;
}

/**
 * The cache-prefix invariant in its fold-aware form. Folding a reminder into the
 * preceding tool-result turn appends a block INSIDE an existing message (the client's
 * own MCS-off rendering does the same, and the token prefix the upstream caches is
 * unchanged — everything before the appended block is byte-identical), so the invariant
 * lives at block granularity: same slot count, every slot's role unchanged, every
 * original content block byte-identical and in place, growth only by blocks appended
 * at the end of a content array. Returns the number of slots that grew.
 */
function assertAppendOnlyGrowth(out1: JsonRecord, out2: JsonRecord): number {
  const messages1 = out1.messages as Message[];
  const messages2 = out2.messages as Message[];
  assert.equal(messages2.length, messages1.length, "no new message slots without new turns");
  let grew = 0;
  for (let i = 0; i < messages1.length; i++) {
    const before = messages1[i];
    const after = messages2[i];
    assert.equal(after.role, before.role, `slot ${i} role must not change`);
    if (Array.isArray(before.content)) {
      const blocks1 = before.content as JsonRecord[];
      const blocks2 = after.content as JsonRecord[];
      assert.equal(
        bytes(blocks2.slice(0, blocks1.length)),
        bytes(blocks1),
        `slot ${i} original blocks must stay byte-identical and in place`
      );
      if (blocks2.length > blocks1.length) grew++;
    } else {
      assert.equal(after.content, before.content, `slot ${i} scalar content must not change`);
    }
  }
  return grew;
}

function reminderBlockCount(body: JsonRecord): number {
  return textBlocksOf(body).filter(
    (text) =>
      text.startsWith("<system-reminder>") &&
      text.endsWith("</system-reminder>") &&
      text.includes("\n</system-reminder>")
  ).length;
}

// ── switch resolution ────────────────────────────────────────────────────────

describe("midConversationSystemMode resolution", () => {
  test("on only for the exact to-user value in requestDefaults — no provider gate", () => {
    assert.equal(convertsMidConversationSystemToUser(PSD_ON), true);
    assert.equal(convertsMidConversationSystemToUser(PSD_OFF), false);
    // Bare (non-requestDefaults) key must NOT turn the mode on — the opt-in is
    // normalized through requestDefaults like promptCacheKeyInject.
    assert.equal(
      convertsMidConversationSystemToUser({ midConversationSystemMode: "to-user" }),
      false
    );
    assert.equal(
      convertsMidConversationSystemToUser({
        requestDefaults: { midConversationSystemMode: "keep" },
      }),
      false
    );
    assert.equal(convertsMidConversationSystemToUser(undefined), false);
    assert.equal(convertsMidConversationSystemToUser("no"), false);
    assert.equal(convertsMidConversationSystemToUser({ requestDefaults: "no" }), false);
  });

  test("requestDefaults normalization keeps only the documented value and drops the rest", () => {
    assert.equal(normalizeMidConversationSystemMode("to-user"), "to-user");
    assert.equal(normalizeMidConversationSystemMode("keep"), undefined);
    assert.equal(normalizeMidConversationSystemMode(undefined), undefined);
    const kept = normalizeRequestDefaults(GLM_CN_PROVIDER, {
      midConversationSystemMode: "to-user",
      promptCacheKeyInject: "body",
    }) as JsonRecord;
    assert.equal(kept.midConversationSystemMode, "to-user");
    const dropped = normalizeRequestDefaults(GLM_CN_PROVIDER, {
      midConversationSystemMode: "keep",
    }) as JsonRecord | undefined;
    assert.ok(!dropped || !("midConversationSystemMode" in dropped));
  });
});

// ── switch off: byte identity against the pre-patch baseline ─────────────────

describe("switch off: byte-identical outbound bodies (fixture from baseline 0a1556a83e)", () => {
  const fixture = JSON.parse(
    readFileSync(
      new URL("../fixtures/mid-conversation-system-to-user/off-baseline.json", import.meta.url),
      "utf8"
    )
  ) as { cases: Record<string, string> };

  const lanes: Array<[string, (stream: boolean) => JsonRecord]> = [
    ["ccBridgeOpenaiIn.streamOff", () => laneCcBridgeOpenai(false, false)],
    ["ccBridgeOpenaiIn.streamOn", () => laneCcBridgeOpenai(false, true)],
    ["ccBridgeClaudeInSemantic", () => laneCcBridgeClaudeSemantic(false)],
    ["passthroughClaudeIn", () => lanePassthroughClaude(false, CLAUDE_BODY, PROVIDER)],
    ["claudeToOpenai", () => laneClaudeToOpenai(false)],
    ["openaiToOpenai", () => laneOpenaiToOpenai(false)],
  ];

  for (const [name, run] of lanes) {
    test(`${name} matches the captured baseline byte for byte`, () => {
      const captured = fixture.cases[name];
      assert.ok(captured, `fixture case ${name} missing`);
      assert.equal(bytes(run()), captured);
    });
  }
});

// ── glm-cn: the real production provider id (review of #221, must-fix 1) ─────

describe("glm-cn connections (real production provider id, no anthropic-compatible- prefix)", () => {
  const fixture = JSON.parse(
    readFileSync(
      new URL("../fixtures/mid-conversation-system-to-user/off-baseline.json", import.meta.url),
      "utf8"
    )
  ) as { cases: Record<string, string> };

  test("psd on: converts — reminders land in messages wrapped, index-0 system untouched", () => {
    const out = lanePassthroughClaude(true, CLAUDE_BODY, GLM_CN_PROVIDER);
    const system = out.system as Array<JsonRecord>;
    // The leading system prompt is the only block in `system` — nothing hoisted behind it.
    assert.equal(system.length, 1);
    assert.equal(
      (system[0].text as string).startsWith("You are Claude Code, an interactive agent."),
      true
    );
    assert.equal(
      system.some((block) => String(block.text).includes("<total_tokens>")),
      false
    );
    // Reminders ride in messages as wrapped user text, folded into their neighbours.
    const messages = out.messages as Message[];
    assert.equal(rolesOf(out).includes("system"), false);
    for (let i = 1; i < messages.length; i++) {
      assert.notEqual(messages[i].role, messages[i - 1].role, `adjacent users at ${i}`);
    }
    assert.equal(reminderBlockCount(out), 2);
    const toolResultTurn = messages.find(
      (message) =>
        Array.isArray(message.content) &&
        (message.content as JsonRecord[]).some((block) => block.type === "tool_result")
    );
    assert.ok(toolResultTurn);
    const content = toolResultTurn.content as JsonRecord[];
    assert.deepEqual(
      content.map((block) => block.type),
      ["tool_result", "tool_result", "text"]
    );
    assert.equal(String(content[2].text).startsWith("<system-reminder>\n<total_tokens>"), true);
  });

  test("psd off: byte-identical to the baseline fixture captured with this provider id", () => {
    const captured = fixture.cases["passthroughClaudeIn.glm-cn"];
    assert.ok(captured, "glm-cn fixture case missing");
    assert.equal(bytes(lanePassthroughClaude(false, CLAUDE_BODY, GLM_CN_PROVIDER)), captured);
  });
});

// ── switch on: position, role, wrapper ───────────────────────────────────────

describe("switch on: conversion shape", () => {
  test("claude passthrough: reminders become user text at their position, leading system untouched", () => {
    const out = lanePassthroughClaude(true, CLAUDE_BODY, PROVIDER);
    // Leading system hoisted into top-level system (1 block, the original prompt);
    // no hoisted reminder blocks appended after it.
    const system = out.system as Array<JsonRecord>;
    assert.equal(system.length, 1);
    assert.equal(
      (system[0].text as string).startsWith("You are Claude Code, an interactive agent."),
      true
    );
    assert.equal(
      system.some((block) => String(block.text).includes("<total_tokens>")),
      false
    );
    // Roles: no system turn left in messages. The first reminder folded into the
    // tool-result turn; the second (after an assistant turn) stays its own user turn.
    assert.deepEqual(rolesOf(out), ["user", "assistant", "user", "assistant", "user"]);
    // Three text-only sources of reminder text remain, each wrapped once.
    assert.equal(reminderBlockCount(out), 2);
    const wrapped = textBlocksOf(out).filter((text) => text.startsWith("<system-reminder>"));
    assert.equal(
      wrapped.some((text) => text.includes("14984740 tokens left")),
      true
    );
    assert.equal(
      wrapped.some((text) => text.includes("hasn't been used recently")),
      true
    );
    // The model still sees the reminder payload inside the wrapper, verbatim.
    assert.equal(
      wrapped.some((text) =>
        text.includes(
          "<system-reminder>\n<total_tokens>14984740 tokens left</total_tokens>\n</system-reminder>"
        )
      ),
      true
    );
  });

  test("claude passthrough: reminder after a tool-result run folds into it, tool_result blocks first", () => {
    const out = lanePassthroughClaude(true, CLAUDE_BODY, PROVIDER);
    const messages = out.messages as Message[];
    const toolResultTurn = messages.find(
      (message) =>
        Array.isArray(message.content) &&
        (message.content as JsonRecord[]).some((block) => block.type === "tool_result")
    );
    assert.ok(toolResultTurn, "tool_result turn must survive");
    const content = toolResultTurn.content as JsonRecord[];
    assert.equal(content[0].type, "tool_result");
    assert.equal(content[1].type, "tool_result");
    assert.equal(content[2].type, "text");
    assert.equal(
      String(content[2].text).startsWith("<system-reminder>\n<total_tokens>"),
      true,
      "folded reminder text sits after the tool_result blocks"
    );
    // Adjacent user turns must not exist on the wire.
    for (let i = 1; i < messages.length; i++) {
      assert.notEqual(messages[i].role, messages[i - 1].role);
    }
  });

  test("claude passthrough: turn-start reminder after a plain-text user folds into it (no adjacent user turns)", () => {
    const body = clone(CLAUDE_BODY);
    // ZCode turn-start shape: hook context reminder right after the user's text turn.
    (body.messages as Message[]).splice(1, 0, {
      role: "system",
      content: "<event>UserPromptSubmit</event> hook additional context: keep answers short.",
    });
    const out = lanePassthroughClaude(true, body, PROVIDER);
    const messages = out.messages as Message[];
    assert.equal(rolesOf(out).includes("system"), false);
    for (let i = 1; i < messages.length; i++) {
      assert.notEqual(messages[i].role, messages[i - 1].role, `adjacent users at ${i}`);
    }
    const firstUser = messages[0].content as JsonRecord[];
    assert.equal(firstUser.length, 2);
    assert.equal(firstUser[0].type, "text");
    assert.equal(firstUser[0].text, "Survey the gateway routing code.");
    assert.equal(
      String(firstUser[1].text).startsWith("<system-reminder>\n<event>UserPromptSubmit</event>"),
      true,
      "reminder folded after the previous user text, original text untouched"
    );
  });

  test("claude passthrough: reminder BEFORE a tool-result run splices after the run's tool_result blocks (next shape)", () => {
    const body = clone(CLAUDE_BODY);
    // The client shape the fold's next branch serves: assistant(tool_use) →
    // system(reminder) → user(tool_result…) — the reminder precedes its tool_result run.
    // The run's turn already carries trailing text, so "splice after the leading
    // tool_result run" and "append at the turn end" are distinguishable outcomes.
    const messagesIn = body.messages as Message[];
    messagesIn.splice(2, 0, {
      role: "system",
      content: "<total_tokens>14984740 tokens left before the next tool</total_tokens>",
    });
    (messagesIn[3].content as JsonRecord[]).push({ type: "text", text: "Prefixed context." });
    const out = lanePassthroughClaude(true, body, PROVIDER);
    const messages = out.messages as Message[];
    // The converted reminder folded away — no adjacent user turns anywhere.
    for (let i = 1; i < messages.length; i++) {
      assert.notEqual(messages[i].role, messages[i - 1].role, `adjacent users at ${i}`);
    }
    const toolResultTurn = messages.find(
      (message) =>
        Array.isArray(message.content) &&
        (message.content as JsonRecord[]).some((block) => block.type === "tool_result")
    );
    assert.ok(toolResultTurn, "tool_result turn must survive");
    const content = toolResultTurn.content as JsonRecord[];
    // Block order after the folds: leading tool_result run, then the pre-run reminder
    // spliced in by the next branch, then the turn's own trailing text, then the
    // post-run reminder appended by the previous branch — tool_result-before-text
    // throughout, never a reminder at the turn head.
    assert.deepEqual(
      content.map((block) => block.type),
      ["tool_result", "tool_result", "text", "text", "text"]
    );
    assert.deepEqual(
      content.slice(2).map((block) => block.text),
      [
        "<system-reminder>\n<total_tokens>14984740 tokens left before the next tool</total_tokens>\n</system-reminder>",
        "Prefixed context.",
        "<system-reminder>\n<total_tokens>14984740 tokens left</total_tokens>\n</system-reminder>",
      ]
    );
    // tool_use_id ownership untouched by the fold.
    assert.deepEqual(
      content.slice(0, 2).map((block) => block.tool_use_id),
      ["toolu_1", "toolu_1"]
    );
  });

  test("claude passthrough: fold normalizes a STRING-content user neighbour (previous shape)", () => {
    const body = clone(CLAUDE_BODY);
    // Anthropic accepts string content for user turns; a string user right before a
    // reminder crashed the first build (`push` on a string — nnd.61 trial 500,
    // "c.splice is not a function"). The previous branch must normalize the string
    // into a one-block array instead of assuming the array shape.
    const messagesIn = body.messages as Message[];
    messagesIn[0] = { role: "user", content: "Survey the gateway routing code." };
    messagesIn.splice(1, 0, {
      role: "system",
      content: "<task-notification>nightly build finished</task-notification>",
    });
    const out = lanePassthroughClaude(true, body, PROVIDER);
    const messages = out.messages as Message[];
    // The converted reminder folded away — no adjacent user turns anywhere.
    for (let i = 1; i < messages.length; i++) {
      assert.notEqual(messages[i].role, messages[i - 1].role, `adjacent users at ${i}`);
    }
    const firstUser = messages[0].content as JsonRecord[];
    assert.ok(Array.isArray(firstUser), "string neighbour normalized to a block array");
    assert.equal(firstUser[0].type, "text");
    assert.equal(firstUser[0].text, "Survey the gateway routing code.");
    assert.equal(
      String(firstUser[1].text).startsWith("<system-reminder>\n<task-notification>"),
      true,
      "reminder folded after the normalized previous text"
    );
  });

  test("claude passthrough: fold normalizes a STRING-content user neighbour (next shape)", () => {
    const body = clone(CLAUDE_BODY);
    // The crash shape from the nnd.61 trial: reminder followed by a plain-string user
    // turn. The next branch splices into the normalized array (insertAt 0 — the
    // normalized turn has no leading tool_result run).
    const messagesIn = body.messages as Message[];
    messagesIn[2] = { role: "user", content: "Here is what the grep found so far." };
    messagesIn.splice(2, 0, {
      role: "system",
      content: "<task-notification>nightly build finished</task-notification>",
    });
    const out = lanePassthroughClaude(true, body, PROVIDER);
    const messages = out.messages as Message[];
    for (let i = 1; i < messages.length; i++) {
      assert.notEqual(messages[i].role, messages[i - 1].role, `adjacent users at ${i}`);
    }
    const foldedTurn = messages.find(
      (message) =>
        Array.isArray(message.content) &&
        (message.content as JsonRecord[]).some((block) =>
          String(block.text ?? "").includes("<task-notification>nightly build finished")
        )
    );
    assert.ok(foldedTurn, "reminder must fold into its next user turn");
    const content = foldedTurn.content as JsonRecord[];
    assert.deepEqual(
      content.map((block) => block.text),
      [
        // next branch: the normalized string turn has no tool_result run → insertAt 0.
        "<system-reminder>\n<task-notification>nightly build finished</task-notification>\n</system-reminder>",
        // the turn's own text.
        "Here is what the grep found so far.",
        // the fixture's later reminder folds into the same turn via the previous branch.
        "<system-reminder>\n<total_tokens>14984740 tokens left</total_tokens>\n</system-reminder>",
      ]
    );
    assert.deepEqual(
      (messages[0].content as JsonRecord[]).map((block) => block.text),
      ["Survey the gateway routing code."],
      "leading turn untouched by this fold"
    );
  });

  test("cc bridge, openai inbound: system array holds only the leading prompt, reminders ride in messages", () => {
    const out = laneCcBridgeOpenai(true);
    const system = out.system as Array<JsonRecord>;
    // The default CC skeleton block + the client's index-0 prompt — nothing hoisted.
    assert.equal(system.length, 2);
    assert.equal(
      system.some((block) => String(block.text).includes("<total_tokens>")),
      false
    );
    assert.equal(
      system.some((block) => String(block.text).includes("hasn't been used recently")),
      false
    );
    const roles = rolesOf(out);
    assert.equal(roles.includes("system"), false);
    assert.equal(reminderBlockCount(out), 3);
  });

  test("cc bridge, claude inbound semantic: clone path keeps the folded reminder next to its tool results", () => {
    const out = laneCcBridgeClaudeSemantic(true);
    const messages = out.messages as Message[];
    // The CC bridge prepends its default skeleton when the client's prompt lacks it;
    // either way no hoisted reminder block may appear in system.
    const system = out.system as Array<JsonRecord>;
    assert.ok(system.length >= 1);
    assert.equal(
      system.some((block) => String(block.text).includes("<total_tokens>")),
      false
    );
    assert.equal(
      system.some((block) => String(block.text).includes("hasn't been used recently")),
      false
    );
    assert.equal(rolesOf(out).includes("system"), false);
    const toolResultTurn = messages.find(
      (message) =>
        Array.isArray(message.content) &&
        (message.content as JsonRecord[]).some((block) => block.type === "tool_result")
    );
    assert.ok(toolResultTurn);
    const content = toolResultTurn.content as JsonRecord[];
    assert.deepEqual(
      content.map((block) => block.type),
      ["tool_result", "tool_result", "text"]
    );
    assert.equal(String(content[2].text).startsWith("<system-reminder>\n<total_tokens>"), true);
  });

  test("claude→openai: converted reminders leave as independent user turns (demote lane becomes a no-op)", () => {
    const out = laneClaudeToOpenai(true);
    const roles = rolesOf(out);
    assert.equal(
      roles.filter((role) => role === "system").length,
      1,
      "only the translator-made index-0 system"
    );
    assert.equal(reminderBlockCount(out), 2);
  });

  test("openai→openai: converted reminders stay independent user turns, adjacent users never merge", () => {
    const out = laneOpenaiToOpenai(true);
    const roles = rolesOf(out);
    const expected = (OPENAI_BODY.messages as Message[]).map((message) =>
      message.role === "system" ? "system" : message.role
    );
    // index 0 keeps its role; the three mid-conversation reminders become user turns;
    // order preserved (no merge, no hoist). Upstream 5e4fa366a9 (v3.8.56) drops a
    // repeated tool result for the same tool call, so the second call_1 tool message
    // no longer passes through — E′'s own invariant (adjacent users never merge,
    // reminders ride as independent user turns) is unaffected.
    assert.deepEqual(roles, [
      "system",
      "user",
      "user",
      "user",
      "user",
      "assistant",
      "tool",
      "user",
      "assistant",
      "tool",
      "user",
    ]);
    assert.equal(roles.length, expected.length - 1);
    assert.equal(reminderBlockCount(out), 3);
  });

  test("developer role converts under the same rule", () => {
    const body = clone(CLAUDE_BODY);
    (body.messages as Message[]).splice(4, 0, {
      role: "developer",
      content: "Reviewer asked to keep answers short.",
    });
    const converted = clone(body);
    convertMidConversationSystemTurnsToUser(converted);
    const messages = converted.messages as Message[];
    assert.equal(messages[4].role, "user");
    const blocks = messages[4].content as JsonRecord[];
    assert.equal(blocks.length, 1);
    assert.equal(
      blocks[0].text,
      "<system-reminder>\nReviewer asked to keep answers short.\n</system-reminder>"
    );
  });

  test("nested wrapper tags are escaped with the client's exact form", () => {
    const body = clone(CLAUDE_BODY);
    (body.messages as Message[]).splice(4, 0, {
      role: "system",
      content:
        "outer <system-reminder>nested</system-reminder> and </SYSTEM-REMINDER close variant",
    });
    const converted = clone(body);
    convertMidConversationSystemTurnsToUser(converted);
    const blocks = (converted.messages as Message[])[4].content as JsonRecord[];
    assert.equal(
      blocks[0].text,
      "<system-reminder>\nouter &lt;system-reminder>nested&lt;/system-reminder> and &lt;/SYSTEM-REMINDER close variant\n</system-reminder>"
    );
  });

  test("directive-only system messages are left for the existing directive handling", () => {
    const body = clone(CLAUDE_BODY);
    (body.messages as Message[]).splice(4, 0, {
      role: "system",
      content: [],
      output_config: { effort: "high" },
    });
    const converted = clone(body);
    convertMidConversationSystemTurnsToUser(converted);
    assert.equal((converted.messages as Message[])[4].role, "system");
  });

  test("sub-agent double system head stays in the leading run", () => {
    const body = clone(CLAUDE_BODY);
    (body.messages as Message[]).unshift(
      { role: "system", content: "Static second head block." },
      { role: "system", content: "First head block." }
    );
    const converted = clone(body);
    convertMidConversationSystemTurnsToUser(converted);
    const messages = converted.messages as Message[];
    // The whole leading run (both heads) is left for the top-level system hoist.
    assert.equal(messages[0].role, "system");
    assert.equal(messages[1].role, "system");
    assert.equal(messages[2].role, "user");
  });

  test("conversion is deterministic and idempotent", () => {
    const once = clone(CLAUDE_BODY);
    convertMidConversationSystemTurnsToUser(once);
    const twice = clone(once);
    convertMidConversationSystemTurnsToUser(twice);
    assert.equal(bytes(twice), bytes(once));
    const again = clone(CLAUDE_BODY);
    convertMidConversationSystemTurnsToUser(again);
    assert.equal(bytes(again), bytes(once));
  });
});

// ── the disease, locked: prefix stability across rounds ──────────────────────

/** Round 1: clean continuation (no reminder). Round 2: the same history + one reminder. */
function roundBodies(): { round1: JsonRecord; round2: JsonRecord } {
  const round1 = clone(CLAUDE_BODY);
  (round1.messages as Message[]) = (round1.messages as Message[]).filter(
    (message) => message.role !== "system"
  );
  const round2 = clone(round1);
  (round2.messages as Message[]).splice(3, 0, {
    role: "system",
    content: "<total_tokens>14984740 tokens left</total_tokens>",
  });
  return { round1, round2 };
}

describe("prefix stability across rounds", () => {
  test("switch on: system byte-stable, messages grow append-only (injection round = slot-wise prefix)", () => {
    const { round1, round2 } = roundBodies();
    const out1 = lanePassthroughClaude(true, round1, PROVIDER);
    const out2 = lanePassthroughClaude(true, round2, PROVIDER);
    assert.equal(bytes(out2.system), bytes(out1.system), "system array must not grow");
    assert.equal(assertAppendOnlyGrowth(out1, out2), 1, "only the fold target slot may diverge");
    const roles = rolesOf(out2);
    assert.equal(roles.includes("system"), false);
    assert.equal(reminderBlockCount(out2), 1);
    const toolResultTurn = (out2.messages as Message[]).find(
      (message) =>
        Array.isArray(message.content) &&
        (message.content as JsonRecord[]).some((block) => block.type === "tool_result")
    );
    assert.equal(
      String((toolResultTurn?.content as JsonRecord[]).at(-1)?.text).startsWith(
        "<system-reminder>"
      ),
      true
    );
  });

  test("switch on: cc-bridge openai lane keeps the same two invariants", () => {
    const round1 = clone(OPENAI_BODY);
    (round1.messages as Message[]) = (round1.messages as Message[]).filter(
      (message, index) => message.role !== "system" || index === 0
    );
    const round2 = clone(round1);
    (round2.messages as Message[]).splice(4, 0, {
      role: "system",
      content: "<total_tokens>14984740 tokens left</total_tokens>",
    });
    const toBody = (round: JsonRecord, on: boolean): JsonRecord => {
      const converted = clone(round);
      if (on) convertMidConversationSystemTurnsToUser(converted);
      return buildClaudeCodeCompatibleRequest({
        sourceBody: converted,
        normalizedBody: clone(converted),
        claudeBody: null,
        model: MODEL,
        stream: false,
        sessionId: SESSION_ID,
        cwd: CWD,
        preserveCacheControl: false,
      }) as JsonRecord;
    };
    const out1 = toBody(round1, true);
    const out2 = toBody(round2, true);
    assert.equal(bytes(out2.system), bytes(out1.system));
    assert.equal(assertAppendOnlyGrowth(out1, out2), 1);
    assert.equal(reminderBlockCount(out2), 1);
  });

  test("switch off (control): the hoisted reminder grows system and never reaches messages", () => {
    const { round1, round2 } = roundBodies();
    const out1 = lanePassthroughClaude(false, round1, PROVIDER);
    const out2 = lanePassthroughClaude(false, round2, PROVIDER);
    // The disease signature: the reminder rides the head of the prompt, so the system
    // array the previous round cached is gone.
    assert.notEqual(bytes(out2.system), bytes(out1.system));
    const system2 = out2.system as Array<JsonRecord>;
    assert.equal(
      system2.some((block) => String(block.text).includes("<total_tokens>")),
      true,
      "control: the reminder was hoisted into system"
    );
    assert.equal(reminderBlockCount(out2), 0, "control: no reminder text in any message");
  });
});
