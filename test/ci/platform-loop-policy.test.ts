import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { readLoopPolicy } from "../../src/ci/loop-policy";
import {
  exchangePlatformToken,
  runPlatformConnect,
} from "../../src/ci/platform";

const OIDC_URL = "https://token.actions.example/id?api-version=2.0";
const ENV = {
  ACTIONS_ID_TOKEN_REQUEST_URL: OIDC_URL,
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request-bearer-secret",
  CRYSK_DISPATCH_ID: "dispatch-123",
};
const SUCCESS = { github_token: "ghs_installation", run_token: "run_token" };
const POLICY = {
  override_allowed: true,
  agent_override: "auto",
  agent_force_review: "auto",
  forced_review_limit: 4,
};

function fakeFetch(body: unknown) {
  const fn = (async (url: string | URL | Request) => {
    if (String(url).startsWith(OIDC_URL)) {
      return Response.json({ value: "oidc.jwt" });
    }
    return Response.json(body);
  }) as unknown as typeof fetch;
  return { fn };
}

const exchange = (body: unknown, extra: { ignoreConfig?: boolean } = {}) => {
  const { fn } = fakeFetch(body);
  return exchangePlatformToken({
    fetch: fn,
    env: ENV,
    baseUrl: "https://platform.test",
    mask: () => {},
    ...extra,
  });
};

async function connect(body: unknown) {
  const outputs: string[] = [];
  const { fn } = fakeFetch(body);
  const code = await runPlatformConnect({
    fetch: fn,
    env: ENV,
    baseUrl: "https://platform.test",
    stdout: () => {},
    appendOutput: (text) => outputs.push(text),
    configDir: path.join(
      mkdtempSync(path.join(tmpdir(), "crysk-loop-policy-")),
      "platform",
    ),
  });
  return { code, outputs };
}

// The loop policy is advice: the first connect step asks for it, and a malformed one is dropped.
describe("the loop policy at the token exchange", () => {
  test("a well-formed loop_policy becomes the camel-case policy", async () => {
    const result = await exchange({ ...SUCCESS, loop_policy: POLICY });
    expect(result).toMatchObject({
      ok: true,
      loopPolicy: {
        overrideAllowed: true,
        agentOverride: "auto",
        agentForceReview: "auto",
        forcedReviewLimit: 4,
      },
    });
  });

  test("a refresh step never keeps a loop policy", async () => {
    const result = await exchange(
      { ...SUCCESS, loop_policy: POLICY },
      { ignoreConfig: true },
    );
    expect(result.ok).toBe(true);
    expect("loopPolicy" in result).toBe(false);
  });

  test("a response without loop_policy leaves it unset and the exchange succeeds", async () => {
    const result = await exchange(SUCCESS);
    expect(result.ok).toBe(true);
    expect("loopPolicy" in result).toBe(false);
  });

  test("malformed loop policies are dropped and the exchange still succeeds", async () => {
    for (const loop_policy of [
      "auto",
      1,
      [1],
      { override_allowed: "false" },
      { forced_review_limit: 0 },
    ]) {
      const result = await exchange({ ...SUCCESS, loop_policy });
      expect(result.ok).toBe(true);
      expect("loopPolicy" in result).toBe(false);
    }
  });
});

describe("the connect step's loop-policy output", () => {
  test("a valid policy becomes one line of JSON in the response's own field names", async () => {
    const { code, outputs } = await connect({
      ...SUCCESS,
      loop_policy: POLICY,
    });
    expect(code).toBe(0);
    const lines = outputs.filter((o) => o.startsWith("loop-policy="));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toBe(
      'loop-policy={"override_allowed":true,"agent_override":"auto","agent_force_review":"auto","forced_review_limit":4}\n',
    );
    const line = lines[0] ?? "";
    expect(
      readLoopPolicy({
        CRYSK_PLATFORM_LOOP_POLICY: line.slice("loop-policy=".length).trim(),
      }),
    ).toEqual({
      overrideAllowed: true,
      agentOverride: "auto",
      agentForceReview: "auto",
      forcedReviewLimit: 4,
    });
  });

  test("a response without a policy writes no loop-policy output", async () => {
    const { outputs } = await connect(SUCCESS);
    expect(outputs.some((o) => o.startsWith("loop-policy="))).toBe(false);
  });
});
