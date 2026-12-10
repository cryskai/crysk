import { describe, expect, test } from "bun:test";
import {
  DEFAULT_LOOP_POLICY,
  parseLoopPolicy,
  readLoopPolicy,
  serializeLoopPolicy,
} from "../../src/ci/loop-policy";

const AUTO = {
  override_allowed: true,
  agent_override: "auto",
  agent_force_review: "auto",
  forced_review_limit: 5,
};

describe("parseLoopPolicy", () => {
  test("reads every field", () => {
    expect(parseLoopPolicy(AUTO)).toEqual({
      overrideAllowed: true,
      agentOverride: "auto",
      agentForceReview: "auto",
      forcedReviewLimit: 5,
    });
  });

  test("an empty object is the defaults", () => {
    expect(parseLoopPolicy({})).toEqual(DEFAULT_LOOP_POLICY);
  });

  test("absent, null, an array or a scalar is no policy", () => {
    for (const value of [undefined, null, [], "auto", 1, true]) {
      expect(parseLoopPolicy(value)).toBeUndefined();
    }
  });

  test("one malformed field drops the whole value, never a field falling back to its default", () => {
    for (const bad of [
      { override_allowed: "false" },
      { agent_override: "yes" },
      { agent_force_review: "AUTO" },
      { forced_review_limit: 0 },
      { forced_review_limit: 2.5 },
      { forced_review_limit: "3" },
      { forced_review_limit: 1001 },
    ]) {
      expect(parseLoopPolicy({ ...AUTO, ...bad })).toBeUndefined();
    }
  });

  test("overrides turned off force the agent's override back to ask", () => {
    expect(
      parseLoopPolicy({ ...AUTO, override_allowed: false })?.agentOverride,
    ).toBe("ask");
  });

  test("an unknown field is ignored", () => {
    expect(parseLoopPolicy({ ...AUTO, later: 1 })?.forcedReviewLimit).toBe(5);
  });
});

describe("serializeLoopPolicy and readLoopPolicy", () => {
  test("round-trip through the run step's environment", () => {
    const policy = parseLoopPolicy(AUTO);
    if (policy === undefined) throw new Error("fixture must parse");
    expect(
      readLoopPolicy({
        CRYSK_PLATFORM_LOOP_POLICY: serializeLoopPolicy(policy),
      }),
    ).toEqual(policy);
  });

  test("empty, absent or malformed reads as no policy", () => {
    expect(readLoopPolicy({})).toBeUndefined();
    expect(readLoopPolicy({ CRYSK_PLATFORM_LOOP_POLICY: "" })).toBeUndefined();
    expect(
      readLoopPolicy({ CRYSK_PLATFORM_LOOP_POLICY: "{not json" }),
    ).toBeUndefined();
  });
});
