import { describe, expect, test } from "bun:test";
import { classifyCliError } from "#ci/classify-error";
import {
  GhCallError,
  type GhFailureKind,
  ghFailureKind,
  ghRetryDelayMs,
  retryGh,
} from "#pr/gh-failure";

describe("ghFailureKind", () => {
  const cases: [string, GhFailureKind][] = [
    ["gh: Server Error (HTTP 502)", "transient"],
    ["gh: Service Unavailable (HTTP 503)", "transient"],
    ["gh: Unprocessable Entity (HTTP 422)", "rejected"],
    ["gh: Too Many Requests (HTTP 429)", "rate_limited"],
    [
      "You have exceeded a secondary rate limit and have been temporarily blocked (HTTP 403)",
      "rate_limited",
    ],
    ["Resource not accessible by integration (HTTP 403)", "refused"],
    ["gh: Bad credentials (HTTP 401)", "refused"],
    ["gh: Not Found (HTTP 404)", "refused"],
    ["gh timed out after 120000 ms", "transient"],
    ["error connecting to api.github.com", "transient"],
    ["boom", "refused"],
  ];
  for (const [stderr, kind] of cases) {
    test(`${stderr} is ${kind}`, () => {
      expect(ghFailureKind(stderr)).toBe(kind);
    });
  }
});

describe("GhCallError", () => {
  test("a 502 carries a github class with its status", () => {
    const error = new GhCallError("post failed", "gh: Server Error (HTTP 502)");
    expect(error.cls).toEqual({ kind: "github", status: 502 });
    expect(error.failure).toBe("transient");
    expect(classifyCliError(error)).toEqual({ kind: "github", status: 502 });
  });

  test("a rate limited 403 carries rateLimited", () => {
    const error = new GhCallError(
      "post failed",
      "You have exceeded a secondary rate limit (HTTP 403)",
    );
    expect(error.cls).toEqual({
      kind: "github",
      status: 403,
      rateLimited: true,
    });
  });

  test("no status means no class", () => {
    const error = new GhCallError(
      "gh timed out after 120000 ms",
      "gh timed out after 120000 ms",
    );
    expect(error.cls).toBeUndefined();
    expect(error.failure).toBe("transient");
  });
});

describe("ghRetryDelayMs", () => {
  test("transient and rate limited have their schedules, the rest none", () => {
    expect(ghRetryDelayMs("transient", 0)).toBe(10_000);
    expect(ghRetryDelayMs("transient", 1)).toBe(30_000);
    expect(ghRetryDelayMs("transient", 2)).toBeUndefined();
    expect(ghRetryDelayMs("rate_limited", 0)).toBe(60_000);
    expect(ghRetryDelayMs("rate_limited", 1)).toBe(120_000);
    expect(ghRetryDelayMs("refused", 0)).toBeUndefined();
    expect(ghRetryDelayMs("rejected", 0)).toBeUndefined();
  });
});

describe("retryGh", () => {
  test("succeeds on the third try with sleeps 10 s then 30 s", async () => {
    const sleeps: number[] = [];
    let calls = 0;
    const result = await retryGh(
      "reading",
      async () => {
        calls++;
        if (calls < 3) throw new GhCallError("x", "HTTP 502");
        return "done";
      },
      async (ms) => {
        sleeps.push(ms);
      },
    );
    expect(result).toBe("done");
    expect(calls).toBe(3);
    expect(sleeps).toEqual([10_000, 30_000]);
  });

  test("a third failure rethrows the original error", async () => {
    const original = new GhCallError("x", "HTTP 503");
    const sleeps: number[] = [];
    let calls = 0;
    await expect(
      retryGh(
        "reading",
        async () => {
          calls++;
          throw original;
        },
        async (ms) => {
          sleeps.push(ms);
        },
      ),
    ).rejects.toBe(original);
    expect(calls).toBe(3);
    expect(sleeps).toEqual([10_000, 30_000]);
  });

  test("a refused error and a plain Error are not retried", async () => {
    const sleeps: number[] = [];
    const sleep = async (ms: number) => {
      sleeps.push(ms);
    };
    let calls = 0;
    const refused = new GhCallError("x", "HTTP 401");
    await expect(
      retryGh(
        "reading",
        async () => {
          calls++;
          throw refused;
        },
        sleep,
      ),
    ).rejects.toBe(refused);
    await expect(
      retryGh(
        "reading",
        async () => {
          throw new Error("plain");
        },
        sleep,
      ),
    ).rejects.toThrow("plain");
    expect(calls).toBe(1);
    expect(sleeps).toEqual([]);
  });

  test("a rate limited failure sleeps 60 s then 120 s", async () => {
    const sleeps: number[] = [];
    await expect(
      retryGh(
        "posting",
        async () => {
          throw new GhCallError("x", "secondary rate limit (HTTP 403)");
        },
        async (ms) => {
          sleeps.push(ms);
        },
      ),
    ).rejects.toThrow("x");
    expect(sleeps).toEqual([60_000, 120_000]);
  });
});
