/**
 * Run: node --import tsx/esm --test tests/unit/env-flag.test.ts
 *
 * envFlag — canonical boolean env vocabulary (iid 260 audit #18: four
 * implementations had drifted; this pins the single source of truth).
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { resolveEnvFlag, isEnvFlagOn } from "../../open-sse/utils/envFlag.ts";

describe("resolveEnvFlag canonical vocabulary", () => {
  test("canonical truthy values", () => {
    assert.equal(resolveEnvFlag("1"), "on");
    assert.equal(resolveEnvFlag("true"), "on");
    assert.equal(resolveEnvFlag("ON"), "on");
    assert.equal(resolveEnvFlag(" true "), "on");
  });
  test("canonical falsy values", () => {
    assert.equal(resolveEnvFlag("0"), "off");
    assert.equal(resolveEnvFlag("FALSE"), "off");
    assert.equal(resolveEnvFlag("off"), "off");
  });
  test("unset and unrecognized → unset (caller default)", () => {
    assert.equal(resolveEnvFlag(undefined), "unset");
    assert.equal(resolveEnvFlag(null), "unset");
    assert.equal(resolveEnvFlag(""), "unset");
    assert.equal(resolveEnvFlag("   "), "unset");
    assert.equal(resolveEnvFlag("yes"), "unset");
    assert.equal(resolveEnvFlag("random"), "unset");
  });
});

describe("isEnvFlagOn opt-in gate helper", () => {
  test("on only for canonical truthy values", () => {
    assert.equal(isEnvFlagOn("1"), true);
    assert.equal(isEnvFlagOn("on"), true);
    assert.equal(isEnvFlagOn("yes"), false);
    assert.equal(isEnvFlagOn(undefined), false);
    assert.equal(isEnvFlagOn("0"), false);
  });
});
