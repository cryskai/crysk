// odd/tasks/claude-credential-fallback.md S3: a move to an API key is
// permitted only when the PR would also have been admitted on the key.
import { describe, expect, test } from "bun:test";
import { claudeFallbackPermit } from "../../src/pr/fallback-permit";

const SMALL = {
  to: "api_key" as const,
  isCi: true,
  force: false,
  effectiveLines: 120,
  effectiveFiles: 4,
  flags: {},
  config: undefined,
  limits: undefined,
  roleBilling: undefined,
};

describe("claudeFallbackPermit", () => {
  test("a small PR with no platform limits may move to the key", () => {
    expect(claudeFallbackPermit(SMALL)).toEqual({ permitted: true });
  });

  test("over the metered file limit (50 by default) it may not", () => {
    expect(claudeFallbackPermit({ ...SMALL, effectiveFiles: 51 })).toEqual({
      permitted: false,
      reason:
        "the PR changes 51 files, over the 50-file limit for a review billed on an API key",
    });
  });

  test("over the metered line limit (4000 by default) it may not", () => {
    const permit = claudeFallbackPermit({ ...SMALL, effectiveLines: 4001 });
    expect(permit.permitted).toBe(false);
  });

  test("the repo's own size config is the limit when set", () => {
    expect(
      claudeFallbackPermit({
        ...SMALL,
        effectiveFiles: 80,
        config: { max_changed_files: 100 },
      }),
    ).toEqual({ permitted: true });
  });

  test("the platform's dollar limits apply as for a run started on the key", () => {
    const permit = claudeFallbackPermit({
      ...SMALL,
      limits: { reviewUsd: 1, estimateUsd: 3 },
    });
    expect(permit).toEqual({
      permitted: false,
      reason: "the review's estimate is over the platform's per-review limit",
    });
    expect(
      claudeFallbackPermit({ ...SMALL, limits: { monthLeftUsd: 0 } }),
    ).toEqual({
      permitted: false,
      reason: "the platform's monthly API limit is used up",
    });
  });

  test("a forced run (/crysk review) is permitted, as it clears the gates themselves", () => {
    expect(
      claudeFallbackPermit({
        ...SMALL,
        force: true,
        effectiveFiles: 500,
        limits: { monthLeftUsd: 0 },
      }),
    ).toEqual({ permitted: true });
  });

  test("a move to the subscription bills nothing per token and needs no gate", () => {
    expect(
      claudeFallbackPermit({
        ...SMALL,
        to: "subscription",
        effectiveFiles: 500,
        limits: { monthLeftUsd: 0 },
      }),
    ).toEqual({ permitted: true });
  });

  test("a local run already passed its size gate and reads no platform limits", () => {
    expect(
      claudeFallbackPermit({ ...SMALL, isCi: false, effectiveFiles: 120 }),
    ).toEqual({ permitted: true });
  });
});
