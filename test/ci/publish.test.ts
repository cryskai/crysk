// The outcome publisher (odd/tasks/agent-first-ci.md, T2b / S3, T2c). It speaks
// for the outcomes that happen BEFORE the CLI step starts: no credential, an
// unresolved PR, an unverifiable commenter permission, and an install step
// that failed. Once the CLI started, its cli.json decides: a reviewed run cleans
// up, and an error, a hunters-failed run or a progress record with no outcome is
// published. A run with no record took no lock, so it gets its comment alone.
// decidePublication is the pure table; runPublish is the shell.
//
// The builtins-only guard at the bottom mirrors the one in outcome.test.ts. The
// allowed relative imports are "./outcome" and "./override": both are builtins-only
// at runtime (outcome's repo imports are `import type`, erased at transpile; override
// imports nothing), and they need no node_modules, which is the only thing this step
// cannot have.

import { describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { classifyCliError, cliErrorParams } from "#ci/classify-error";
import { writeFatalCliRecord } from "#ci/cli-record";
import { chooseOpenCodeSecret, parseCryskSecrets } from "#ci/crysk-secrets";
import {
  CLI_RECORD_FILE,
  type CliRecord,
  PENDING_AT_FILE,
  parseCliRecord,
  parseTriggerRecord,
  type TriggerRecord,
} from "#ci/outcome";
import {
  CANCELLED_STATUS_DESCRIPTION,
  decideCancelSettle,
  decidePublication,
  runCancelSettle,
  runPublish,
} from "#ci/publish";
import { COMMIT_STATUS_CONTEXT } from "#pr/preflight";
import { CliError } from "../../src/errors";
import type { TransportFailureCause } from "../../src/execution/contracts";
import { OpenCodeCredentialRefusalError } from "../../src/review/route-preflight";
import { ClaudeCredentialRefusalError } from "../../src/security/claude-credential";

const REPO = "acme/widgets";
const SHA = "c".repeat(40);
// The head the trigger recorded, and a head the PR moved to before the CLI
// reviewed it. The CLI's cli.json may name REVIEWED_HEAD; the trigger's head is
// never a cleanup proof.
const TRIGGER_HEAD = "e".repeat(40);
const REVIEWED_HEAD = "d".repeat(40);
const RUN_URL = `https://github.com/${REPO}/actions/runs/4242`;
const MODULE_PATH = path.resolve(import.meta.dir, "../../src/ci/publish.ts");
const MARKER = `<!-- crysk-outcome v=1 head=${SHA} run=4242 attempt=1 -->`;
// The run this file's record belongs to is 4242, so a marker from an older run
// is 4000 and one from a newer run is 5000. Cleanup deletes only the older one.
const OLDER_MARKER = `<!-- pr-hero-outcome v=1 head=${SHA} run=4000 attempt=1 -->`;
const NEWER_MARKER = `<!-- pr-hero-outcome v=1 head=${SHA} run=5000 attempt=1 -->`;
// The same run's first attempt, which a re-run (attempt 2) must replace.
const FIRST_ATTEMPT_MARKER = `<!-- pr-hero-outcome v=1 head=${SHA} run=4242 attempt=1 -->`;
// What the CLI writes to cli.json when its review completed.
const REVIEWED: CliRecord = { v: 1, outcome: "reviewed" };

function record(overrides: Partial<TriggerRecord> = {}): TriggerRecord {
  return {
    v: 1,
    decision: "review",
    params: {},
    pr: 7,
    head_sha: SHA,
    repository: REPO,
    run_id: "4242",
    run_attempt: 1,
    run_url: RUN_URL,
    ...overrides,
  };
}

describe("decidePublication — the pure table", () => {
  test("no trigger record publishes nothing", () => {
    expect(decidePublication({ record: undefined, cliStarted: false })).toEqual(
      { kind: "none" },
    );
  });

  // WHY the record decides: once the CLI started, cli.json says what its run
  // did. A trigger head is never a cleanup proof, so the table never reads it.
  describe("once the CLI started, its record decides", () => {
    test("a reviewed record cleans up its PR, and posts neither status nor comment", () => {
      // WHY: an outcome comment from an earlier run contradicts the review this
      // run completed, and the CLI owns this run's status and comment. So the
      // plan names only the PR to clean, and the run whose comments may go.
      expect(
        decidePublication({
          record: record(),
          cliStarted: true,
          cliRecord: REVIEWED,
        }),
      ).toEqual({
        kind: "cleanup",
        repository: REPO,
        pr: 7,
        runId: "4242",
        runAttempt: 1,
      });
    });

    // F002: a failed `gh pr view` at trigger time records no head. The CLI's own
    // record does not need one.
    test("a reviewed record cleans up even when the trigger recorded no head", () => {
      expect(
        decidePublication({
          record: record({ head_sha: undefined }),
          cliStarted: true,
          cliRecord: REVIEWED,
        }),
      ).toMatchObject({ kind: "cleanup", pr: 7 });
    });

    // F004: the PR head can move after the trigger. The reviewed record is the
    // proof of the review, whichever head the trigger saw.
    test("a reviewed record cleans up whatever head the trigger saw", () => {
      expect(
        decidePublication({
          record: record({ head_sha: TRIGGER_HEAD }),
          cliStarted: true,
          cliRecord: { ...REVIEWED, head_sha: REVIEWED_HEAD },
        }),
      ).toMatchObject({ kind: "cleanup", pr: 7 });
    });

    test("a reviewed record whose PR is unknown cleans nothing", () => {
      expect(
        decidePublication({
          record: record({ pr: undefined, head_sha: undefined }),
          cliStarted: true,
          cliRecord: REVIEWED,
        }),
      ).toEqual({ kind: "none" });
    });

    // WHY the status rides on the cleanup: the review completed, but the CLI's final
    // status write did not land, and the CLI recorded that status. The publisher posts
    // it on the head that record names (the status's head, not the trigger's), then
    // cleans up as it does for any reviewed record.
    test("a reviewed record with an unsettled status names that status on the record's head, and still cleans up", () => {
      const description = "crysk: 2 blocking finding(s) — fix and push";
      expect(
        decidePublication({
          record: record({ head_sha: TRIGGER_HEAD }),
          cliStarted: true,
          cliRecord: {
            ...REVIEWED,
            head_sha: REVIEWED_HEAD,
            unsettled_status: { state: "failure", description },
          },
        }),
      ).toEqual({
        kind: "cleanup",
        repository: REPO,
        pr: 7,
        runId: "4242",
        runAttempt: 1,
        headSha: REVIEWED_HEAD,
        status: {
          state: "failure",
          context: "crysk",
          description,
          targetUrl: RUN_URL,
        },
      });
    });

    test("a reviewed record with an unsettled status and no PR still posts the status, and cleans nothing", () => {
      expect(
        decidePublication({
          record: record({ pr: undefined, head_sha: undefined }),
          cliStarted: true,
          cliRecord: {
            ...REVIEWED,
            head_sha: REVIEWED_HEAD,
            unsettled_status: {
              state: "success",
              description: "review complete",
            },
          },
        }),
      ).toEqual({
        kind: "cleanup",
        repository: REPO,
        pr: undefined,
        runId: "4242",
        runAttempt: 1,
        headSha: REVIEWED_HEAD,
        status: {
          state: "success",
          context: "crysk",
          description: "review complete",
          targetUrl: RUN_URL,
        },
      });
    });

    // Fix 4: the override cutoff rides on the cleanup beside the status it may guard, so the
    // publisher can judge an override against the cutoff the CLI computed, before it reposts.
    test("a reviewed record's override cutoff rides on the cleanup beside its unsettled status", () => {
      const CUTOFF = Date.parse("2026-10-17T12:00:00Z") - 5_000;
      expect(
        decidePublication({
          record: record(),
          cliStarted: true,
          cliRecord: {
            ...REVIEWED,
            head_sha: REVIEWED_HEAD,
            unsettled_status: {
              state: "success",
              description: "review complete",
            },
            override_cutoff_ms: CUTOFF,
          },
        }),
      ).toMatchObject({
        kind: "cleanup",
        headSha: REVIEWED_HEAD,
        overrideCutoffMs: CUTOFF,
      });
    });

    test("an unsettled status without a head names no status: the cleanup stands as before", () => {
      // toEqual, not toMatchObject: a key set to undefined must be absent here.
      expect(
        decidePublication({
          record: record(),
          cliStarted: true,
          cliRecord: {
            ...REVIEWED,
            unsettled_status: {
              state: "success",
              description: "review complete",
            },
          },
        }),
      ).toEqual({
        kind: "cleanup",
        repository: REPO,
        pr: 7,
        runId: "4242",
        runAttempt: 1,
      });
    });

    test.each(["size", "budget", "coverage", "manual-required"] as const)(
      "a CLI skip for %s posts nothing: the CLI already posted its own notice",
      (skip) => {
        expect(
          decidePublication({
            record: record(),
            cliStarted: true,
            cliRecord: { v: 1, outcome: "skipped", skip },
          }),
        ).toEqual({ kind: "none" });
      },
    );

    test("a yielded run posts nothing: the CLI already posted its own notice", () => {
      expect(
        decidePublication({
          record: record(),
          cliStarted: true,
          cliRecord: { v: 1, outcome: "yielded" },
        }),
      ).toEqual({ kind: "none" });
    });

    test("hunters-failed is an error publication with its own code, on the trigger's head when the record has none", () => {
      const plan = decidePublication({
        record: record(),
        cliStarted: true,
        cliRecord: { v: 1, outcome: "hunters-failed" },
      });
      expect(plan.kind).toBe("remote");
      if (plan.kind !== "remote") return;
      expect(plan.rendered.code).toBe("CRYSK-HUNTERS-FAILED");
      expect(plan.rendered.annotation).toStartWith(
        "::error title=crysk CRYSK-HUNTERS-FAILED::",
      );
      expect(plan.rendered.annotation).toContain(
        "each hunter's session ended without a result",
      );
      expect(plan.headSha).toBe(SHA);
    });

    test("hunters-failed names the head the CLI recorded, over the trigger's", () => {
      const plan = decidePublication({
        record: record(),
        cliStarted: true,
        cliRecord: { v: 1, outcome: "hunters-failed", head_sha: REVIEWED_HEAD },
      });
      expect(plan.kind).toBe("remote");
      if (plan.kind !== "remote") return;
      expect(plan.headSha).toBe(REVIEWED_HEAD);
      expect(plan.status?.description).toStartWith("CRYSK-HUNTERS-FAILED: ");
    });

    test("every failed hunter model_unavailable renders CRYSK-MODEL-UNAVAILABLE with the provider and model", () => {
      const plan = decidePublication({
        record: record(),
        cliStarted: true,
        cliRecord: {
          v: 1,
          outcome: "hunters-failed",
          head_sha: REVIEWED_HEAD,
          hunter_failures: [
            {
              cause: "model_unavailable",
              provider: "opencode",
              model: "gpt-4o",
            },
            {
              cause: "model_unavailable",
              provider: "opencode",
              model: "gpt-4o",
            },
          ],
        },
      });
      expect(plan.kind).toBe("remote");
      if (plan.kind !== "remote") return;
      expect(plan.rendered.code).toBe("CRYSK-MODEL-UNAVAILABLE");
      expect(plan.rendered.annotation).toContain("Provider opencode: ");
      expect(plan.rendered.annotation).toContain("gpt-4o");
      expect(plan.status?.description).toStartWith("CRYSK-MODEL-UNAVAILABLE: ");
    });

    test("every failed hunter sharing one detail puts it in the status, annotation and summary", () => {
      const detail =
        "Anthropic API: Invalid API key · Fix external API key (HTTP 401)";
      const plan = decidePublication({
        record: record(),
        cliStarted: true,
        cliRecord: {
          v: 1,
          outcome: "hunters-failed",
          head_sha: REVIEWED_HEAD,
          hunter_failures: [
            { cause: "auth_invalid", detail },
            { cause: "auth_invalid", detail },
          ],
        },
      });
      expect(plan.kind).toBe("remote");
      if (plan.kind !== "remote") return;
      // The credential's secret name is unknown here, so the generic code carries the detail.
      expect(plan.rendered.code).toBe("CRYSK-HUNTERS-FAILED");
      expect(plan.rendered.annotation).toContain("Invalid API key");
      expect(plan.rendered.annotation).not.toContain(
        "each hunter's session ended without a result",
      );
      expect(plan.rendered.summary.join("\n")).toContain("Invalid API key");
      const description = plan.status?.description ?? "";
      expect(description).toStartWith("CRYSK-HUNTERS-FAILED: ");
      expect(description).toContain("Anthropic API: Invalid API key");
      expect(description.length).toBeLessThanOrEqual(140);
    });

    test("a long shared detail is cut inside the status limit", () => {
      const detail = `Anthropic API: ${"word ".repeat(40).trim()} (HTTP 400)`;
      const plan = decidePublication({
        record: record(),
        cliStarted: true,
        cliRecord: {
          v: 1,
          outcome: "hunters-failed",
          head_sha: REVIEWED_HEAD,
          hunter_failures: [{ detail }, { detail }],
        },
      });
      expect(plan.kind).toBe("remote");
      if (plan.kind !== "remote") return;
      const description = plan.status?.description ?? "";
      expect(description.length).toBeLessThanOrEqual(140);
      expect(description).toContain("Anthropic API: word");
    });

    test("every failed hunter out of quota renders CRYSK-PROVIDER-LIMITED with the provider's words", () => {
      const detail =
        "Anthropic API: Credit balance is too low to access the Anthropic API. (HTTP 400)";
      const plan = decidePublication({
        record: record(),
        cliStarted: true,
        cliRecord: {
          v: 1,
          outcome: "hunters-failed",
          head_sha: REVIEWED_HEAD,
          hunter_failures: [
            { cause: "quota_exhausted", detail },
            { cause: "quota_exhausted", detail },
          ],
        },
      });
      expect(plan.kind).toBe("remote");
      if (plan.kind !== "remote") return;
      expect(plan.rendered.code).toBe("CRYSK-PROVIDER-LIMITED");
      expect(plan.rendered.annotation).toContain("Credit balance is too low");
      expect(plan.status?.description).toStartWith("CRYSK-PROVIDER-LIMITED: ");
    });

    test("hunters that failed with different details keep the generic text", () => {
      const plan = decidePublication({
        record: record(),
        cliStarted: true,
        cliRecord: {
          v: 1,
          outcome: "hunters-failed",
          head_sha: REVIEWED_HEAD,
          hunter_failures: [
            { detail: "Anthropic API: Invalid API key (HTTP 401)" },
            { detail: "Anthropic API: Forbidden (HTTP 403)" },
          ],
        },
      });
      expect(plan.kind).toBe("remote");
      if (plan.kind !== "remote") return;
      expect(plan.rendered.code).toBe("CRYSK-HUNTERS-FAILED");
      expect(plan.rendered.annotation).toContain(
        "each hunter's session ended without a result",
      );
      expect(plan.rendered.annotation).not.toContain("Invalid API key");
    });

    test("a hunter with no detail among the failures keeps the generic text", () => {
      const plan = decidePublication({
        record: record(),
        cliStarted: true,
        cliRecord: {
          v: 1,
          outcome: "hunters-failed",
          head_sha: REVIEWED_HEAD,
          hunter_failures: [
            { detail: "Anthropic API: Invalid API key (HTTP 401)" },
            {},
          ],
        },
      });
      expect(plan.kind).toBe("remote");
      if (plan.kind !== "remote") return;
      expect(plan.rendered.annotation).toContain(
        "each hunter's session ended without a result",
      );
    });

    // S4/S6 of odd/tasks/claude-error-map.md: the credential the hunters ran on is named,
    // and the fix text matches the case instead of "wait or raise the quota".
    describe("a shared credential or quota cause names the credential and the matching fix", () => {
      function plan(failures: readonly Record<string, string>[]) {
        const result = decidePublication({
          record: record(),
          cliStarted: true,
          cliRecord: {
            v: 1,
            outcome: "hunters-failed",
            head_sha: REVIEWED_HEAD,
            hunter_failures: failures as never,
          },
        });
        if (result.kind !== "remote") throw new Error("expected a remote plan");
        return result;
      }
      const texts = (p: ReturnType<typeof plan>) =>
        [
          p.rendered.annotation,
          p.rendered.summary.join("\n"),
          p.rendered.what,
          p.status?.description ?? "",
          p.commentBody,
        ].join("\n");

      // U5: the hunter records the Claude CLI's variable; in the action that variable
      // was filled from the CRYSK_* secret the workflow passes, which the fix names.
      test.each([
        ["ANTHROPIC_API_KEY", "CRYSK_CLAUDE_API_KEY"],
        ["CLAUDE_CODE_OAUTH_TOKEN", "CRYSK_CLAUDE_OAUTH_TOKEN"],
      ])(
        "auth_invalid on %s renders CRYSK-CRED-REJECTED naming its CRYSK_* secret, %s",
        (credential, secret) => {
          const entry = {
            cause: "auth_invalid",
            provider: "anthropic",
            credential,
            detail:
              "Anthropic API: Invalid API key · Fix external API key (HTTP 401)",
          };
          const p = plan([entry, entry]);
          expect(p.rendered.code).toBe("CRYSK-CRED-REJECTED");
          expect(p.rendered.annotation).toContain(
            `rejected the credential in ${secret}`,
          );
          expect(p.rendered.annotation).toContain(`gh secret set ${secret}`);
          expect(p.rendered.annotation).not.toContain(credential);
          expect(p.rendered.annotation).toContain("Provider anthropic");
          expect(p.status?.description).toStartWith("CRYSK-CRED-REJECTED: ");
          expect(texts(p)).not.toMatch(/[{}]|<(?!\/?sub>)[a-z][a-z-]*>/);
        },
      );

      // S7: an OpenCode hunter records its CRYSK_OPENCODE_* secret, which the fix names as
      // it is, with the OpenCode fix and no Claude step.
      test.each([
        ["deepseek", "CRYSK_OPENCODE_DEEPSEEK_API_KEY", "gh secret set"],
        [
          "openai",
          "CRYSK_OPENCODE_OPENAI_OAUTH",
          "CRYSK_OPENCODE_OPENAI_API_KEY",
        ],
      ])(
        "auth_invalid on an OpenCode %s route renders CRYSK-CRED-REJECTED naming %s",
        (provider, secret, fix) => {
          const entry = { cause: "auth_invalid", provider, credential: secret };
          const p = plan([entry, entry]);
          expect(p.rendered.code).toBe("CRYSK-CRED-REJECTED");
          expect(p.rendered.annotation).toContain(
            `rejected the credential in ${secret}`,
          );
          expect(p.rendered.annotation).toContain(fix);
          expect(texts(p)).not.toContain("claude setup-token");
          expect(p.status?.description).toStartWith(
            `CRYSK-CRED-REJECTED: Provider ${provider} rejected the credential in ${secret}`,
          );
          expect(texts(p)).not.toMatch(/[{}]|<(?!\/?sub>)[a-z][a-z-]*>/);
        },
      );

      test("auth_invalid with a credential but no known provider keeps the generic code and the detail", () => {
        const entry = {
          cause: "auth_invalid",
          credential: "ANTHROPIC_API_KEY",
          detail: "Anthropic API: Invalid API key (HTTP 401)",
        };
        const p = plan([entry, entry]);
        expect(p.rendered.code).toBe("CRYSK-HUNTERS-FAILED");
        expect(p.rendered.annotation).toContain("Invalid API key");
      });

      // S5: the run uses the credential credentials.claude chose, so the way off the key
      // is to change that order, never to delete the secret.
      test("an empty credit balance on an API key says to add credit or change credentials.claude", () => {
        const entry = {
          cause: "quota_exhausted",
          provider: "anthropic",
          credential: "ANTHROPIC_API_KEY",
          detail: "Anthropic API: Credit balance is too low (HTTP 400)",
        };
        const p = plan([entry, entry]);
        expect(p.rendered.code).toBe("CRYSK-PROVIDER-LIMITED");
        const all = texts(p);
        expect(all).toContain("Credit balance is too low");
        expect(all).toContain(
          "Add credit to the Anthropic account behind the API key",
        );
        expect(all).not.toContain("ANTHROPIC_API_KEY");
        expect(all).toContain("credentials.claude");
        expect(all).toContain("CRYSK_CLAUDE_OAUTH_TOKEN");
        expect(all).not.toContain("gh secret delete");
        expect(all).not.toContain("Wait, or raise the quota");
        expect(all).not.toContain(
          "wait for the limit to reset or raise the quota",
        );
        expect(all).not.toMatch(/[{}]|<(?!\/?sub>)[a-z][a-z-]*>/);
      });

      test("a subscription usage limit on OAuth quotes the reset time and offers an API key", () => {
        const entry = {
          cause: "quota_exhausted",
          provider: "anthropic",
          credential: "CLAUDE_CODE_OAUTH_TOKEN",
          detail:
            "Anthropic API: You've hit your 5-hour limit · resets 12:40pm (Asia/Tokyo) (HTTP 429)",
        };
        const p = plan([entry, entry]);
        expect(p.rendered.code).toBe("CRYSK-PROVIDER-LIMITED");
        const all = texts(p);
        expect(all).toContain(
          "the Claude subscription reached its usage limit",
        );
        expect(all).toContain("resets 12:40pm (Asia/Tokyo)");
        expect(all).toContain("Re-run after");
        expect(all).toContain("gh secret set CRYSK_CLAUDE_API_KEY");
        expect(all).not.toContain("ANTHROPIC_API_KEY");
        // With the key listed (the default order lists it) a run moves to it
        // when the subscription runs out (credential fallback S1, S2).
        expect(all).toContain(
          "a run moves to the key when the subscription runs out",
        );
        expect(all).not.toContain("put api_key first");
        expect(all).toContain("CRYSK_CLAUDE_API_KEY");
        expect(all).not.toContain("raise the quota");
        expect(all).not.toMatch(/[{}]|<(?!\/?sub>)[a-z][a-z-]*>/);
      });

      // F001: the commit status is clipped at 140 characters, so the provider's words
      // (with the reset time) must come right after the code, before any explanation.
      describe("the status description keeps the provider's words", () => {
        const CREDIT = "Anthropic API: Credit balance is too low (HTTP 400)";
        const LIMIT =
          "Anthropic API: You've hit your 5-hour limit · resets 12:40pm (Asia/Tokyo) (HTTP 429)";

        test("an API key out of credit", () => {
          const entry = {
            cause: "quota_exhausted",
            provider: "anthropic",
            credential: "ANTHROPIC_API_KEY",
            detail: CREDIT,
          };
          const description = plan([entry, entry]).status?.description ?? "";
          expect(description).toStartWith(`CRYSK-PROVIDER-LIMITED: ${CREDIT}`);
          expect(description.length).toBeLessThanOrEqual(140);
        });

        test("a subscription usage limit keeps its reset time", () => {
          const entry = {
            cause: "quota_exhausted",
            provider: "anthropic",
            credential: "CLAUDE_CODE_OAUTH_TOKEN",
            detail: LIMIT,
          };
          const description = plan([entry, entry]).status?.description ?? "";
          expect(description).toStartWith(`CRYSK-PROVIDER-LIMITED: ${LIMIT}`);
          expect(description).toContain("resets 12:40pm (Asia/Tokyo)");
        });

        test("a quota whose credential is unknown or a bearer token keeps it too", () => {
          for (const credential of [undefined, "ANTHROPIC_AUTH_TOKEN"]) {
            const entry = {
              cause: "quota_exhausted",
              provider: "anthropic",
              detail: LIMIT,
              ...(credential === undefined ? {} : { credential }),
            };
            const description = plan([entry, entry]).status?.description ?? "";
            expect(description).toContain("resets 12:40pm (Asia/Tokyo)");
          }
        });

        test("the generic code keeps it for any other shared detail", () => {
          const entry = { cause: "network_transient", detail: LIMIT };
          const description = plan([entry, entry]).status?.description ?? "";
          expect(description).toStartWith("CRYSK-HUNTERS-FAILED: ");
          expect(description).toContain("resets 12:40pm (Asia/Tokyo)");
        });
      });

      // F003: the fix list starts with the fix for the secret that was rejected.
      describe("CRYSK-CRED-REJECTED leads with the fix for the secret it names", () => {
        function rejected(credential: string) {
          const entry = {
            cause: "auth_invalid",
            provider: "anthropic",
            credential,
            detail: "Anthropic API: Invalid API key (HTTP 401)",
          };
          const p = plan([entry, entry]);
          expect(p.rendered.code).toBe("CRYSK-CRED-REJECTED");
          return p;
        }

        test("ANTHROPIC_API_KEY: a new key, or change credentials.claude to the subscription", () => {
          const p = rejected("ANTHROPIC_API_KEY");
          const summary = p.rendered.summary.join("\n");
          expect(
            summary.indexOf("gh secret set CRYSK_CLAUDE_API_KEY"),
          ).toBeGreaterThan(-1);
          expect(summary).not.toContain("gh secret delete");
          expect(summary).toContain("credentials.claude");
          expect(summary).toContain("CRYSK_CLAUDE_OAUTH_TOKEN");
          expect(summary).not.toContain("claude setup-token");
          expect(p.rendered.annotation).toContain("credentials.claude");
          expect(p.rendered.annotation).not.toContain("delete");
        });

        test("CLAUDE_CODE_OAUTH_TOKEN: claude setup-token first", () => {
          const p = rejected("CLAUDE_CODE_OAUTH_TOKEN");
          const summary = p.rendered.summary.join("\n");
          expect(summary).toContain("claude setup-token");
          expect(summary).not.toContain("changes nothing");
          expect(summary).not.toContain("gh secret delete");
          expect(p.rendered.annotation).toContain("claude setup-token");
        });

        // The per-token fix has one command, the new key: the other way out is a config
        // change, so nothing a copied block runs can undo the key it just set.
        test("the per-token fix has no delete command at all", () => {
          const summary =
            rejected("ANTHROPIC_API_KEY").rendered.summary.join("\n");
          const blocks = summary.split("```").filter((_, i) => i % 2 === 1);
          expect(blocks.some((block) => block.includes("gh secret set"))).toBe(
            true,
          );
          expect(
            blocks.some((block) => block.includes("gh secret delete")),
          ).toBe(false);
        });

        // Per-token credentials win over the OAuth token in the CLI, so a rejected
        // ANTHROPIC_AUTH_TOKEN is fixed like a rejected key, never by setup-token.
        test("ANTHROPIC_AUTH_TOKEN gets the per-token fix, naming that secret", () => {
          const p = rejected("ANTHROPIC_AUTH_TOKEN");
          const summary = p.rendered.summary.join("\n");
          expect(p.rendered.annotation).toContain("ANTHROPIC_AUTH_TOKEN");
          expect(summary).toContain("gh secret set ANTHROPIC_AUTH_TOKEN");
          expect(summary).not.toContain("claude setup-token");
          expect(summary).not.toContain("ANTHROPIC_API_KEY");
        });
      });

      test("a quota cause whose credential is unknown keeps the quoted-detail wording", () => {
        const entry = {
          cause: "quota_exhausted",
          provider: "anthropic",
          detail: "Anthropic API: Credit balance is too low (HTTP 400)",
        };
        const p = plan([entry, entry]);
        expect(p.rendered.code).toBe("CRYSK-PROVIDER-LIMITED");
        expect(texts(p)).toContain("Credit balance is too low");
      });

      test("hunters that ran on different credentials do not name one", () => {
        const base = {
          cause: "auth_invalid",
          provider: "anthropic",
          detail: "Anthropic API: Invalid API key (HTTP 401)",
        };
        const p = plan([
          { ...base, credential: "ANTHROPIC_API_KEY" },
          { ...base, credential: "CLAUDE_CODE_OAUTH_TOKEN" },
        ]);
        expect(p.rendered.code).toBe("CRYSK-HUNTERS-FAILED");
      });

      test("a request too large for the model says to lower the size gate or exclude paths", () => {
        const entry = {
          cause: "context_window_exceeded",
          provider: "anthropic",
          detail: "Anthropic API: Prompt is too long",
        };
        const p = plan([entry, entry]);
        expect(p.rendered.code).toBe("CRYSK-HUNTERS-FAILED");
        const all = texts(p);
        expect(all).toContain("Prompt is too long");
        expect(all).toContain("max-changed-lines");
        expect(all).toContain(".cryskignore");
        expect(all).toContain(".prheroignore");
        expect(all).not.toMatch(/[{}]|<(?!\/?sub>)[a-z][a-z-]*>/);
      });

      test("a model the credential cannot reach (404) renders CRYSK-MODEL-UNAVAILABLE", () => {
        const entry = {
          cause: "model_unavailable",
          provider: "anthropic",
          model: "claude-nope",
          detail:
            "Anthropic API: There's an issue with the selected model (HTTP 404)",
        };
        const p = plan([entry, entry]);
        expect(p.rendered.code).toBe("CRYSK-MODEL-UNAVAILABLE");
      });

      test("transient causes keep CRYSK-HUNTERS-FAILED with the provider's words and the re-run fix", () => {
        for (const cause of ["rate_limit", "network_transient"]) {
          const entry = {
            cause,
            detail: "Anthropic API: Overloaded (HTTP 529)",
          };
          const p = plan([entry, entry]);
          expect(p.rendered.code).toBe("CRYSK-HUNTERS-FAILED");
          expect(texts(p)).toContain("Overloaded");
          expect(p.rendered.annotation).toContain("gh run rerun");
        }
      });
    });

    test("every failed hunter with a missing provider record renders CRYSK-CRED-UNUSABLE, owned by the configuration", () => {
      const plan = decidePublication({
        record: record(),
        cliStarted: true,
        cliRecord: {
          v: 1,
          outcome: "hunters-failed",
          head_sha: REVIEWED_HEAD,
          hunter_failures: [
            {
              cause: "missing_provider_record",
              provider: "opencode",
              model: "no-such-model-free",
            },
            {
              cause: "missing_provider_record",
              provider: "opencode",
              model: "no-such-model-free",
            },
          ],
        },
      });
      expect(plan.kind).toBe("remote");
      if (plan.kind !== "remote") return;
      expect(plan.rendered.code).toBe("CRYSK-CRED-UNUSABLE");
      expect(plan.rendered.owner).toBe("config");
      expect(plan.rendered.annotation).toContain("Your configuration: ");
      expect(plan.rendered.annotation).toContain(
        "route opencode/no-such-model-free has no usable credential record",
      );
      expect(plan.status?.description).toStartWith("CRYSK-CRED-UNUSABLE: ");
    });

    test("a missing provider record with no provider or model falls back to CRYSK-HUNTERS-FAILED, with no placeholder", () => {
      const plan = decidePublication({
        record: record(),
        cliStarted: true,
        cliRecord: {
          v: 1,
          outcome: "hunters-failed",
          hunter_failures: [{ cause: "missing_provider_record" }],
        },
      });
      if (plan.kind !== "remote") throw new Error("expected a remote plan");
      // WHY the fallback: the credential sentence names the backend, provider and step, and
      // this path knows none of them, so its own rendering would ship "<backend>/<provider>".
      expect(plan.rendered.code).toBe("CRYSK-HUNTERS-FAILED");
      expect(plan.rendered.annotation).not.toMatch(/<(?!\/?sub>)[a-z][a-z-]*>/);
    });

    test("a mix of a missing provider record and model_unavailable stays CRYSK-HUNTERS-FAILED", () => {
      const plan = decidePublication({
        record: record(),
        cliStarted: true,
        cliRecord: {
          v: 1,
          outcome: "hunters-failed",
          hunter_failures: [
            { cause: "missing_provider_record", provider: "opencode" },
            { cause: "model_unavailable", provider: "opencode" },
          ],
        },
      });
      if (plan.kind !== "remote") throw new Error("expected a remote plan");
      expect(plan.rendered.code).toBe("CRYSK-HUNTERS-FAILED");
    });

    test("every failed hunter with an unclassified runtime cause stays CRYSK-HUNTERS-FAILED", () => {
      const plan = decidePublication({
        record: record(),
        cliStarted: true,
        cliRecord: {
          v: 1,
          outcome: "hunters-failed",
          hunter_failures: [
            { cause: "runtime_unavailable", provider: "opencode" },
            { cause: "runtime_unavailable", provider: "opencode" },
          ],
        },
      });
      if (plan.kind !== "remote") throw new Error("expected a remote plan");
      expect(plan.rendered.code).toBe("CRYSK-HUNTERS-FAILED");
    });

    test("a model_unavailable with no provider or model falls back to CRYSK-HUNTERS-FAILED, since its fix names the provider", () => {
      const plan = decidePublication({
        record: record(),
        cliStarted: true,
        cliRecord: {
          v: 1,
          outcome: "hunters-failed",
          hunter_failures: [{ cause: "model_unavailable" }],
        },
      });
      if (plan.kind !== "remote") throw new Error("expected a remote plan");
      // WHY the fallback: "$ opencode models {provider}" and "a model that {provider} serves"
      // would name "<provider>" without a provider.
      expect(plan.rendered.code).toBe("CRYSK-HUNTERS-FAILED");
      expect(plan.rendered.annotation).not.toMatch(/<(?!\/?sub>)[a-z][a-z-]*>/);
    });

    test("a mix of model_unavailable and another cause stays CRYSK-HUNTERS-FAILED", () => {
      const plan = decidePublication({
        record: record(),
        cliStarted: true,
        cliRecord: {
          v: 1,
          outcome: "hunters-failed",
          hunter_failures: [
            { cause: "model_unavailable", provider: "opencode" },
            { cause: "network_transient", provider: "opencode" },
          ],
        },
      });
      if (plan.kind !== "remote") throw new Error("expected a remote plan");
      expect(plan.rendered.code).toBe("CRYSK-HUNTERS-FAILED");
    });

    test("an entry with no cause keeps CRYSK-HUNTERS-FAILED even beside model_unavailable entries", () => {
      const plan = decidePublication({
        record: record(),
        cliStarted: true,
        cliRecord: {
          v: 1,
          outcome: "hunters-failed",
          hunter_failures: [{ cause: "model_unavailable" }, {}],
        },
      });
      if (plan.kind !== "remote") throw new Error("expected a remote plan");
      expect(plan.rendered.code).toBe("CRYSK-HUNTERS-FAILED");
    });

    test("a record without the new fields renders CRYSK-HUNTERS-FAILED, unchanged", () => {
      const plan = decidePublication({
        record: record(),
        cliStarted: true,
        cliRecord: { v: 1, outcome: "hunters-failed" },
      });
      if (plan.kind !== "remote") throw new Error("expected a remote plan");
      expect(plan.rendered.code).toBe("CRYSK-HUNTERS-FAILED");
    });

    test("a CLI error is rendered from its class: a config class names its code and its owner", () => {
      const plan = decidePublication({
        record: record(),
        cliStarted: true,
        cliRecord: {
          v: 1,
          outcome: "error",
          cls: { kind: "config-parse", source: "extra-hunters" },
        },
      });
      expect(plan.kind).toBe("remote");
      if (plan.kind !== "remote") return;
      expect(plan.rendered.code).toBe("CRYSK-PROMPTSET-INVALID");
      expect(plan.rendered.owner).toBe("config");
    });

    // T2d-1 (S2), end to end: the CLI's fatal writer leaves cli.json, the publisher
    // reads it back, and the config-owned code and its owner lead reach the PR.
    test("a gotchas error written by the CLI renders CRYSK-GOTCHAS-MISSING under 'Your configuration:'", () => {
      const dir = mkdtempSync(path.join(os.tmpdir(), "pr-hero-gotchas-e2e-"));
      try {
        const env = { CRYSK_OUTCOME_DIR: dir };
        writeFatalCliRecord(
          classifyCliError(
            new CliError("gotchas file is still the scaffold", {
              cls: { kind: "gotchas", reason: "placeholder" },
            }),
          ),
          env,
        );
        const cliRecord = parseCliRecord(
          readFileSync(path.join(dir, CLI_RECORD_FILE), "utf8"),
        );
        const plan = decidePublication({
          record: record(),
          cliStarted: true,
          cliRecord,
        });
        expect(plan.kind).toBe("remote");
        if (plan.kind !== "remote") return;
        expect(plan.rendered.code).toBe("CRYSK-GOTCHAS-MISSING");
        expect(plan.rendered.owner).toBe("config");
        expect(plan.rendered.summary.join("\n")).toContain(
          "Your configuration: The review instructions file (REVIEW.md or .crysk/gotchas.md) is empty or still the scaffold",
        );
        expect(plan.status?.state).toBe("error");
        expect(plan.status?.description).toStartWith("CRYSK-GOTCHAS-MISSING");
        expect(plan.headSha).toBe(SHA);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    // Missing credential, end to end: admission's refusal is classified and its params
    // written by the CLI's fatal writer, and the publisher renders the credential code
    // with the route's fixes instead of CRYSK-UNCLASSIFIED.
    test("an OpenCode route with no credential record written by the CLI renders CRYSK-CRED-UNUSABLE naming the route", () => {
      const dir = mkdtempSync(path.join(os.tmpdir(), "pr-hero-cred-e2e-"));
      try {
        const error = new OpenCodeCredentialRefusalError({
          message: "models name OpenCode provider aiand (hunter-logic), but …",
          failureClass: "missing_provider_record",
          params: {
            backend: "opencode",
            provider: "aiand",
            model: "deepseek-ai/deepseek-v4.1-flash-1017",
            step: "hunter-logic",
            secret: "CRYSK_OPENCODE_AIAND_API_KEY",
          },
        });
        writeFatalCliRecord(
          classifyCliError(error),
          { CRYSK_OUTCOME_DIR: dir },
          cliErrorParams(error),
        );
        const cliRecord = parseCliRecord(
          readFileSync(path.join(dir, CLI_RECORD_FILE), "utf8"),
        );
        expect(cliRecord?.params?.model).toBe(
          "deepseek-ai/deepseek-v4.1-flash-1017",
        );
        const plan = decidePublication({
          record: record(),
          cliStarted: true,
          cliRecord,
        });
        expect(plan.kind).toBe("remote");
        if (plan.kind !== "remote") return;
        expect(plan.rendered.code).toBe("CRYSK-CRED-UNUSABLE");
        expect(plan.rendered.what).toBe(
          "The route aiand/deepseek-ai/deepseek-v4.1-flash-1017 has no usable credential record",
        );
        expect(plan.rendered.summary.join("\n")).toContain(
          "gh secret set CRYSK_OPENCODE_<PROVIDER>_API_KEY",
        );
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    test("a Claude credential refusal written by the CLI renders CRYSK-CRED-MISSING", () => {
      const dir = mkdtempSync(path.join(os.tmpdir(), "pr-hero-cred-e2e-"));
      try {
        const error = new ClaudeCredentialRefusalError("no Claude credential");
        writeFatalCliRecord(
          classifyCliError(error),
          { CRYSK_OUTCOME_DIR: dir },
          cliErrorParams(error),
        );
        const plan = decidePublication({
          record: record(),
          cliStarted: true,
          cliRecord: parseCliRecord(
            readFileSync(path.join(dir, CLI_RECORD_FILE), "utf8"),
          ),
        });
        expect(plan.kind).toBe("remote");
        if (plan.kind !== "remote") return;
        expect(plan.rendered.code).toBe("CRYSK-CRED-MISSING");
        expect(plan.rendered.summary.join("\n")).toContain(
          "gh secret set CRYSK_CLAUDE_OAUTH_TOKEN",
        );
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    // A param the record refuses costs that detail, never the record.
    test("a fatal record drops a param the record would refuse and keeps the rest", () => {
      const dir = mkdtempSync(path.join(os.tmpdir(), "pr-hero-cred-e2e-"));
      try {
        writeFatalCliRecord(
          { kind: "credential", failureClass: "missing_provider_record" },
          { CRYSK_OUTCOME_DIR: dir },
          { backend: "opencode", provider: "../evil", model: "m\nx" },
        );
        expect(
          parseCliRecord(readFileSync(path.join(dir, CLI_RECORD_FILE), "utf8")),
        ).toEqual({
          v: 1,
          outcome: "error",
          cls: { kind: "credential", failureClass: "missing_provider_record" },
          params: { backend: "opencode" },
        });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    test("a CLI error for an unusable runtime is the runtime code, owned by pr-hero in action mode", () => {
      const plan = decidePublication({
        record: record(),
        cliStarted: true,
        cliRecord: {
          v: 1,
          outcome: "error",
          cls: { kind: "capability", issue: "sdk_unavailable" },
        },
      });
      expect(plan.kind).toBe("remote");
      if (plan.kind !== "remote") return;
      expect(plan.rendered.code).toBe("CRYSK-RUNTIME-UNAVAILABLE");
      expect(plan.rendered.owner).toBe("pr-hero");
    });

    test("an unclassified CLI error says pr-hero could not tell why, naming the review as the step", () => {
      const plan = decidePublication({
        record: record(),
        cliStarted: true,
        cliRecord: { v: 1, outcome: "error", cls: { kind: "unknown" } },
      });
      expect(plan.kind).toBe("remote");
      if (plan.kind !== "remote") return;
      expect(plan.rendered.code).toBe("CRYSK-UNCLASSIFIED");
      expect(plan.rendered.annotation).toContain(
        "Crysk stopped at the review and could not tell why",
      );
      expect(plan.status?.description).toStartWith("CRYSK-UNCLASSIFIED: ");
    });

    // WHY the step is named: a posting failure is the CLI's own error, and the
    // step tells the operator which stage the review stopped at.
    test("a posting failure names the posting step in the status and the comment", () => {
      const plan = decidePublication({
        record: record(),
        cliStarted: true,
        cliRecord: {
          v: 1,
          outcome: "error",
          cls: { kind: "unknown" },
          params: { step: "posting the review" },
        },
      });
      expect(plan.kind).toBe("remote");
      if (plan.kind !== "remote") return;
      expect(plan.status?.description).toContain("posting the review");
      expect(plan.commentBody).toContain("posting the review");
    });

    test("a CLI error on a PR the trigger could not resolve is annotation only", () => {
      const plan = decidePublication({
        record: record({ pr: undefined, head_sha: undefined }),
        cliStarted: true,
        cliRecord: { v: 1, outcome: "error", cls: { kind: "unknown" } },
      });
      expect(plan.kind).toBe("local");
      if (plan.kind !== "local") return;
      expect(plan.rendered.code).toBe("CRYSK-UNCLASSIFIED");
    });

    // WHY stopped-before-reporting: no record after cli-started means the CLI
    // exited without writing one, a crash, a kill, a usage error, or a record
    // write that failed. The text claims only what is known: it stopped before
    // it reported an outcome.
    // WHY the progress record scopes the lock (F001 and F002 on #330): a reviewing
    // record says this run took the pending lock on its own head, so the status
    // the publisher reads and replaces is that head's, never the trigger's. A
    // settled status means the CLI finished, so the publisher never overrides it (F004).
    // CHANGED: this case used to be a run with no record at all. A no-record run
    // took no lock, so it now gets the comment alone (see the test.each below).
    test("a reviewing record whose head's pr-hero status is still pending replaces the lock on the record's head: CRYSK-UNCLASSIFIED as the status and the comment", () => {
      const plan = decidePublication({
        record: record({ head_sha: TRIGGER_HEAD }),
        cliStarted: true,
        cliRecord: { v: 1, outcome: "reviewing", head_sha: REVIEWED_HEAD },
        latestStatusState: "pending",
      });
      expect(plan.kind).toBe("remote");
      if (plan.kind !== "remote") return;
      expect(plan.rendered.code).toBe("CRYSK-UNCLASSIFIED");
      expect(plan.rendered.owner).toBe("unclassified");
      expect(plan.rendered.annotation).toContain(
        "Crysk stopped at the review before it reported an outcome and could not tell why",
      );
      expect(plan.headSha).toBe(REVIEWED_HEAD);
      expect(plan.status?.state).toBe("error");
      expect(plan.status?.context).toBe("crysk");
      expect(plan.status?.targetUrl).toBe(RUN_URL);
      expect(plan.status?.description.startsWith("CRYSK-UNCLASSIFIED: ")).toBe(
        true,
      );
      expect(plan.commentBody.split("\n")[0]).toBe(
        `<!-- crysk-outcome v=1 head=${REVIEWED_HEAD} run=4242 attempt=1 -->`,
      );
    });

    // CHANGED (F001 on #330): the same scoping as the pending case above. The
    // lock is this run's own, so a visible red is recoverable and the record's
    // head carries it.
    test("a reviewing record whose head's status cannot be read posts the error status on the record's head, and the comment", () => {
      const plan = decidePublication({
        record: record({ head_sha: TRIGGER_HEAD }),
        cliStarted: true,
        cliRecord: { v: 1, outcome: "reviewing", head_sha: REVIEWED_HEAD },
        latestStatusState: "unknown",
      });
      expect(plan.kind).toBe("remote");
      if (plan.kind !== "remote") return;
      expect(plan.rendered.code).toBe("CRYSK-UNCLASSIFIED");
      expect(plan.headSha).toBe(REVIEWED_HEAD);
      expect(plan.status?.state).toBe("error");
      expect(plan.commentBody.split("\n")[0]).toBe(
        `<!-- crysk-outcome v=1 head=${REVIEWED_HEAD} run=4242 attempt=1 -->`,
      );
    });

    test("a reviewing record whose head's pr-hero status settled posts its comment only: the CLI's status stands", () => {
      const plan = decidePublication({
        record: record({ head_sha: TRIGGER_HEAD }),
        cliStarted: true,
        cliRecord: { v: 1, outcome: "reviewing", head_sha: REVIEWED_HEAD },
        latestStatusState: "settled",
      });
      expect(plan.kind).toBe("remote");
      if (plan.kind !== "remote") return;
      expect(plan.rendered.code).toBe("CRYSK-UNCLASSIFIED");
      expect(plan.rendered.owner).toBe("unclassified");
      expect(plan.rendered.annotation).toContain(
        "Crysk stopped at the review before it reported an outcome and could not tell why",
      );
      expect(plan.headSha).toBeUndefined();
      expect(plan.status).toBeUndefined();
      expect(plan.commentBody.split("\n")[0]).toBe(
        `<!-- crysk-outcome v=1 head=unknown run=4242 attempt=1 -->`,
      );
    });

    // CHANGED (F001 and F002 on #330): with no progress record this run took no
    // lock, so neither the status read nor the trigger's head can decide anything.
    // Every case is the comment alone, with no status, whatever the trigger holds.
    test.each(["pending", "settled", "unknown"] as const)(
      "a no-record run posts its comment alone, whatever the status read and whatever head the trigger holds (%s)",
      (latestStatusState) => {
        const plan = decidePublication({
          record: record({ head_sha: TRIGGER_HEAD }),
          cliStarted: true,
          latestStatusState,
        });
        expect(plan.kind).toBe("remote");
        if (plan.kind !== "remote") return;
        expect(plan.rendered.code).toBe("CRYSK-UNCLASSIFIED");
        expect(plan.headSha).toBeUndefined();
        expect(plan.status).toBeUndefined();
      },
    );

    test("a CLI record is ignored when the CLI did not start: the install failure stands", () => {
      const plan = decidePublication({
        record: record(),
        cliStarted: false,
        cliRecord: REVIEWED,
      });
      expect(plan.kind).toBe("remote");
      if (plan.kind !== "remote") return;
      expect(plan.rendered.code).toBe("CRYSK-INSTALL-FAILED");
    });
  });

  test.each(["ignore", "denied"] as const)(
    "a %s decision publishes nothing, with or without the marker",
    (decision) => {
      const input = { record: record({ decision }), cliStarted: false };
      expect(decidePublication(input)).toEqual({ kind: "none" });
    },
  );

  test("a review with no CLI start and a PR is an install failure, posted on the PR", () => {
    const plan = decidePublication({ record: record(), cliStarted: false });
    expect(plan.kind).toBe("remote");
    if (plan.kind !== "remote") return;
    expect(plan.rendered.code).toBe("CRYSK-INSTALL-FAILED");
    expect(plan.rendered.annotation).toStartWith(
      "::error title=crysk CRYSK-INSTALL-FAILED::",
    );
    expect(plan.rendered.annotation).toContain("An install step failed");
    expect(plan.rendered.annotation).toContain("gh run rerun 4242 --failed");
    expect(plan.repository).toBe(REPO);
    expect(plan.pr).toBe(7);
    expect(plan.headSha).toBe(SHA);
  });

  test("the status is an error on the gate's context, linked to the run", () => {
    const plan = decidePublication({ record: record(), cliStarted: false });
    expect(plan.kind).toBe("remote");
    if (plan.kind !== "remote") return;
    expect(plan.status).toEqual({
      state: "error",
      context: "crysk",
      description: "CRYSK-INSTALL-FAILED: An install step failed",
      targetUrl: RUN_URL,
    });
  });

  test("the comment opens with the marker line, then the summary block", () => {
    const plan = decidePublication({ record: record(), cliStarted: false });
    expect(plan.kind).toBe("remote");
    if (plan.kind !== "remote") return;
    const [first, blank, heading] = plan.commentBody.split("\n");
    expect(first).toBe(MARKER);
    expect(blank).toBe("");
    expect(heading).toBe("## ⏸ Review didn't run");
    expect(plan.commentBody).toContain("<sub>CRYSK-INSTALL-FAILED · ");
  });

  test("a review whose PR could not be resolved is posted nowhere: annotation only", () => {
    // The trigger records the review decision with a class (not install).
    // Install never ran, but the cause is the unresolved PR, not the install.
    const plan = decidePublication({
      record: record({
        pr: undefined,
        head_sha: undefined,
        cls: { kind: "trigger", check: "pr-unresolved" },
      }),
      cliStarted: false,
    });
    expect(plan.kind).toBe("local");
    if (plan.kind !== "local") return;
    expect(plan.rendered.code).toBe("CRYSK-PR-UNRESOLVED");
    expect(plan.rendered.owner).toBe("config");
    expect(plan.rendered.annotation).toContain(
      "Crysk could not determine the pull request number or head",
    );
  });

  test("an install failure without a PR or a valid head is annotation only", () => {
    const plan = decidePublication({
      record: record({ pr: undefined, head_sha: undefined }),
      cliStarted: false,
    });
    expect(plan.kind).toBe("local");
    if (plan.kind !== "local") return;
    expect(plan.rendered.code).toBe("CRYSK-INSTALL-FAILED");
  });

  test("a PR number without a sha posts its comment, marked head=unknown, and no status", () => {
    // WHY: a status needs a sha, but the PR still gets its one sticky comment.
    const plan = decidePublication({
      record: record({ head_sha: undefined }),
      cliStarted: false,
    });
    expect(plan.kind).toBe("remote");
    if (plan.kind !== "remote") return;
    expect(plan.status).toBeUndefined();
    expect(plan.commentBody.split("\n")[0]).toBe(
      "<!-- crysk-outcome v=1 head=unknown run=4242 attempt=1 -->",
    );
  });

  test("no credentials on a claude route is CRYSK-CRED-MISSING with the route named", () => {
    const plan = decidePublication({
      record: record({
        decision: "no-credentials",
        params: { backend: "claude" },
      }),
      cliStarted: false,
    });
    expect(plan.kind).toBe("remote");
    if (plan.kind !== "remote") return;
    expect(plan.rendered.code).toBe("CRYSK-CRED-MISSING");
    expect(plan.rendered.owner).toBe("config");
    expect(plan.status?.description).toBe(
      "CRYSK-CRED-MISSING: No credential for the claude route reached the action",
    );
    expect(plan.rendered.annotation).toContain(
      "gh secret set CRYSK_CLAUDE_OAUTH_TOKEN",
    );
    expect(plan.rendered.annotation).toContain("crysk-secrets input");
  });

  // U5: a workflow still passing a removed input is stopped by the trigger, and its
  // record names the inputs. The publisher posts the status and comment like a
  // missing credential, under its own code.
  test("a removed-inputs record is CRYSK-INPUT-REMOVED, naming the inputs and the CRYSK_* replacement", () => {
    const plan = decidePublication({
      record: record({
        decision: "removed-inputs",
        params: { detail: "claude-token, routing" },
      }),
      cliStarted: false,
    });
    expect(plan.kind).toBe("remote");
    if (plan.kind !== "remote") return;
    expect(plan.rendered.code).toBe("CRYSK-INPUT-REMOVED");
    expect(plan.rendered.owner).toBe("config");
    expect(plan.status?.state).toBe("error");
    expect(plan.status?.description).toBe(
      "CRYSK-INPUT-REMOVED: The workflow passes inputs Crysk no longer reads: claude-token, routing",
    );
    expect(plan.rendered.annotation).toContain(
      "delete the claude-token, routing input lines from the workflow",
    );
    const summary = plan.rendered.summary.join("\n");
    expect(summary).toContain("gh secret set CRYSK_CLAUDE_OAUTH_TOKEN");
    expect(summary).toContain(
      "The routing input becomes the `models` input: set your models per role in the CRYSK_MODELS variable",
    );
    expect(plan.rendered.annotation).toContain("vars.CRYSK_MODELS");
  });

  test("a removed-inputs record survives the publisher's own reading of trigger.json", () => {
    const text = JSON.stringify(
      record({
        decision: "removed-inputs",
        params: { detail: "opencode-auth" },
      }),
    );
    expect(parseTriggerRecord(text)?.decision).toBe("removed-inputs");
  });

  test("no credentials on an opencode route names the OpenCode secret", () => {
    const plan = decidePublication({
      record: record({
        decision: "no-credentials",
        params: { backend: "opencode" },
      }),
      cliStarted: false,
    });
    expect(plan.kind).toBe("remote");
    if (plan.kind !== "remote") return;
    expect(plan.rendered.annotation).toContain(
      "gh secret set CRYSK_OPENCODE_<PROVIDER>_API_KEY",
    );
    expect(plan.rendered.annotation).not.toContain("OPENCODE_AUTH_JSON");
  });

  test("no credentials without a PR is annotation only, and the cause stays CRED-MISSING", () => {
    const plan = decidePublication({
      record: record({
        decision: "no-credentials",
        params: { backend: "claude" },
        pr: undefined,
        head_sha: undefined,
      }),
      cliStarted: false,
    });
    expect(plan.kind).toBe("local");
    if (plan.kind !== "local") return;
    expect(plan.rendered.code).toBe("CRYSK-CRED-MISSING");
  });

  test("a 5xx from the permission lookup is CRYSK-GITHUB-UNAVAILABLE, the server variant", () => {
    const plan = decidePublication({
      record: record({
        decision: "unverifiable",
        cls: { kind: "github", status: 503 },
      }),
      cliStarted: false,
    });
    expect(plan.kind).toBe("remote");
    if (plan.kind !== "remote") return;
    expect(plan.rendered.code).toBe("CRYSK-GITHUB-UNAVAILABLE");
    expect(plan.rendered.owner).toBe("provider");
    expect(plan.rendered.annotation).toContain("HTTP 503");
    expect(plan.rendered.annotation).toContain(
      "once GitHub is serving requests again",
    );
  });

  test("a rate-limited lookup is CRYSK-GITHUB-UNAVAILABLE with the rate-limit wording", () => {
    const plan = decidePublication({
      record: record({
        decision: "unverifiable",
        cls: { kind: "github", status: 403, rateLimited: true },
      }),
      cliStarted: false,
    });
    expect(plan.kind).toBe("remote");
    if (plan.kind !== "remote") return;
    expect(plan.rendered.code).toBe("CRYSK-GITHUB-UNAVAILABLE");
    expect(plan.rendered.annotation).toContain("rate limit");
  });

  test("a 403 the caller did not read as a rate limit keeps the catalog's permission reading", () => {
    const plan = decidePublication({
      record: record({
        decision: "unverifiable",
        cls: { kind: "github", status: 403 },
      }),
      cliStarted: false,
    });
    expect(plan.kind).toBe("remote");
    if (plan.kind !== "remote") return;
    expect(plan.rendered.code).toBe("CRYSK-TOKEN-PERMISSION");
  });

  test("an unverifiable lookup with no captured status is CRYSK-UNCLASSIFIED, never a guessed outage", () => {
    const plan = decidePublication({
      record: record({ decision: "unverifiable" }),
      cliStarted: false,
    });
    expect(plan.kind).toBe("remote");
    if (plan.kind !== "remote") return;
    expect(plan.rendered.code).toBe("CRYSK-UNCLASSIFIED");
    expect(plan.rendered.annotation).toContain(
      "the commenter permission check",
    );
    expect(plan.rendered.annotation).not.toContain("<step>");
  });

  test("an unverifiable lookup without a head sha still posts its comment, and no status", () => {
    // WHY: the trigger omits the head on an unverifiable lookup, and the
    // PR is known, so the comment is the one place the outcome can be seen.
    const plan = decidePublication({
      record: record({
        decision: "unverifiable",
        cls: { kind: "github", status: 500 },
        head_sha: undefined,
      }),
      cliStarted: false,
    });
    expect(plan.kind).toBe("remote");
    if (plan.kind !== "remote") return;
    expect(plan.status).toBeUndefined();
    expect(plan.commentBody.split("\n")[0]).toBe(
      "<!-- crysk-outcome v=1 head=unknown run=4242 attempt=1 -->",
    );
  });

  test("a parsed setup record names its own failure instead of the generic install failure", () => {
    const plan = decidePublication({
      record: record(),
      cliStarted: false,
      setup: {
        v: 1,
        cls: { kind: "config-parse", source: "models-input" },
        detail: "the models input is not valid JSON",
      },
    });
    expect(plan.kind).toBe("remote");
    if (plan.kind !== "remote") return;
    expect(plan.rendered.code).toBe("CRYSK-CONFIG-INVALID");
    expect(plan.rendered.owner).toBe("config");
    expect(plan.rendered.annotation).toContain(
      "the models input is not valid JSON",
    );
  });

  test("a setup record for a malformed auth input is CRYSK-CRED-UNUSABLE, owned by configuration, with no route placeholder", () => {
    const plan = decidePublication({
      record: record(),
      cliStarted: false,
      setup: {
        v: 1,
        cls: { kind: "credential", failureClass: "malformed_payload" },
        detail: "the opencode-auth input is not valid JSON",
      },
    });
    expect(plan.kind).toBe("remote");
    if (plan.kind !== "remote") return;
    expect(plan.rendered.code).toBe("CRYSK-CRED-UNUSABLE");
    expect(plan.rendered.owner).toBe("config");
    expect(plan.rendered.annotation).not.toContain("<backend>");
    expect(plan.rendered.annotation).not.toContain("<provider>");
  });

  // U1 (odd/tasks/role-model-routing.md, S8): a refused crysk-secrets input
  // records the same class with a detail naming the secret or the line. The
  // fix must point at that secret, not at the OpenCode auth store.
  test("a setup record for a refused crysk-secrets input is CRYSK-CRED-UNUSABLE and points at the CRYSK_* secret", () => {
    for (const detail of [
      "CRYSK_OPENCODE_OPENAI_OAUTH is not base64 (encode the OpenCode auth record with base64 -w0)",
      "CRYSK_CLAUDE_API_KEY is given more than once",
      "line 3 of the crysk-secrets input is not NAME=value (a value split across lines? encode _OAUTH secrets with base64 -w0)",
    ]) {
      const plan = decidePublication({
        record: record(),
        cliStarted: false,
        setup: {
          v: 1,
          cls: { kind: "credential", failureClass: "malformed_payload" },
          detail,
        },
      });
      expect(plan.kind).toBe("remote");
      if (plan.kind !== "remote") return;
      expect(plan.rendered.code).toBe("CRYSK-CRED-UNUSABLE");
      expect(plan.rendered.owner).toBe("config");
      expect(plan.rendered.annotation).toContain(detail);
      expect(plan.rendered.annotation).toContain(
        "re-set the CRYSK_* secret it names",
      );
      expect(plan.rendered.annotation).not.toContain("OPENCODE_AUTH_JSON");
      const summary = plan.rendered.summary.join("\n");
      expect(summary).toContain("gh secret set CRYSK_OPENCODE_OPENAI_API_KEY");
      expect(summary).not.toContain("auth.json");
      expect(summary).not.toContain("jq -e 'type==\"object\"'");
    }
  });

  // U3: another provider's _OAUTH is refused because only openai reads one, so
  // re-setting that secret would fail again. The fix is the provider's _API_KEY.
  test("a refused non-openai _OAUTH points at the provider's _API_KEY, never at re-setting the _OAUTH", () => {
    // The refusal's own text, so the publisher's match cannot drift from it.
    const detail =
      chooseOpenCodeSecret("deepseek", ["CRYSK_OPENCODE_DEEPSEEK_OAUTH"])
        ?.problem ?? "";
    expect(detail.startsWith("CRYSK_OPENCODE_DEEPSEEK_OAUTH ")).toBe(true);
    const plan = decidePublication({
      record: record(),
      cliStarted: false,
      setup: {
        v: 1,
        cls: { kind: "credential", failureClass: "malformed_payload" },
        detail,
      },
    });
    expect(plan.kind).toBe("remote");
    if (plan.kind !== "remote") return;
    expect(plan.rendered.code).toBe("CRYSK-CRED-UNUSABLE");
    expect(plan.rendered.owner).toBe("config");
    expect(plan.rendered.annotation).toContain(detail);
    expect(plan.rendered.annotation).toContain(
      "remove that _OAUTH secret from the crysk-secrets input and set the provider's _API_KEY secret instead",
    );
    expect(plan.rendered.annotation).not.toContain("re-set the CRYSK_* secret");
    const summary = plan.rendered.summary.join("\n");
    expect(summary).toContain("gh secret set CRYSK_OPENCODE_DEEPSEEK_API_KEY");
    expect(summary).not.toContain("gh secret set CRYSK_OPENCODE_OPENAI_OAUTH");
    expect(summary).not.toContain("OPENCODE_AUTH_JSON");
  });

  // U5 (L27 open item): the platform's stub forwards OpenCode keys through provider
  // slots. A slot with a key and no provider is refused by the grammar, and its fix is
  // the platform's slot list, not "re-set the secret" with the openai jq line, which
  // would fail again. The detail is the grammar's own text, so the two cannot drift.
  // Each unused slot that carries a value is its own refusal, and setup joins
  // them with "; ", so two such slots must still get the platform slot fix.
  test("two OpenCode slots with a key and no provider still get the platform slot fix", () => {
    const detail = parseCryskSecrets(
      "CRYSK_OPENCODE__API_KEY=SENTINEL-A\nCRYSK_OPENCODE__API_KEY=SENTINEL-B",
    ).problems.join("; ");
    expect(detail.split("; CRYSK_OPENCODE__API_KEY ").length).toBe(2);
    const plan = decidePublication({
      record: record(),
      cliStarted: false,
      setup: {
        v: 1,
        cls: { kind: "credential", failureClass: "malformed_payload" },
        detail,
      },
    });
    expect(plan.kind).toBe("remote");
    if (plan.kind !== "remote") return;
    expect(plan.rendered.annotation).toContain(
      "forwarded an OpenCode key in a slot with no provider",
    );
    const summary = plan.rendered.summary.join("\n");
    expect(summary).toContain("provider slots for this run are empty");
    expect(summary).not.toContain("jq -c .openai");
    expect(`${summary}${plan.rendered.annotation}`).not.toContain("SENTINEL");
  });

  test("an OpenCode slot with a key and no provider gets the platform slot fix, not the re-set fix", () => {
    const detail =
      parseCryskSecrets("CRYSK_OPENCODE__API_KEY=SENTINEL-SLOT-41")
        .problems[0] ?? "";
    expect(detail.startsWith("CRYSK_OPENCODE__API_KEY ")).toBe(true);
    const plan = decidePublication({
      record: record(),
      cliStarted: false,
      setup: {
        v: 1,
        cls: { kind: "credential", failureClass: "malformed_payload" },
        detail,
      },
    });
    expect(plan.kind).toBe("remote");
    if (plan.kind !== "remote") return;
    expect(plan.rendered.code).toBe("CRYSK-CRED-UNUSABLE");
    expect(plan.rendered.annotation).toContain(
      "forwarded an OpenCode key in a slot with no provider",
    );
    const summary = plan.rendered.summary.join("\n");
    expect(summary).toContain("provider slots for this run are empty");
    expect(summary).toContain("model settings on the Crysk platform");
    expect(summary).not.toContain("jq -c .openai");
    expect(summary).not.toContain("Re-set the CRYSK_* secret");
    expect(`${summary}${plan.rendered.annotation}`).not.toContain("SENTINEL");
  });

  // Setup joins one refusal per provider with "; ", so two refused _OAUTH
  // secrets must each still point at their own provider's _API_KEY.
  test("two refused non-openai _OAUTH secrets each point at their own _API_KEY", () => {
    const detail = ["deepseek", "zai"]
      .map(
        (p) =>
          chooseOpenCodeSecret(p, [`CRYSK_OPENCODE_${p.toUpperCase()}_OAUTH`])
            ?.problem ?? "",
      )
      .join("; ");
    const plan = decidePublication({
      record: record(),
      cliStarted: false,
      setup: {
        v: 1,
        cls: { kind: "credential", failureClass: "malformed_payload" },
        detail,
      },
    });
    expect(plan.kind).toBe("remote");
    if (plan.kind !== "remote") return;
    expect(plan.rendered.annotation).not.toContain("re-set the CRYSK_* secret");
    const summary = plan.rendered.summary.join("\n");
    expect(summary).toContain("gh secret set CRYSK_OPENCODE_DEEPSEEK_API_KEY");
    expect(summary).toContain("gh secret set CRYSK_OPENCODE_ZAI_API_KEY");
  });

  test("a malformed auth-store record keeps its OpenCode store fix, pointing CI at the CRYSK_OPENCODE_* secret", () => {
    const plan = decidePublication({
      record: record(),
      cliStarted: false,
      setup: {
        v: 1,
        cls: { kind: "credential", failureClass: "malformed_payload" },
        detail: "the opencode-auth input is not valid JSON",
      },
    });
    expect(plan.kind).toBe("remote");
    if (plan.kind !== "remote") return;
    expect(plan.rendered.annotation).toContain(
      "make the OpenCode auth store a JSON object (in CI, re-set the provider's CRYSK_OPENCODE_* secret)",
    );
    expect(plan.rendered.summary.join("\n")).toContain(
      "jq -e 'type==\"object\"'",
    );
  });

  test("an unverifiable 403 with no scope names the refused token, never a scope pr-hero does not know", () => {
    const plan = decidePublication({
      record: record({
        decision: "unverifiable",
        params: { step: "the commenter permission check" },
        cls: { kind: "github", status: 403 },
      }),
      cliStarted: false,
    });
    expect(plan.kind).toBe("remote");
    if (plan.kind !== "remote") return;
    expect(plan.rendered.code).toBe("CRYSK-TOKEN-PERMISSION");
    expect(plan.rendered.annotation).toContain(
      "GitHub refused the workflow token (HTTP 403) during the commenter permission check",
    );
    expect(plan.rendered.annotation).not.toContain("lacks");
  });

  test("the status context is the name the required check reads (COMMIT_STATUS_CONTEXT)", () => {
    // WHY a drift test: publish.ts runs before install and cannot import the constant from
    // src/pr/preflight.ts, so it takes brand's STATUS_CONTEXT, which preflight.ts also uses.
    const plan = decidePublication({ record: record(), cliStarted: false });
    expect(plan.kind).toBe("remote");
    if (plan.kind === "remote") {
      expect(plan.status?.context as string).toBe(COMMIT_STATUS_CONTEXT);
    }
  });

  test("the status description is one line clipped to 140 characters", () => {
    const plan = decidePublication({
      record: record({
        decision: "no-credentials",
        params: { backend: "x".repeat(300) },
      }),
      cliStarted: false,
    });
    expect(plan.kind).toBe("remote");
    if (plan.kind !== "remote") return;
    expect(plan.status?.description.length).toBeLessThanOrEqual(140);
    expect(plan.status?.description).not.toContain("\n");
    expect(plan.status?.description.startsWith("CRYSK-CRED-MISSING: ")).toBe(
      true,
    );
  });
});

// ---------------------------------------------------------------------------
// The shell, with a fake `gh` that answers by endpoint. The outcome directory
// is a real temp directory, so trigger.json and cli-started are read from disk.
// ---------------------------------------------------------------------------

type GhResult = { exitCode: number; stdout: string; stderr: string };
type Call = { args: string[]; stdin: string | undefined };

const ok = (stdout = ""): GhResult => ({ exitCode: 0, stdout, stderr: "" });
const fail = (stderr: string): GhResult => ({
  exitCode: 1,
  stdout: "",
  stderr,
});

// One JSON array per listed comment, as the real --jq filter prints them:
// [id, login, user type, first line of the body].
function listing(...rows: Array<[number, string, string, string]>): GhResult {
  return ok(rows.map((row) => JSON.stringify(row)).join("\n"));
}

// One JSON array per status of the head, as the status read's --jq filter
// prints them: [context, state, created_at].
function statusRows(...rows: unknown[][]): GhResult {
  return ok(rows.map((row) => JSON.stringify(row)).join("\n"));
}

function runPublishIn(options: {
  record?: TriggerRecord | string;
  cliStarted?: boolean;
  // The CLI's cli.json. A string is the file's text, an object is stringified.
  cliRecord?: object | string;
  setup?: object | string;
  status?: GhResult[];
  create?: GhResult;
  list?: GhResult;
  remove?: GhResult;
  // The answer to the GraphQL `viewer` lookup. Unset, the lookup fails.
  viewer?: GhResult;
  // The answer to the head's combined-status read, printed one row per status
  // as the --jq filter does. Unset, the read fails.
  latestStatus?: GhResult;
  // Answers to the head's status reads in order, before latestStatus answers the rest.
  latestStatusReads?: GhResult[];
  env?: Record<string, string>;
  // The publisher's clock. Unset, the real one: only a test that reads the time
  // back needs it pinned.
  now?: () => Date;
}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "prhero-publish-"));
  try {
    if (options.record !== undefined) {
      const text =
        typeof options.record === "string"
          ? options.record
          : JSON.stringify(options.record);
      writeFileSync(path.join(dir, "trigger.json"), text);
    }
    if (options.cliStarted === true) {
      writeFileSync(path.join(dir, "cli-started"), "");
    }
    if (options.cliRecord !== undefined) {
      writeFileSync(
        path.join(dir, "cli.json"),
        typeof options.cliRecord === "string"
          ? options.cliRecord
          : JSON.stringify(options.cliRecord),
      );
    }
    if (options.setup !== undefined) {
      writeFileSync(
        path.join(dir, "setup.json"),
        typeof options.setup === "string"
          ? options.setup
          : JSON.stringify(options.setup),
      );
    }
    const statusAnswers = [...(options.status ?? [ok()])];
    const statusReads = [...(options.latestStatusReads ?? [])];
    const calls: Call[] = [];
    let stdout = "";
    let summary = "";
    const exitCode = runPublish({
      env: {
        CRYSK_OUTCOME_DIR: dir,
        GITHUB_REPOSITORY: REPO,
        GITHUB_RUN_ID: "4242",
        GITHUB_SERVER_URL: "https://github.com",
        GH_TOKEN: "ghs_SECRET-VALUE-PUBLISH",
        ...options.env,
      },
      gh: (args, stdin) => {
        calls.push({ args: [...args], stdin });
        // The viewer lookup has no repos/ endpoint, so it is routed first.
        if (args.includes("graphql")) {
          return options.viewer ?? fail("gh: viewer not answered");
        }
        const endpoint = args.find((arg) => arg.startsWith("repos/")) ?? "";
        // The publisher reads a commit status in one case only: a progress record
        // (reviewing) on the head it names (decideCliOutcome). Every other read is
        // a regression, and the tests assert which calls route here.
        if (endpoint.includes("/commits/")) {
          return (
            statusReads.shift() ??
            options.latestStatus ??
            fail("gh: status read not answered")
          );
        }
        if (endpoint.includes("/statuses/")) {
          return statusAnswers.length > 1
            ? (statusAnswers.shift() as GhResult)
            : (statusAnswers[0] ?? ok());
        }
        if (args.includes("DELETE")) return options.remove ?? ok();
        if (args.includes("POST")) {
          return options.create ?? ok(JSON.stringify([20, "bot-a"]));
        }
        return options.list ?? ok("");
      },
      sleep: () => {},
      ...(options.now === undefined ? {} : { now: options.now }),
      stdout: (text) => {
        stdout += text;
      },
      appendSummary: (text) => {
        summary += text;
      },
    });
    return {
      exitCode,
      stdout,
      summary,
      calls,
      dir,
      cliStartedLeft: existsSync(path.join(dir, "cli-started")),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// The `-f key=value` flags of a status write, read back as an object.
function statusFlags(args: readonly string[]): Record<string, string> {
  const flags: Record<string, string> = {};
  for (let i = 0; i < args.length; i++) {
    if (args[i] !== "-f") continue;
    const raw = args[i + 1] ?? "";
    const eq = raw.indexOf("=");
    if (eq !== -1) flags[raw.slice(0, eq)] = raw.slice(eq + 1);
  }
  return flags;
}

function statusCalls(calls: Call[]): Call[] {
  return calls.filter((call) =>
    call.args.some((arg) => arg.includes("/statuses/")),
  );
}

// The endpoint of every combined-status read, in call order: each names the
// head the read was made on, so a test can see which head was read.
function statusReadEndpoints(calls: Call[]): string[] {
  return calls
    .flatMap((call) => call.args)
    .filter((arg) => /\/commits\/[^/]+\/status/.test(arg));
}

function commentPost(calls: Call[]): Call | undefined {
  return calls.find(
    (call) => call.args.includes("POST") && call.stdin !== undefined,
  );
}

function deletions(calls: Call[]): string[] {
  return calls
    .filter((call) => call.args.includes("DELETE"))
    .map((call) => call.args.find((arg) => arg.includes("/comments/")) ?? "");
}

describe("runPublish — the shell", () => {
  test("nothing is written when no trigger record exists", () => {
    const run = runPublishIn({});
    expect(run.exitCode).toBe(0);
    expect(run.calls).toEqual([]);
    expect(run.stdout).toBe("");
  });

  test("a reviewed record never reads a commit status, and posts neither status nor comment", () => {
    const run = runPublishIn({
      record: record(),
      cliStarted: true,
      cliRecord: REVIEWED,
      viewer: ok("pr-hero-bot"),
      list: listing(),
    });
    expect(run.exitCode).toBe(0);
    expect(statusReadEndpoints(run.calls)).toEqual([]);
    expect(statusCalls(run.calls)).toEqual([]);
    expect(run.calls.filter((call) => call.args.includes("POST"))).toEqual([]);
    expect(run.summary).toBe("");
  });

  test.each([
    ["a size skip", { v: 1, outcome: "skipped", skip: "size" }],
    ["a budget skip", { v: 1, outcome: "skipped", skip: "budget" }],
    ["a coverage skip", { v: 1, outcome: "skipped", skip: "coverage" }],
    [
      "a manual-required skip",
      { v: 1, outcome: "skipped", skip: "manual-required" },
    ],
    ["a yield", { v: 1, outcome: "yielded" }],
  ])(
    "%s posts nothing, deletes nothing, and prints nothing: the CLI spoke",
    (_label, cliRecord) => {
      const run = runPublishIn({
        record: record(),
        cliStarted: true,
        cliRecord,
        viewer: ok("pr-hero-bot"),
        list: listing([10, "pr-hero-bot", "Bot", OLDER_MARKER]),
      });
      expect(run.exitCode).toBe(0);
      expect(run.calls).toEqual([]);
      expect(run.stdout).toBe("");
      expect(run.summary).toBe("");
    },
  );

  test("an error record posts its comment and its status on the trigger's head, with the code the record names", () => {
    const run = runPublishIn({
      record: record(),
      cliStarted: true,
      cliRecord: {
        v: 1,
        outcome: "error",
        cls: { kind: "config-parse", source: "extra-hunters" },
      },
    });
    expect(run.exitCode).toBe(0);
    expect(run.stdout).toContain(
      "::error title=crysk CRYSK-PROMPTSET-INVALID::",
    );
    expect(run.summary).toContain("<sub>CRYSK-PROMPTSET-INVALID · ");
    const [status] = statusCalls(run.calls);
    expect(status?.args).toContain(`repos/${REPO}/statuses/${SHA}`);
    expect(status?.args).toContain("state=error");
    expect(
      status?.args.some((arg) =>
        arg.startsWith("description=CRYSK-PROMPTSET-INVALID: "),
      ),
    ).toBe(true);
    expect(commentPost(run.calls)?.args).toContain(
      `repos/${REPO}/issues/7/comments`,
    );
  });

  test("an error record's own head wins over the trigger's: the status and the marker name the reviewed head", () => {
    const run = runPublishIn({
      record: record({ head_sha: TRIGGER_HEAD }),
      cliStarted: true,
      cliRecord: {
        v: 1,
        outcome: "error",
        cls: { kind: "config-parse", source: "extra-hunters" },
        head_sha: REVIEWED_HEAD,
      },
    });
    const [status] = statusCalls(run.calls);
    expect(status?.args).toContain(`repos/${REPO}/statuses/${REVIEWED_HEAD}`);
    expect(commentPost(run.calls)?.stdin).toContain(
      `head=${REVIEWED_HEAD} run=4242 attempt=1 -->`,
    );
  });

  test("hunters-failed falls back to the trigger's head when the record names none", () => {
    const run = runPublishIn({
      record: record(),
      cliStarted: true,
      cliRecord: { v: 1, outcome: "hunters-failed" },
    });
    const [status] = statusCalls(run.calls);
    expect(status?.args).toContain(`repos/${REPO}/statuses/${SHA}`);
    expect(run.stdout).toContain("::error title=crysk CRYSK-HUNTERS-FAILED::");
    expect(commentPost(run.calls)?.stdin).toContain(
      `head=${SHA} run=4242 attempt=1 -->`,
    );
  });

  test("hunters-failed posts on the head the CLI recorded, not the trigger's", () => {
    const run = runPublishIn({
      record: record({ head_sha: TRIGGER_HEAD }),
      cliStarted: true,
      cliRecord: { v: 1, outcome: "hunters-failed", head_sha: REVIEWED_HEAD },
    });
    const [status] = statusCalls(run.calls);
    expect(status?.args).toContain(`repos/${REPO}/statuses/${REVIEWED_HEAD}`);
    expect(commentPost(run.calls)?.stdin).toContain(
      `head=${REVIEWED_HEAD} run=4242`,
    );
  });

  // WHY no status (F001 and F002 on #330): a run with no progress record took no
  // lock, so the publisher writes no status on any head. A status here would turn
  // a skipped or yielded run red, or overwrite another process's live lock.
  // CHANGED (F001 on #330): this test used to read the trigger's head and post the
  // error status. With no record it now posts the comment alone, and reads nothing.
  test("with no CLI record, the run posts its comment alone: no status read and no status write, even with a pending status on the trigger's head", () => {
    const run = runPublishIn({
      record: record(),
      cliStarted: true,
      latestStatus: statusRows(["pr-hero", "pending", "2026-10-16T10:00:00Z"]),
      list: listing(),
    });
    expect(run.exitCode).toBe(0);
    expect(run.stdout).toContain("::error title=crysk CRYSK-UNCLASSIFIED::");
    expect(run.stdout).toContain(
      "Crysk stopped at the review before it reported an outcome",
    );
    expect(run.summary).toContain("<sub>CRYSK-UNCLASSIFIED · ");
    expect(statusReadEndpoints(run.calls)).toEqual([]);
    expect(statusCalls(run.calls)).toEqual([]);
    expect(commentPost(run.calls)?.args).toContain(
      `repos/${REPO}/issues/7/comments`,
    );
  });

  // WHY the progress record is the only status read (F001 and F002 on #330): the
  // admission gate yields to a pending status for 90 minutes, so a killed CLI's
  // lock is replaced here. One read, on the head the record names, and no other.
  test("a reviewing record with a pending pr-hero status on its head reads that head once, replaces it with an error status on that head, then posts the comment", () => {
    const run = runPublishIn({
      record: record({ head_sha: TRIGGER_HEAD }),
      cliStarted: true,
      cliRecord: { v: 1, outcome: "reviewing", head_sha: REVIEWED_HEAD },
      latestStatus: statusRows(["pr-hero", "pending", "2026-10-16T10:00:00Z"]),
      list: listing(),
    });
    expect(run.exitCode).toBe(0);
    expect(statusReadEndpoints(run.calls)).toEqual([
      `repos/${REPO}/commits/${REVIEWED_HEAD}/status?per_page=100`,
    ]);
    const statuses = statusCalls(run.calls);
    expect(statuses).toHaveLength(1);
    expect(statuses[0]?.args).toContain(
      `repos/${REPO}/statuses/${REVIEWED_HEAD}`,
    );
    expect(statuses[0]?.args).toContain("state=error");
    // The legacy pr-hero row is read as the gate, but the replacement is written on crysk alone.
    expect(statuses.map((call) => statusFlags(call.args).context)).toEqual([
      "crysk",
    ]);
    const comment = commentPost(run.calls);
    expect(comment?.args).toContain(`repos/${REPO}/issues/7/comments`);
    expect(comment?.stdin).toContain(`head=${REVIEWED_HEAD} run=4242`);
    expect(run.calls.indexOf(statuses[0] as Call)).toBeLessThan(
      run.calls.indexOf(comment as Call),
    );
  });

  // One gate read over two names: a pending lock on either context is a CLI that never
  // settled. The replacement is written on crysk alone (#457): the legacy name is only read.
  test.each(["crysk", "pr-hero"])(
    "a reviewing record with a pending %s status on its head replaces it with an error status on crysk only",
    (context) => {
      const run = runPublishIn({
        record: record({ head_sha: TRIGGER_HEAD }),
        cliStarted: true,
        cliRecord: { v: 1, outcome: "reviewing", head_sha: REVIEWED_HEAD },
        latestStatus: statusRows([context, "pending", "2026-10-16T10:00:00Z"]),
        list: listing(),
      });
      expect(
        statusCalls(run.calls).map((call) =>
          call.args.find((arg) => arg.startsWith("context=")),
        ),
      ).toEqual(["context=crysk"]);
    },
  );

  // A crysk row still pending behind a later settled pr-hero row (an older action's write, or
  // a pair a run before #457 half-landed) missed that verdict. The settled row is the verdict
  // (a finished review, or a human's override), so it is copied onto crysk alone, never
  // replaced (the #418 reviews, F001 in both rounds).
  test.each([["crysk", "pr-hero"]])(
    "a pending %s row behind a later settled %s row gets that verdict copied, and nothing else is written",
    (pendingName, settledName) => {
      const run = runPublishIn({
        record: record({ head_sha: TRIGGER_HEAD }),
        cliStarted: true,
        cliRecord: { v: 1, outcome: "reviewing", head_sha: REVIEWED_HEAD },
        latestStatus: statusRows(
          [
            pendingName,
            "pending",
            "2026-10-16T10:00:00Z",
            "crysk reviewing",
            RUN_URL,
          ],
          [
            settledName,
            "failure",
            "2026-10-16T10:05:00Z",
            "crysk: 1 blocking finding(s)",
            RUN_URL,
          ],
        ),
        list: listing(),
      });
      const statuses = statusCalls(run.calls);
      expect(statuses).toHaveLength(1);
      expect(statusFlags(statuses[0]?.args ?? []).context).toBe(pendingName);
      expect(statuses[0]?.args).toContain("state=failure");
      expect(statuses[0]?.args).toContain(
        "description=crysk: 1 blocking finding(s)",
      );
    },
  );

  // Same second: the readers break a tie toward crysk, so the stale rows would still read
  // the stuck crysk name as pending after the copy. The verdict decides the gate.
  test("a stuck crysk row tied in time with a pr-hero override gets the override copied, and no error follows", () => {
    const run = runPublishIn({
      record: record({ head_sha: TRIGGER_HEAD }),
      cliStarted: true,
      cliRecord: { v: 1, outcome: "reviewing", head_sha: REVIEWED_HEAD },
      latestStatus: statusRows(
        [
          "crysk",
          "pending",
          "2026-10-16T10:00:00Z",
          "crysk reviewing",
          RUN_URL,
        ],
        [
          "pr-hero",
          "success",
          "2026-10-16T10:00:00Z",
          "pr-hero: overridden by @alice",
          RUN_URL,
        ],
      ),
      list: listing(),
    });
    const statuses = statusCalls(run.calls);
    expect(statuses).toHaveLength(1);
    expect(statusFlags(statuses[0]?.args ?? []).context).toBe("crysk");
    expect(statuses[0]?.args).toContain("state=success");
  });

  test("a verdict with no description is not copied", () => {
    const run = runPublishIn({
      record: record({ head_sha: TRIGGER_HEAD }),
      cliStarted: true,
      cliRecord: { v: 1, outcome: "reviewing", head_sha: REVIEWED_HEAD },
      latestStatus: statusRows(
        [
          "pr-hero",
          "pending",
          "2026-10-16T10:00:00Z",
          "crysk reviewing",
          RUN_URL,
        ],
        ["crysk", "success", "2026-10-16T10:05:00Z", null, RUN_URL],
      ),
      list: listing(),
    });
    expect(
      statusCalls(run.calls).filter(
        (call) =>
          statusFlags(call.args).context === "pr-hero" &&
          call.args.includes("state=success"),
      ),
    ).toEqual([]);
  });

  // #457: the legacy name is never written, not even to repair it. The crysk verdict is the
  // gate (the newest row across both names), so nothing is posted and no error replaces it.
  test("a human override on crysk beside a stuck pr-hero writes nothing: no copy onto pr-hero, no error", () => {
    const run = runPublishIn({
      record: record({ head_sha: TRIGGER_HEAD }),
      cliStarted: true,
      cliRecord: { v: 1, outcome: "reviewing", head_sha: REVIEWED_HEAD },
      latestStatus: statusRows(
        [
          "pr-hero",
          "pending",
          "2026-10-16T10:00:00Z",
          "crysk reviewing",
          RUN_URL,
        ],
        [
          "crysk",
          "success",
          "2026-10-16T10:05:00Z",
          "crysk: overridden by @alice",
          RUN_URL,
        ],
      ),
      list: listing(),
    });
    expect(statusCalls(run.calls)).toEqual([]);
  });

  test("a settled pair is a finished CLI: nothing is replaced", () => {
    const run = runPublishIn({
      record: record({ head_sha: TRIGGER_HEAD }),
      cliStarted: true,
      cliRecord: { v: 1, outcome: "reviewing", head_sha: REVIEWED_HEAD },
      latestStatus: statusRows(
        ["pr-hero", "pending", "2026-10-16T10:00:00Z"],
        ["crysk", "pending", "2026-10-16T10:00:00Z"],
        ["crysk", "success", "2026-10-16T10:05:00Z"],
        ["pr-hero", "success", "2026-10-16T10:05:00Z"],
      ),
      list: listing(),
    });
    expect(statusCalls(run.calls)).toEqual([]);
  });

  test.each([
    ["success", "success"],
    ["error", "error"],
    ["failure", "failure"],
  ])(
    "a reviewing record whose record head's pr-hero status is %s reads that head once and posts the comment alone",
    (_label, state) => {
      const run = runPublishIn({
        record: record({ head_sha: TRIGGER_HEAD }),
        cliStarted: true,
        cliRecord: { v: 1, outcome: "reviewing", head_sha: REVIEWED_HEAD },
        latestStatus: statusRows(["pr-hero", state, "2026-10-16T10:00:00Z"]),
        list: listing(),
      });
      expect(run.exitCode).toBe(0);
      expect(statusReadEndpoints(run.calls)).toEqual([
        `repos/${REPO}/commits/${REVIEWED_HEAD}/status?per_page=100`,
      ]);
      expect(statusCalls(run.calls)).toEqual([]);
      expect(commentPost(run.calls)?.args).toContain(
        `repos/${REPO}/issues/7/comments`,
      );
    },
  );

  test("a reviewing record whose status read fails posts the error status on the record's head, and the comment", () => {
    const run = runPublishIn({
      record: record({ head_sha: TRIGGER_HEAD }),
      cliStarted: true,
      cliRecord: { v: 1, outcome: "reviewing", head_sha: REVIEWED_HEAD },
      latestStatus: fail("gh: HTTP 502"),
      list: listing(),
    });
    expect(run.exitCode).toBe(0);
    // One retry after 2 s: a read that fails twice is the same fallback as before the retry.
    expect(statusReadEndpoints(run.calls)).toEqual([
      `repos/${REPO}/commits/${REVIEWED_HEAD}/status?per_page=100`,
      `repos/${REPO}/commits/${REVIEWED_HEAD}/status?per_page=100`,
    ]);
    const statuses = statusCalls(run.calls);
    expect(statuses).toHaveLength(1);
    expect(statuses[0]?.args).toContain(
      `repos/${REPO}/statuses/${REVIEWED_HEAD}`,
    );
    expect(statuses[0]?.args).toContain("state=error");
    expect(commentPost(run.calls)).toBeDefined();
  });

  // CHANGED (F002 on #330): the record's head is the only one the lock is on, so
  // a trigger that recorded no head does not stop the lock from being replaced.
  test("a reviewing record whose trigger recorded no head still reads and replaces the lock on the record's head", () => {
    const run = runPublishIn({
      record: record({ head_sha: undefined }),
      cliStarted: true,
      cliRecord: { v: 1, outcome: "reviewing", head_sha: REVIEWED_HEAD },
      latestStatus: statusRows(["pr-hero", "pending", "2026-10-16T10:00:00Z"]),
      list: listing(),
    });
    expect(run.exitCode).toBe(0);
    expect(statusReadEndpoints(run.calls)).toEqual([
      `repos/${REPO}/commits/${REVIEWED_HEAD}/status?per_page=100`,
    ]);
    expect(statusCalls(run.calls)[0]?.args).toContain(
      `repos/${REPO}/statuses/${REVIEWED_HEAD}`,
    );
    expect(commentPost(run.calls)).toBeDefined();
  });

  test.each([
    ["an error", { v: 1, outcome: "error", cls: { kind: "unknown" } }],
    ["hunters-failed", { v: 1, outcome: "hunters-failed", head_sha: SHA }],
    ["skipped", { v: 1, outcome: "skipped", skip: "size" }],
    ["yielded", { v: 1, outcome: "yielded" }],
  ])(
    "a CLI record that is %s reads no commit status, whatever the head holds",
    (_label, cliRecord) => {
      const run = runPublishIn({
        record: record(),
        cliStarted: true,
        cliRecord,
        latestStatus: statusRows([
          "pr-hero",
          "pending",
          "2026-10-16T10:00:00Z",
        ]),
        list: listing(),
      });
      expect(statusReadEndpoints(run.calls)).toEqual([]);
    },
  );

  test("a run that never started the CLI reads no commit status", () => {
    const run = runPublishIn({
      record: record(),
      latestStatus: statusRows(["pr-hero", "pending", "2026-10-16T10:00:00Z"]),
    });
    expect(statusReadEndpoints(run.calls)).toEqual([]);
  });

  test.each([
    ["malformed JSON", "{ not json"],
    ["an unknown outcome", JSON.stringify({ v: 1, outcome: "crashed" })],
    ["another schema version", JSON.stringify({ v: 2, outcome: "reviewed" })],
    [
      "an error class the CLI never writes",
      JSON.stringify({
        v: 1,
        outcome: "error",
        cls: { kind: "trigger", check: "pr-unresolved" },
      }),
    ],
  ])(
    "a cli.json that is %s reads as no record: CRYSK-UNCLASSIFIED, never a silent skip",
    (_label, cliRecord) => {
      const run = runPublishIn({
        record: record(),
        cliStarted: true,
        cliRecord,
      });
      expect(run.exitCode).toBe(0);
      expect(run.stdout).toContain("::error title=crysk CRYSK-UNCLASSIFIED::");
      // CHANGED (F001 and F002 on #330): an unreadable cli.json is the same as a
      // missing one, and a missing one has no progress record, so the publisher
      // cannot tell whose lock a head holds. It posts the comment alone: no status
      // read and no status write, on any head. It used to read the trigger's head
      // and post the error status there.
      expect(statusReadEndpoints(run.calls)).toEqual([]);
      expect(statusCalls(run.calls)).toEqual([]);
      expect(commentPost(run.calls)).toBeDefined();
    },
  );

  test("an install failure writes the annotation and the summary, then posts", () => {
    const run = runPublishIn({ record: record() });
    expect(run.exitCode).toBe(0);
    expect(run.stdout).toContain("::error title=crysk CRYSK-INSTALL-FAILED::");
    expect(run.summary).toContain("<sub>CRYSK-INSTALL-FAILED · ");
  });

  test("a GitHub failure while posting names GitHub and the status, not an unclassified error", () => {
    const run = runPublishIn({
      record: record(),
      cliStarted: true,
      cliRecord: {
        v: 1,
        outcome: "error",
        cls: { kind: "github", status: 503 },
        params: { step: "posting the review" },
      },
    });
    expect(run.exitCode).toBe(0);
    expect(run.stdout).toContain(
      "::error title=crysk CRYSK-GITHUB-UNAVAILABLE::",
    );
    expect(run.stdout).toContain("HTTP 503");
  });

  test("the commit status is posted before the comment", () => {
    const run = runPublishIn({ record: record() });
    const firstStatus = run.calls.findIndex((call) =>
      call.args.some((arg) => arg.includes("/statuses/")),
    );
    const comment = run.calls.indexOf(commentPost(run.calls) as Call);
    expect(firstStatus).toBeGreaterThanOrEqual(0);
    expect(comment).toBeGreaterThan(firstStatus);
  });

  test("the status call carries the context, the state, the description and the run link", () => {
    const run = runPublishIn({ record: record() });
    const [status] = statusCalls(run.calls);
    expect(status?.args).toContain(`repos/${REPO}/statuses/${SHA}`);
    expect(status?.args).toContain("state=error");
    expect(status?.args).toContain("context=crysk");
    expect(status?.args).toContain(
      "description=CRYSK-INSTALL-FAILED: An install step failed",
    );
    expect(status?.args).toContain(`target_url=${RUN_URL}`);
  });

  // #457: the status is written on crysk alone. The legacy `pr-hero` context is still
  // read (an older action's rows count), but nothing here posts it any more.
  test("the status is written once, on crysk, and never on the legacy pr-hero", () => {
    const run = runPublishIn({ record: record() });
    const statuses = statusCalls(run.calls);
    expect(statuses).toHaveLength(1);
    expect(statusFlags(statuses[0]?.args ?? []).context).toBe("crysk");
    expect(statuses[0]?.args).toContain("state=error");
    expect(run.exitCode).toBe(0);
  });

  test("a crysk write that fails both attempts is reported, and no pr-hero write follows", () => {
    const run = runPublishIn({
      record: record(),
      status: [
        fail("gh: Server Error (HTTP 503)"),
        fail("gh: Server Error (HTTP 503)"),
        ok(),
      ],
    });
    const contexts = statusCalls(run.calls).map((call) =>
      call.args.find((arg) => arg.startsWith("context=")),
    );
    expect(contexts).toEqual(["context=crysk", "context=crysk"]);
    expect(run.stdout).toContain("CRYSK-STATUS-WRITE-FAILED");
    expect(run.exitCode).toBe(1);
  });

  test("the comment is a new issue comment whose first line is the marker", () => {
    const run = runPublishIn({ record: record() });
    const post = commentPost(run.calls);
    expect(post?.args).toContain(`repos/${REPO}/issues/7/comments`);
    expect(post?.args).toContain("body=@-");
    expect(post?.stdin?.split("\n")[0]).toBe(MARKER);
  });

  test("older outcome comments of the same author are deleted; others are kept", () => {
    const run = runPublishIn({
      record: record(),
      list: listing(
        [10, "bot-a", "User", OLDER_MARKER],
        [11, "someone-else", "User", OLDER_MARKER],
        [12, "bot-a", "User", "Quoting it here: <!-- pr-hero-outcome"],
        [13, "bot-a", "User", OLDER_MARKER],
        [25, "bot-a", "User", NEWER_MARKER],
      ),
    });
    // The new comment is id 20 by bot-a. 25 is newer in both id and run (a
    // concurrent run), so it stays; 11 belongs to another author; 12 is not an
    // outcome.
    expect(deletions(run.calls)).toEqual([
      `repos/${REPO}/issues/comments/10`,
      `repos/${REPO}/issues/comments/13`,
    ]);
  });

  test("the post-path cleanup keeps a newer run's comment even when that comment was posted first", () => {
    // WHY: run ids order the runs, not comment ids. A run that started later can
    // post before this one, so its comment has a LOWER id than the new comment
    // (20) and only the run bound keeps it.
    const run = runPublishIn({
      record: record(),
      list: listing(
        [10, "bot-a", "User", OLDER_MARKER],
        [15, "bot-a", "User", NEWER_MARKER],
      ),
    });
    expect(deletions(run.calls)).toEqual([`repos/${REPO}/issues/comments/10`]);
  });

  // WHY these values: parseTriggerRecord accepts any run of digits, so both
  // reach the guard in isOlderRunComment. "0" is not positive. The unsafe
  // integer is what makes the guard observable: converted with Number(), it
  // is 1e20 and every older run would compare as older. The guard must hold.
  test.each([
    ["zero", "0"],
    ["an integer past Number.MAX_SAFE_INTEGER", "99999999999999999999"],
  ])(
    "when this run's own id is not a safe positive integer (%s), no older comment can be ordered, so none is deleted",
    (_label, runId) => {
      // WHY: with no run order, an older comment cannot be proven older, so the
      // safe default is to delete nothing. GITHUB_RUN_ID is blanked so the
      // record's id is the only one the step has.
      const run = runPublishIn({
        record: record({ run_id: runId }),
        list: listing([10, "bot-a", "User", OLDER_MARKER]),
        env: { GITHUB_RUN_ID: "" },
      });
      expect(deletions(run.calls)).toEqual([]);
    },
  );

  test("an outcome comment whose marker names no positive run id is kept on the post path", () => {
    // WHY: with no run id there is no order, so the comment is not this step's
    // to remove. Covers a missing run=, run=0 and a non-numeric run=.
    const run = runPublishIn({
      record: record(),
      list: listing(
        [10, "bot-a", "User", `<!-- pr-hero-outcome v=1 head=${SHA} -->`],
        [11, "bot-a", "User", `<!-- pr-hero-outcome v=1 head=${SHA} run=0 -->`],
        [
          12,
          "bot-a",
          "User",
          `<!-- pr-hero-outcome v=1 head=${SHA} run=abc -->`,
        ],
      ),
    });
    expect(deletions(run.calls)).toEqual([]);
  });

  test("an unknown author deletes nothing", () => {
    const run = runPublishIn({
      record: record(),
      create: ok(JSON.stringify([20, ""])),
      list: listing([10, "", "User", MARKER]),
    });
    expect(deletions(run.calls)).toEqual([]);
    expect(run.exitCode).toBe(0);
  });

  test("a repeated failure on attempt 2 replaces attempt 1's comment instead of stacking", () => {
    // WHY: gh run rerun reuses the run id, so only the attempt tells the two
    // failures apart. Without it, the first comment stays beside the second.
    const run = runPublishIn({
      record: record({ run_attempt: 2 }),
      env: { GITHUB_RUN_ATTEMPT: "2" },
      list: listing([10, "bot-a", "User", FIRST_ATTEMPT_MARKER]),
    });
    expect(deletions(run.calls)).toEqual([`repos/${REPO}/issues/comments/10`]);
    expect(commentPost(run.calls)?.stdin?.split("\n")[0]).toBe(
      `<!-- crysk-outcome v=1 head=${SHA} run=4242 attempt=2 -->`,
    );
  });

  test("a marker written before attempts were recorded counts as attempt 1", () => {
    const run = runPublishIn({
      record: record({ run_attempt: 2 }),
      env: { GITHUB_RUN_ATTEMPT: "2" },
      list: listing([
        10,
        "bot-a",
        "User",
        `<!-- pr-hero-outcome v=1 head=${SHA} run=4242 -->`,
      ]),
    });
    expect(deletions(run.calls)).toEqual([`repos/${REPO}/issues/comments/10`]);
  });

  test("a later attempt of the same run is never deleted by an earlier attempt", () => {
    const run = runPublishIn({
      record: record({ run_attempt: 1 }),
      list: listing([
        10,
        "bot-a",
        "User",
        `<!-- pr-hero-outcome v=1 head=${SHA} run=4242 attempt=2 -->`,
      ]),
    });
    expect(deletions(run.calls)).toEqual([]);
  });

  // WHY: gh run rerun keeps the run id and bumps the attempt. On a runner that
  // reuses runner.temp, attempt 2 can find attempt 1's record still on disk
  // (its own record write failed), and must not publish attempt 1's outcome.
  test("a record from an earlier attempt of this run is refused before anything is read or posted", () => {
    const run = runPublishIn({
      record: record({ run_attempt: 1 }),
      env: { GITHUB_RUN_ATTEMPT: "2" },
    });
    expect(run.exitCode).toBe(1);
    expect(run.stdout).toContain("belongs to another run");
    expect(run.calls).toEqual([]);
  });

  test("a record of the attempt that is running publishes, and an absent or invalid attempt counts as attempt 1", () => {
    const matching = runPublishIn({
      record: record({ run_attempt: 2 }),
      env: { GITHUB_RUN_ATTEMPT: "2" },
    });
    expect(matching.exitCode).toBe(0);
    expect(statusCalls(matching.calls)).not.toEqual([]);
    const invalid = runPublishIn({
      record: record({ run_attempt: 1 }),
      env: { GITHUB_RUN_ATTEMPT: "abc" },
    });
    expect(invalid.exitCode).toBe(0);
    expect(statusCalls(invalid.calls)).not.toEqual([]);
  });

  test("a failed cleanup never fails the run: the fresh comment already landed", () => {
    const run = runPublishIn({
      record: record(),
      list: fail("gh: Server Error (HTTP 502)"),
    });
    expect(run.exitCode).toBe(0);
    expect(run.stdout).toContain("::warning title=crysk::");
  });

  test("no PR writes when the PR is missing: annotation and summary only", () => {
    const run = runPublishIn({
      record: record({
        decision: "no-credentials",
        params: { backend: "claude" },
        pr: undefined,
        head_sha: undefined,
      }),
    });
    expect(run.exitCode).toBe(0);
    expect(run.calls).toEqual([]);
    expect(run.stdout).toContain("CRYSK-CRED-MISSING");
    expect(run.summary).toContain("<sub>CRYSK-CRED-MISSING · ");
  });

  test("a failed status is retried once, and the retry's success is the result", () => {
    const run = runPublishIn({
      record: record(),
      status: [fail("gh: Server Error (HTTP 500)"), ok()],
    });
    expect(statusCalls(run.calls)).toHaveLength(2);
    expect(run.exitCode).toBe(0);
    expect(commentPost(run.calls)).toBeDefined();
  });

  test("a status that fails twice is CRYSK-STATUS-WRITE-FAILED, the comment still posts, exit 1", () => {
    const run = runPublishIn({
      record: record(),
      status: [fail("gh: Resource not accessible (HTTP 403)")],
    });
    expect(statusCalls(run.calls)).toHaveLength(2);
    expect(run.stdout).toContain("CRYSK-STATUS-WRITE-FAILED");
    expect(run.stdout).toContain("statuses: write");
    expect(commentPost(run.calls)).toBeDefined();
    expect(run.exitCode).toBe(1);
  });

  test("a 5xx on the status is the server variant of CRYSK-STATUS-WRITE-FAILED", () => {
    const run = runPublishIn({
      record: record(),
      status: [fail("gh: Server Error (HTTP 503)")],
    });
    expect(run.stdout).toContain("CRYSK-STATUS-WRITE-FAILED");
    expect(run.stdout).toContain("once GitHub accepts commit statuses again");
    expect(run.exitCode).toBe(1);
  });

  test("a failed comment is an error naming the comment, and exit 1", () => {
    const run = runPublishIn({
      record: record(),
      create: fail("gh: Forbidden (HTTP 403)"),
    });
    expect(run.exitCode).toBe(1);
    expect(run.stdout).toContain("::error title=crysk::");
    expect(run.stdout).toContain("outcome comment");
    expect(deletions(run.calls)).toEqual([]);
  });

  test("the comment body and the token never reach stdout or the summary", () => {
    const run = runPublishIn({
      record: record({
        decision: "no-credentials",
        params: { backend: "claude" },
      }),
    });
    expect(run.stdout).not.toContain("ghs_SECRET-VALUE-PUBLISH");
    expect(run.summary).not.toContain("ghs_SECRET-VALUE-PUBLISH");
    expect(run.stdout).not.toContain(MARKER);
  });

  test("a record that is present but does not parse is an error, never a silent skip", () => {
    const run = runPublishIn({ record: "{ not json" });
    expect(run.exitCode).toBe(1);
    expect(run.calls).toEqual([]);
    expect(run.stdout).toContain("::error title=crysk CRYSK-UNCLASSIFIED::");
    expect(run.summary).toContain("<sub>CRYSK-UNCLASSIFIED · ");
  });

  test("an unreadable record after the CLI started is still the CLI's to report", () => {
    const run = runPublishIn({ record: "{ not json", cliStarted: true });
    expect(run.exitCode).toBe(0);
    expect(run.stdout).toBe("");
  });

  test("a no-credentials record with a PR but no head still gets its comment, and no status", () => {
    const run = runPublishIn({
      record: record({
        decision: "no-credentials",
        params: { backend: "claude" },
        head_sha: undefined,
      }),
    });
    expect(run.exitCode).toBe(0);
    expect(statusCalls(run.calls)).toEqual([]);
    expect(commentPost(run.calls)?.args).toContain(
      `repos/${REPO}/issues/7/comments`,
    );
  });

  test("a setup record is posted on the PR under its own code, status and comment alike", () => {
    const run = runPublishIn({
      record: record(),
      setup: {
        v: 1,
        cls: { kind: "config-parse", source: "models-input" },
        detail: "the models input is not valid JSON",
      },
    });
    expect(run.stdout).toContain("::error title=crysk CRYSK-CONFIG-INVALID::");
    expect(run.stdout).not.toContain("CRYSK-INSTALL-FAILED");
    const [status] = statusCalls(run.calls);
    expect(status?.args).toContain(
      "description=CRYSK-CONFIG-INVALID: The models input is invalid: the models input is not valid JSON",
    );
    expect(commentPost(run.calls)).toBeDefined();
  });

  test("an unreadable setup record falls back to the install failure, with a warning", () => {
    const run = runPublishIn({ record: record(), setup: "{ not json" });
    expect(run.stdout).toContain("::warning title=crysk::");
    expect(run.stdout).toContain("::error title=crysk CRYSK-INSTALL-FAILED::");
  });

  test("a setup record outside the two classes the setup step writes is refused the same way", () => {
    const run = runPublishIn({
      record: record(),
      setup: {
        v: 1,
        cls: { kind: "trigger", check: "no-credential" },
        detail: "x",
      },
    });
    expect(run.stdout).toContain("::warning title=crysk::");
    expect(run.stdout).toContain("CRYSK-INSTALL-FAILED");
    expect(run.stdout).not.toContain("CRYSK-CRED-MISSING");
  });

  test("a record for another run is refused: nothing is posted", () => {
    const run = runPublishIn({
      record: record({ run_id: "9999" }),
      env: { GITHUB_RUN_ID: "4242" },
    });
    expect(run.exitCode).toBe(1);
    expect(run.calls).toEqual([]);
    expect(run.stdout).toContain("belongs to another run");
  });
});

describe("runPublish — cleanup once the CLI started", () => {
  const BOT_AUTHOR = "github-actions[bot]";
  const removedIds = (run: { calls: Call[] }) =>
    deletions(run.calls).map((url) => url.split("/").pop());

  // F002: the trigger recorded no head (a failed `gh pr view`). The reviewed
  // record needs none, so the cleanup still runs and reads no status.
  test("a trigger that recorded no head still cleans up, and reads no commit status", () => {
    const run = runPublishIn({
      record: record({ head_sha: undefined }),
      cliStarted: true,
      cliRecord: REVIEWED,
      viewer: ok("pr-hero-bot"),
      list: listing([10, "pr-hero-bot", "Bot", OLDER_MARKER]),
    });
    expect(run.exitCode).toBe(0);
    expect(statusReadEndpoints(run.calls)).toEqual([]);
    expect(removedIds(run)).toEqual(["10"]);
  });

  // F004: the PR head moved between the trigger and the CLI. The record is the
  // proof, so the cleanup runs, and it reads no status on either head.
  test("when the PR head moved after the trigger, a reviewed record still cleans up, and reads no status", () => {
    const run = runPublishIn({
      record: record({ head_sha: TRIGGER_HEAD }),
      cliStarted: true,
      cliRecord: { ...REVIEWED, head_sha: REVIEWED_HEAD },
      viewer: ok("pr-hero-bot"),
      list: listing([10, "pr-hero-bot", "Bot", OLDER_MARKER]),
    });
    expect(run.exitCode).toBe(0);
    expect(statusReadEndpoints(run.calls)).toEqual([]);
    expect(removedIds(run)).toEqual(["10"]);
  });

  test("with a viewer login, deletes only that login's older marker comments", () => {
    const run = runPublishIn({
      record: record(),
      cliStarted: true,
      cliRecord: REVIEWED,
      viewer: ok("pr-hero-bot\n"),
      list: listing(
        [10, "pr-hero-bot", "Bot", OLDER_MARKER],
        [11, "alice", "User", OLDER_MARKER],
        [12, "pr-hero-bot", "Bot", "Thanks for the review"],
        [13, "pr-hero-bot", "Bot", OLDER_MARKER],
        // A Bot-typed marker by another login: the viewer chain keeps it.
        [14, BOT_AUTHOR, "Bot", OLDER_MARKER],
      ),
    });
    expect(deletions(run.calls)).toEqual([
      `repos/${REPO}/issues/comments/10`,
      `repos/${REPO}/issues/comments/13`,
    ]);
    expect(run.exitCode).toBe(0);
    expect(run.stdout).toBe("");
    expect(run.summary).toBe("");
    expect(statusCalls(run.calls)).toEqual([]);
    expect(run.calls.filter((call) => call.args.includes("POST"))).toEqual([]);
  });

  test("a successful re-run (same run id, attempt 2) deletes attempt 1's comment", () => {
    // WHY: the re-run's review completed, so the first attempt's failure comment
    // contradicts it. Same run id, so only the attempt orders the two.
    const run = runPublishIn({
      record: record({ run_attempt: 2 }),
      env: { GITHUB_RUN_ATTEMPT: "2" },
      cliStarted: true,
      cliRecord: REVIEWED,
      viewer: ok("pr-hero-bot"),
      list: listing([10, "pr-hero-bot", "Bot", FIRST_ATTEMPT_MARKER]),
    });
    expect(removedIds(run)).toEqual(["10"]);
    expect(run.exitCode).toBe(0);
  });

  test("the cleanup never deletes this run's own marker or a newer run's", () => {
    const run = runPublishIn({
      record: record(),
      cliStarted: true,
      cliRecord: REVIEWED,
      viewer: ok("pr-hero-bot"),
      list: listing(
        [10, "pr-hero-bot", "Bot", OLDER_MARKER],
        [11, "pr-hero-bot", "Bot", MARKER],
        [12, "pr-hero-bot", "Bot", NEWER_MARKER],
      ),
    });
    expect(removedIds(run)).toEqual(["10"]);
  });

  test("the cleanup keeps an outcome comment whose marker names no positive run id", () => {
    const run = runPublishIn({
      record: record(),
      cliStarted: true,
      cliRecord: REVIEWED,
      viewer: ok("pr-hero-bot"),
      list: listing(
        [10, "pr-hero-bot", "Bot", `<!-- pr-hero-outcome v=1 head=${SHA} -->`],
        [
          11,
          "pr-hero-bot",
          "Bot",
          `<!-- pr-hero-outcome v=1 head=${SHA} run=0 -->`,
        ],
      ),
    });
    expect(deletions(run.calls)).toEqual([]);
  });

  test("a viewer login matches the REST bot login, which carries a [bot] suffix", () => {
    // WHY: GraphQL names the workflow token's login `github-actions`, while REST
    // lists the same account as `github-actions[bot]`. Without this match a
    // successful viewer lookup would delete nothing at all.
    const run = runPublishIn({
      record: record(),
      cliStarted: true,
      cliRecord: REVIEWED,
      viewer: ok("github-actions\n"),
      list: listing(
        [10, BOT_AUTHOR, "Bot", OLDER_MARKER],
        [11, "alice", "User", OLDER_MARKER],
      ),
    });
    expect(removedIds(run)).toEqual(["10"]);
  });

  test.each([
    ["fails", fail("gh: Bad credentials (HTTP 401)")],
    ["answers empty", ok("")],
  ])(
    "when the viewer lookup %s, deletes only Bot-typed marker comments",
    (_label, viewer) => {
      const run = runPublishIn({
        record: record(),
        cliStarted: true,
        cliRecord: REVIEWED,
        viewer,
        list: listing(
          [10, "pr-hero-bot", "Bot", OLDER_MARKER],
          [11, "alice", "User", OLDER_MARKER],
          [12, BOT_AUTHOR, "Bot", OLDER_MARKER],
          [13, "bob", "User", "Thanks for the review"],
        ),
      });
      expect(removedIds(run)).toEqual(["10", "12"]);
      expect(run.exitCode).toBe(0);
      expect(statusCalls(run.calls)).toEqual([]);
      expect(run.calls.filter((call) => call.args.includes("POST"))).toEqual(
        [],
      );
    },
  );

  test("when the comments cannot be listed, one notice names the cleanup, nothing is deleted, exit 0", () => {
    const run = runPublishIn({
      record: record(),
      cliStarted: true,
      cliRecord: REVIEWED,
      viewer: ok("pr-hero-bot"),
      list: fail("gh: Server Error (HTTP 502)"),
    });
    expect(run.exitCode).toBe(0);
    expect(deletions(run.calls)).toEqual([]);
    expect(run.stdout.match(/::notice title=crysk::/g)).toHaveLength(1);
    expect(run.stdout).toContain(
      "could not clean up its older outcome comments",
    );
    expect(run.stdout).not.toContain("::error");
    expect(run.stdout).not.toContain("::warning");
    expect(statusCalls(run.calls)).toEqual([]);
    expect(run.calls.filter((call) => call.args.includes("POST"))).toEqual([]);
  });

  test("a failed single delete is a warning, and the other deletions still run", () => {
    const run = runPublishIn({
      record: record(),
      cliStarted: true,
      cliRecord: REVIEWED,
      viewer: ok("pr-hero-bot"),
      list: listing(
        [10, "pr-hero-bot", "Bot", OLDER_MARKER],
        [11, "pr-hero-bot", "Bot", OLDER_MARKER],
      ),
      remove: fail("gh: Server Error (HTTP 500)"),
    });
    expect(deletions(run.calls)).toHaveLength(2);
    expect(run.stdout).toContain("::warning title=crysk::");
    expect(run.stdout).not.toContain("::error");
    expect(run.exitCode).toBe(0);
  });

  test("a reviewed record on a PR the trigger could not resolve makes no gh call at all", () => {
    const run = runPublishIn({
      record: record({ pr: undefined, head_sha: undefined }),
      cliStarted: true,
      cliRecord: REVIEWED,
    });
    expect(run.exitCode).toBe(0);
    expect(run.calls).toEqual([]);
    expect(run.stdout).toBe("");
  });

  test("a pre-CLI outcome posts, cleans up by the new comment's author, and never asks for the viewer", () => {
    // WHY: the viewer lookup belongs to the CLI-started cleanup only. A
    // pre-CLI outcome keeps its author-based cleanup exactly as before.
    const run = runPublishIn({
      record: record(),
      list: listing(
        [10, "bot-a", "User", OLDER_MARKER],
        [11, "someone-else", "User", OLDER_MARKER],
      ),
    });
    expect(run.exitCode).toBe(0);
    expect(statusCalls(run.calls)).toHaveLength(1);
    expect(commentPost(run.calls)).toBeDefined();
    expect(run.calls.some((call) => call.args.includes("graphql"))).toBe(false);
    expect(removedIds(run)).toEqual(["10"]);
  });

  // WHY this post: the CLI's review completed, but its final status write did not land,
  // and the CLI recorded that status. The publisher posts it once, on the head the record
  // names, before the cleanup of older comments.
  test("a reviewed record with an unsettled status posts that state and description on crysk alone for the record's head, then cleans up", () => {
    const run = runPublishIn({
      record: record({ head_sha: TRIGGER_HEAD }),
      cliStarted: true,
      cliRecord: {
        ...REVIEWED,
        head_sha: REVIEWED_HEAD,
        unsettled_status: { state: "success", description: "review complete" },
      },
      status: [ok()],
      viewer: ok("pr-hero-bot"),
      list: listing([10, "pr-hero-bot", "Bot", OLDER_MARKER]),
    });
    expect(run.exitCode).toBe(0);
    const posted = statusCalls(run.calls);
    expect(posted).toHaveLength(1);
    const status = posted[0] as Call;
    expect(status.args).toContain(`repos/${REPO}/statuses/${REVIEWED_HEAD}`);
    expect(statusFlags(status.args)).toEqual({
      state: "success",
      context: "crysk",
      description: "review complete",
      target_url: RUN_URL,
    });
    const firstDeletion = run.calls.findIndex((call) =>
      call.args.includes("DELETE"),
    );
    expect(run.calls.indexOf(status)).toBeLessThan(firstDeletion);
    expect(removedIds(run)).toEqual(["10"]);
  });

  // WHY one attempt: the teardown already retried the write twice, so the publisher's
  // one more chance is one call. A failure is named as the status write failure, on one
  // annotation line, and the cleanup still runs.
  test("a failed unsettled status is one attempt on crysk, names CRYSK-STATUS-WRITE-FAILED on one line, still cleans up, and exits 1", () => {
    const run = runPublishIn({
      record: record(),
      cliStarted: true,
      cliRecord: {
        ...REVIEWED,
        head_sha: REVIEWED_HEAD,
        unsettled_status: {
          state: "failure",
          description: "crysk: 2 blocking finding(s) — fix and push",
        },
      },
      status: [fail("gh: Server Error (HTTP 500)")],
      viewer: ok("pr-hero-bot"),
      list: listing([10, "pr-hero-bot", "Bot", OLDER_MARKER]),
    });
    expect(statusCalls(run.calls)).toHaveLength(1);
    const annotations = run.stdout
      .split("\n")
      .filter((line) => line.startsWith("::error"));
    expect(annotations).toHaveLength(1);
    expect(annotations[0]).toContain("CRYSK-STATUS-WRITE-FAILED");
    expect(removedIds(run)).toEqual(["10"]);
    expect(run.exitCode).toBe(1);
  });
});

// Fix 4: the CLI's final status write failed, so its own status reads may have failed too, and
// an override posted during the run may not have been seen by the CLI. Before the repost, the
// publisher reads the head once and skips the repost when the override rule (src/ci/override.ts)
// says an override stands, against the cutoff the CLI recorded. A failed read reposts, as
// before, and so does a record with no cutoff.
describe("runPublish — the repost of an unsettled status, against an override (Fix 4)", () => {
  const RUN_START = Date.parse("2026-10-17T12:00:00Z");
  const OVERRIDE =
    "pr-hero: overridden by @maintainer — no review on this head";
  const UNSETTLED = { state: "success", description: "review complete" };
  const at = (ms: number) => new Date(ms).toISOString();
  // One row per status of the head, as the status read's --jq filter prints them with the
  // description: [context, state, created_at, description].
  const describedStatusRows = (
    ...rows: Array<[string, string, string, string]>
  ): GhResult => ok(rows.map((row) => JSON.stringify(row)).join("\n"));
  // The record as the CLI wrote it. The default cutoff is the run's start, which is the record
  // the CLI writes when its own pending did not land (no clock-skew allowance).
  const withCutoff = (cutoffMs: number = RUN_START, extra: object = {}) => ({
    ...REVIEWED,
    head_sha: REVIEWED_HEAD,
    unsettled_status: UNSETTLED,
    override_cutoff_ms: cutoffMs,
    ...extra,
  });
  const runWith = (cliRecord: object, latestStatus: GhResult | undefined) =>
    runPublishIn({
      record: record({ head_sha: TRIGGER_HEAD }),
      cliStarted: true,
      cliRecord,
      status: [ok()],
      viewer: ok("pr-hero-bot"),
      list: listing([10, "pr-hero-bot", "Bot", OLDER_MARKER]),
      ...(latestStatus === undefined ? {} : { latestStatus }),
    });
  const HEAD_READ = `repos/${REPO}/commits/${REVIEWED_HEAD}/status?per_page=100`;

  test("a fresh override as the newest status: the repost is skipped, the head is read once, and the cleanup still runs", () => {
    const run = runWith(
      withCutoff(),
      describedStatusRows([
        "pr-hero",
        "success",
        at(RUN_START + 30_000),
        OVERRIDE,
      ]),
    );
    expect(run.exitCode).toBe(0);
    expect(statusReadEndpoints(run.calls)).toEqual([HEAD_READ]);
    expect(statusCalls(run.calls)).toEqual([]);
    expect(deletions(run.calls)).toEqual([`repos/${REPO}/issues/comments/10`]);
  });

  // The same rule over the new spelling, and over an override that only the legacy name carries
  // (an older action wrote it) beside a crysk row older than the override.
  test.each<[string, Array<[string, string, string, string]>]>([
    [
      "a crysk override",
      [
        [
          "crysk",
          "success",
          at(RUN_START + 30_000),
          "crysk: overridden by @maintainer — no review on this head",
        ],
      ],
    ],
    [
      "a legacy-only override newer than the crysk verdict",
      [
        ["crysk", "failure", at(RUN_START + 10_000), "crysk: 2 blocking"],
        [
          "pr-hero",
          "success",
          at(RUN_START + 30_000),
          "pr-hero: overridden by @maintainer — no review on this head",
        ],
      ],
    ],
  ])("%s stands: the repost is skipped", (_label, rows) => {
    const run = runWith(withCutoff(), describedStatusRows(...rows));
    expect(run.exitCode).toBe(0);
    expect(statusCalls(run.calls)).toEqual([]);
  });

  test("a newest status that is not an override is reposted", () => {
    const run = runWith(
      withCutoff(),
      describedStatusRows([
        "pr-hero",
        "success",
        at(RUN_START + 30_000),
        "review complete",
      ]),
    );
    const posted = statusCalls(run.calls);
    expect(posted).toHaveLength(1);
    expect((posted[0] as Call).args).toEqual(
      expect.arrayContaining(["state=success", "description=review complete"]),
    );
  });

  test("an override older than the run is reposted", () => {
    const run = runWith(
      withCutoff(),
      describedStatusRows([
        "pr-hero",
        "success",
        at(RUN_START - 60_000),
        OVERRIDE,
      ]),
    );
    expect(statusCalls(run.calls)).toHaveLength(1);
  });

  // The pending did not land, so the CLI's cutoff is the run's start with no allowance. An
  // override created 3 s before that start did not stand over the run, and the publisher
  // reposts it. The read is asserted, because a publisher that did not read the head would
  // repost too, and would not be judging the override at all.
  test("the cutoff is the run's start (the pending did not land): an override created 3 s before the start is reposted", () => {
    const run = runWith(
      withCutoff(RUN_START),
      describedStatusRows([
        "pr-hero",
        "success",
        at(RUN_START - 3_000),
        OVERRIDE,
      ]),
    );
    expect(statusReadEndpoints(run.calls)).toEqual([HEAD_READ]);
    expect(statusCalls(run.calls)).toHaveLength(1);
  });

  // The pending landed, so the CLI's cutoff is the start less the 5 s allowance. The same
  // override, created 3 s before the start, is inside it and stands, so the publisher skips.
  // The publisher adds no allowance of its own: this is the cutoff it was given, verbatim.
  test("the cutoff is the start less 5 s (the pending landed): the same override stands and the repost is skipped", () => {
    const run = runWith(
      withCutoff(RUN_START - 5_000),
      describedStatusRows([
        "pr-hero",
        "success",
        at(RUN_START - 3_000),
        OVERRIDE,
      ]),
    );
    expect(statusReadEndpoints(run.calls)).toEqual([HEAD_READ]);
    expect(statusCalls(run.calls)).toEqual([]);
  });

  test("a failed head read reposts, as before", () => {
    const run = runWith(withCutoff(), fail("gh: Server Error (HTTP 500)"));
    expect(statusCalls(run.calls)).toHaveLength(1);
    expect(run.exitCode).toBe(0);
  });

  test("a record without the override cutoff reposts as before, and reads no status", () => {
    const run = runWith(
      { ...REVIEWED, head_sha: REVIEWED_HEAD, unsettled_status: UNSETTLED },
      describedStatusRows([
        "pr-hero",
        "success",
        at(RUN_START + 30_000),
        OVERRIDE,
      ]),
    );
    expect(statusReadEndpoints(run.calls)).toEqual([]);
    expect(statusCalls(run.calls)).toHaveLength(1);
  });
});

// T6 (S8): an override is a human's decision, not an outcome. It posts a success
// status on the head it names and an audit comment. Nothing renders an error, and
// no cleanup may ever remove the comment.
const OVERRIDE_DESCRIPTION =
  "crysk: overridden by @maintainer — no new review run";
const overrideRecord = (overrides: Partial<TriggerRecord> = {}) =>
  record({ decision: "override", actor: "maintainer", ...overrides });

describe("decidePublication — the override (S8)", () => {
  test("an override with a head publishes a success status and the audit comment, never an error", () => {
    const plan = decidePublication({
      record: overrideRecord(),
      cliStarted: false,
    });
    expect(plan).toMatchObject({
      kind: "override",
      repository: REPO,
      pr: 7,
      actor: "maintainer",
      headSha: SHA,
    });
    expect(JSON.stringify(plan)).not.toContain("CRYSK-");
  });

  test("an override with no head still publishes, with no head to set a status on", () => {
    const plan = decidePublication({
      record: overrideRecord({ head_sha: undefined }),
      cliStarted: false,
    });
    expect(plan).toMatchObject({ kind: "override", headSha: undefined });
  });
});

describe("runPublish — the override (S8)", () => {
  test("a head gets the success status first, then the audit comment with its marker and the actor", () => {
    const run = runPublishIn({
      record: overrideRecord(),
      now: () => new Date("2026-10-17T12:34:56.000Z"),
    });
    expect(run.exitCode).toBe(0);
    const statuses = statusCalls(run.calls);
    expect(statuses).toHaveLength(1);
    expect(statuses[0]?.args).toContain("state=success");
    expect(statuses[0]?.args).toContain(`description=${OVERRIDE_DESCRIPTION}`);
    expect(statuses.map((call) => statusFlags(call.args).context)).toEqual([
      "crysk",
    ]);
    const comment = commentPost(run.calls);
    expect(comment).toBeDefined();
    expect(run.calls.indexOf(statuses[0] as Call)).toBeLessThan(
      run.calls.indexOf(comment as Call),
    );
    const body = comment?.stdin ?? "";
    expect(body.split("\n")[0]).toBe(
      `<!-- crysk-override head=${SHA} run=4242 attempt=1 -->`,
    );
    expect(body).toContain("@maintainer");
    expect(body).toContain("2026-10-17 12:34 UTC");
    // The audit comment names the one context written, never the legacy one.
    expect(body).toContain("The `crysk` status on that head is now success");
    expect(body).not.toContain("pr-hero`");
    expect(body).toContain(
      "A new push or a later `/crysk review` on this head replaces it",
    );
    expect(run.stdout).toContain("::notice title=crysk::");
    expect(run.stdout).not.toContain("CRYSK-INSTALL-FAILED");
  });

  // The longest login the trigger accepts (91 characters) makes the description
  // exactly GitHub's 140-character limit. The whole sentence is posted, unclipped.
  test("a 91-character login's override description is posted whole, within 140 characters", () => {
    const login = "a".repeat(91);
    const run = runPublishIn({
      record: overrideRecord({ actor: login }),
    });
    const statuses = statusCalls(run.calls);
    expect(statuses).toHaveLength(1);
    const descriptionArg = statuses[0]?.args.find((arg) =>
      arg.startsWith("description="),
    );
    const description = descriptionArg?.slice("description=".length) ?? "";
    expect(description.length).toBeLessThanOrEqual(140);
    // `crysk: overridden by @` is 22 characters and the suffix 20: 133 in all, inside GitHub's 140.
    expect(description).toBe(
      `crysk: overridden by @${login} — no new review run`,
    );
  });

  test("no head posts the comment alone, and says that no status could be set", () => {
    const run = runPublishIn({
      record: overrideRecord({ head_sha: undefined }),
    });
    expect(run.exitCode).toBe(0);
    expect(statusCalls(run.calls)).toHaveLength(0);
    const body = commentPost(run.calls)?.stdin ?? "";
    expect(body.split("\n")[0]).toBe(
      `<!-- crysk-override head=unknown run=4242 attempt=1 -->`,
    );
    expect(body).toContain("no commit status could be set");
  });

  test("a failed status write is CRYSK-STATUS-WRITE-FAILED and exit 1, and the comment then says no status was set", () => {
    const run = runPublishIn({
      record: overrideRecord(),
      status: [fail("gh: HTTP 500"), fail("gh: HTTP 500")],
    });
    expect(run.exitCode).toBe(1);
    expect(run.stdout).toContain("CRYSK-STATUS-WRITE-FAILED");
    const body = commentPost(run.calls)?.stdin ?? "";
    expect(body).toContain("no commit status could be set");
    expect(body).not.toContain("gate was overridden");
  });

  test("a review's cleanup leaves an override comment alone, even an older one by the same bot", () => {
    const run = runPublishIn({
      record: record(),
      cliStarted: true,
      cliRecord: REVIEWED,
      viewer: ok("github-actions"),
      list: listing(
        [501, "github-actions[bot]", "Bot", OVERRIDE_OLDER_MARKER],
        [502, "github-actions[bot]", "Bot", OLDER_MARKER],
      ),
    });
    expect(run.exitCode).toBe(0);
    expect(deletions(run.calls)).toEqual([
      "repos/acme/widgets/issues/comments/502",
    ]);
  });

  test("a review's comment post never deletes an override comment of the same author", () => {
    const run = runPublishIn({
      record: record(),
      create: ok(JSON.stringify([9000, "bot-a"])),
      list: listing(
        [501, "bot-a", "Bot", OVERRIDE_OLDER_MARKER],
        [502, "bot-a", "Bot", OLDER_MARKER],
      ),
    });
    expect(deletions(run.calls)).toEqual([
      "repos/acme/widgets/issues/comments/502",
    ]);
  });

  // WHY the override settles the head the way a completed review does, so it removes the
  // same older outcome comments. The list also holds an older override audit comment, a
  // newer run's outcome comment and the pr-hero-report summary: only the older outcome goes.
  test("an override whose status write succeeds deletes an older run's outcome comment, and keeps the override audit, the newer outcome and the report summary", () => {
    const run = runPublishIn({
      record: overrideRecord(),
      viewer: ok("github-actions"),
      list: listing(
        [501, "github-actions[bot]", "Bot", OVERRIDE_OLDER_MARKER],
        [502, "github-actions[bot]", "Bot", OLDER_MARKER],
        [503, "github-actions[bot]", "Bot", NEWER_MARKER],
        [504, "github-actions[bot]", "Bot", REPORT_SUMMARY_MARKER],
      ),
    });
    expect(run.exitCode).toBe(0);
    expect(deletions(run.calls)).toEqual([
      "repos/acme/widgets/issues/comments/502",
    ]);
  });

  // WHY nothing is cleaned up when the status write fails: the head is not green, so the
  // outcome comments stay beside the red status. The graphql call is the viewer lookup
  // that starts the cleanup, so its absence proves the cleanup never began.
  test("an override whose status write fails deletes nothing, and never starts the cleanup", () => {
    const run = runPublishIn({
      record: overrideRecord(),
      status: [fail("gh: HTTP 500"), fail("gh: HTTP 500")],
      viewer: ok("github-actions"),
      list: listing([502, "github-actions[bot]", "Bot", OLDER_MARKER]),
    });
    expect(run.exitCode).toBe(1);
    expect(deletions(run.calls)).toEqual([]);
    expect(run.calls.some((call) => call.args.includes("graphql"))).toBe(false);
  });

  // #457: an override writes crysk alone, so a failed write is the whole answer: exit 1, the
  // comment says no status was set, and it never names the legacy pr-hero context.
  test("an override whose crysk write fails posts no pr-hero status and names no pr-hero in its comment", () => {
    const run = runPublishIn({
      record: overrideRecord(),
      status: [fail("gh: HTTP 500"), fail("gh: HTTP 500"), ok("")],
    });
    expect(run.exitCode).toBe(1);
    expect(
      statusCalls(run.calls).map((call) => statusFlags(call.args).context),
    ).toEqual(["crysk", "crysk"]);
    const body = commentPost(run.calls)?.stdin ?? "";
    expect(body).toContain("no commit status could be set");
    expect(body).not.toContain("pr-hero`");
    expect(run.stdout).toContain("set no commit status");
  });

  test("an override with no head sets no status, so it cleans up nothing", () => {
    const run = runPublishIn({
      record: overrideRecord({ head_sha: undefined }),
      viewer: ok("github-actions"),
      list: listing([502, "github-actions[bot]", "Bot", OLDER_MARKER]),
    });
    expect(run.exitCode).toBe(0);
    expect(deletions(run.calls)).toEqual([]);
  });

  // WHY a warning, not a failure: the override's exit code follows the status write alone,
  // as a completed review's does. The status is set, so the exit stays 0.
  test("a failed delete of an older outcome comment is a warning, and the override still exits 0", () => {
    const run = runPublishIn({
      record: overrideRecord(),
      viewer: ok("github-actions"),
      list: listing([502, "github-actions[bot]", "Bot", OLDER_MARKER]),
      remove: fail("gh: Server Error (HTTP 500)"),
    });
    expect(deletions(run.calls)).toEqual([
      "repos/acme/widgets/issues/comments/502",
    ]);
    expect(run.stdout).toContain("::warning title=crysk::");
    expect(run.stdout).toContain("could not delete an older outcome comment");
    expect(run.exitCode).toBe(0);
  });
});

const OVERRIDE_OLDER_MARKER = `<!-- pr-hero-override head=${SHA} run=4000 attempt=1 -->`;
const REPORT_SUMMARY_MARKER = `<!-- pr-hero-report head=${SHA} -->`;

describe("publish.ts runs before `bun install`", () => {
  // The real entry point, spawned with an empty PATH and HOME: it must start
  // and finish with no node_modules and no gh, when there is nothing to say.
  test("as a process, a reviewed CLI run with no PR exits 0 and writes nothing", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "prhero-publish-proc-"));
    try {
      writeFileSync(
        path.join(dir, "trigger.json"),
        JSON.stringify(record({ pr: undefined, head_sha: undefined })),
      );
      writeFileSync(path.join(dir, "cli-started"), "");
      writeFileSync(path.join(dir, "cli.json"), JSON.stringify(REVIEWED));
      const result = Bun.spawnSync([process.execPath, MODULE_PATH], {
        cwd: dir,
        env: {
          CRYSK_OUTCOME_DIR: dir,
          GITHUB_REPOSITORY: REPO,
          GITHUB_RUN_ID: "4242",
          GITHUB_SERVER_URL: "https://github.com",
          GITHUB_STEP_SUMMARY: path.join(dir, "summary"),
          HOME: dir,
          PATH: dir,
        },
      });
      expect(result.exitCode).toBe(0);
      expect(result.stdout.toString()).toBe("");
      expect(existsSync(path.join(dir, "summary"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("as a process, a reviewed CLI run whose gh is missing still exits 0, with no error", () => {
    // WHY: Bun throws when gh is not on PATH. A call that cannot run is a failed
    // call like any other, so the cleanup's failed listing becomes one notice,
    // never a crash and never an error: the cleanup must not fail the job.
    const dir = mkdtempSync(path.join(os.tmpdir(), "prhero-publish-nogh-"));
    try {
      writeFileSync(path.join(dir, "trigger.json"), JSON.stringify(record()));
      writeFileSync(path.join(dir, "cli-started"), "");
      writeFileSync(path.join(dir, "cli.json"), JSON.stringify(REVIEWED));
      const result = Bun.spawnSync([process.execPath, MODULE_PATH], {
        cwd: dir,
        env: {
          CRYSK_OUTCOME_DIR: dir,
          GITHUB_REPOSITORY: REPO,
          GITHUB_RUN_ID: "4242",
          GITHUB_SERVER_URL: "https://github.com",
          GITHUB_STEP_SUMMARY: path.join(dir, "summary"),
          HOME: dir,
          PATH: dir,
        },
      });
      expect(result.exitCode).toBe(0);
      expect(result.stdout.toString()).not.toContain("::error");
      expect(result.stdout.toString()).toContain("::notice title=crysk::");
      expect(existsSync(path.join(dir, "summary"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("it imports only builtins, plus the builtins-only ./outcome, ./override, ./trigger and ../brand", () => {
    const source = readFileSync(MODULE_PATH, "utf8");
    expect(
      runtimeImportViolations(source, [
        "./outcome",
        "./override",
        "./trigger",
        "../brand",
      ]),
    ).toEqual([]);
  });

  test("the guard itself fails on a repo import and passes a type-only one", () => {
    expect(
      runtimeImportViolations('import { a } from "../security/x";', [
        "./outcome",
      ]),
    ).toHaveLength(1);
    expect(
      runtimeImportViolations('import { a } from "./other";', ["./outcome"]),
    ).toHaveLength(1);
    expect(
      runtimeImportViolations('import type { A } from "../security/x";', [
        "./outcome",
      ]),
    ).toEqual([]);
  });
});

// The same rule as outcome.test.ts's runtimeImportViolations (kept as a copy:
// that helper is private to its file, and this one takes an allowlist).
function runtimeImportViolations(
  source: string,
  allowed: readonly string[] = [],
): string[] {
  const code = source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");
  const ok = (specifier: string): boolean =>
    specifier.startsWith("node:") ||
    specifier === "bun" ||
    specifier.startsWith("bun:") ||
    allowed.includes(specifier);
  const violations: string[] = [];
  for (const match of code.matchAll(
    /\b(import|export)\b([^;]*?)\bfrom\s*["']([^"']+)["']/g,
  )) {
    const clause = match[2] ?? "";
    const specifier = match[3] ?? "";
    if (/^\s*type\b/.test(clause)) continue;
    if (!ok(specifier)) violations.push(`${match[1]} from "${specifier}"`);
  }
  for (const match of code.matchAll(/\bimport\s*["']([^"']+)["']/g)) {
    const specifier = match[1] ?? "";
    if (!ok(specifier)) violations.push(`import "${specifier}"`);
  }
  for (const match of code.matchAll(
    /\b(?:import|require)\s*\(\s*["']([^"']+)["']\s*\)/g,
  )) {
    const specifier = match[1] ?? "";
    if (!ok(specifier)) violations.push(`dynamic "${specifier}"`);
  }
  return violations;
}

// WHY every cause, not a sample: the hunters-failed path renders a shared cause only from
// its allowlist, and any cause outside it falls back to CRYSK-HUNTERS-FAILED. A placeholder
// (`<secret>`, `<provider>`, `{model}`) in the rendered text would ship to the PR, so the
// check runs over the whole transport vocabulary, with and without the params the path
// may or may not know.
const TRANSPORT_CAUSES: readonly TransportFailureCause[] = [
  "auth_invalid",
  "quota_exhausted",
  "rate_limit",
  "network_transient",
  "protocol_truncation",
  "protocol_mismatch",
  "protocol_overflow",
  "output_limit_exceeded",
  "context_window_exceeded",
  "safety_refusal",
  "provider_configuration_invalid",
  "model_unavailable",
  "missing_provider_record",
  "runtime_unavailable",
  "remote_abort_unconfirmed",
];

const KNOWN_PARAM_SETS: readonly {
  readonly label: string;
  readonly provider?: string;
  readonly model?: string;
}[] = [
  { label: "provider and model", provider: "opencode", model: "gpt-4o" },
  { label: "provider only", provider: "opencode" },
  { label: "no provider and no model" },
];

function hunterFailedPlan(
  cause: TransportFailureCause,
  known: { readonly provider?: string; readonly model?: string },
) {
  return decidePublication({
    record: record(),
    cliStarted: true,
    cliRecord: {
      v: 1,
      outcome: "hunters-failed",
      head_sha: REVIEWED_HEAD,
      hunter_failures: [
        { cause, ...known },
        { cause, ...known },
      ],
    },
  });
}

describe("hunters-failed renders no placeholder for any cause", () => {
  for (const cause of TRANSPORT_CAUSES) {
    for (const known of KNOWN_PARAM_SETS) {
      test(`${cause} with ${known.label}`, () => {
        const plan = hunterFailedPlan(cause, known);
        expect(plan.kind).toBe("remote");
        if (plan.kind !== "remote") return;
        const texts = [
          plan.rendered.annotation,
          plan.rendered.summary.join("\n"),
          plan.rendered.what,
          plan.status?.description ?? "",
          plan.commentBody,
        ];
        for (const text of texts) {
          expect(text).not.toMatch(/<(?!\/?sub>)[a-z][a-z-]*>/);
          expect(text).not.toMatch(/[{}]/);
        }
      });
    }
  }
});

describe("hunters-failed allowlist", () => {
  test("auth_invalid is not rendered from its own code, so no secret name is needed", () => {
    const plan = hunterFailedPlan("auth_invalid", {
      provider: "opencode",
      model: "gpt-4o",
    });
    if (plan.kind !== "remote") throw new Error("expected a remote plan");
    expect(plan.rendered.code).toBe("CRYSK-HUNTERS-FAILED");
    expect(plan.rendered.annotation).not.toContain("rejected the credential");
  });

  test("quota_exhausted with no shared detail renders CRYSK-PROVIDER-LIMITED in its default wording", () => {
    const plan = hunterFailedPlan("quota_exhausted", {});
    if (plan.kind !== "remote") throw new Error("expected a remote plan");
    expect(plan.rendered.code).toBe("CRYSK-PROVIDER-LIMITED");
    expect(plan.rendered.what).toBe("Rate limit or quota reached");
  });

  test("model_unavailable with a provider renders CRYSK-MODEL-UNAVAILABLE without a model", () => {
    const plan = hunterFailedPlan("model_unavailable", {
      provider: "opencode",
    });
    if (plan.kind !== "remote") throw new Error("expected a remote plan");
    expect(plan.rendered.code).toBe("CRYSK-MODEL-UNAVAILABLE");
    expect(plan.rendered.annotation).toContain(
      "The configured model is not served by this provider",
    );
    expect(plan.rendered.annotation).toContain("Provider opencode: ");
  });

  test("missing_provider_record without a model falls back to CRYSK-HUNTERS-FAILED", () => {
    const plan = hunterFailedPlan("missing_provider_record", {
      provider: "opencode",
    });
    if (plan.kind !== "remote") throw new Error("expected a remote plan");
    expect(plan.rendered.code).toBe("CRYSK-HUNTERS-FAILED");
  });

  test("missing_provider_record with a model keeps CRYSK-CRED-UNUSABLE", () => {
    const plan = hunterFailedPlan("missing_provider_record", {
      provider: "opencode",
      model: "gpt-4o",
    });
    if (plan.kind !== "remote") throw new Error("expected a remote plan");
    expect(plan.rendered.code).toBe("CRYSK-CRED-UNUSABLE");
  });
});

// S4 of odd/tasks/opencode-failure-diagnostics.md: when every failed hunter names the same
// OpenCode cause, the outcome says what to do about THAT cause instead of the fixed
// "Re-run the failed jobs". The cause travels in the record as a closed field, never
// parsed from the detail's words, and anything else renders exactly as it did before.
describe("hunters-failed with a shared OpenCode cause", () => {
  const DOCS_LINK =
    "https://crysk.dev/docs/reference/error-codes/#crysk-hunters-failed";
  const RERUN_ONCE_THEN_REPORT =
    "If it repeats, update the Crysk action to its latest release and open an issue at github.com/cryskai/crysk with this run's URL. Do not attach the run's artifact to a public issue: it holds your diff and prompts.";

  // Each cause's detail is the line the transport writes for it (opencodeFailureDetail),
  // so the "what" sentence below is the one a real run shows.
  const CASES = [
    {
      cause: "server_unresponsive",
      detail: "OpenCode server stopped responding to HTTP requests",
      why: "the OpenCode server that runs the hunters stopped responding, so no hunter got an answer from the provider",
      fixes: [
        "Re-run the failed jobs once:",
        "$ gh run rerun 4242 --failed",
        RERUN_ONCE_THEN_REPORT,
      ],
      annotationFix:
        "re-run the failed jobs once with `gh run rerun 4242 --failed`; if it repeats, update the Crysk action to its latest release and open an issue at github.com/cryskai/crysk with this run's URL, never its artifact",
    },
    {
      cause: "server_exited",
      detail: "OpenCode server exited during the step",
      why: "the OpenCode server process exited while the hunters were running, so their sessions ended without an answer",
      fixes: [
        "Re-run the failed jobs once:",
        "$ gh run rerun 4242 --failed",
        RERUN_ONCE_THEN_REPORT,
      ],
      annotationFix:
        "re-run the failed jobs once with `gh run rerun 4242 --failed`; if it repeats, update the Crysk action to its latest release and open an issue at github.com/cryskai/crysk with this run's URL, never its artifact",
    },
    {
      cause: "provider_retrying",
      detail: "provider kept retrying: Rate limit exceeded, retrying",
      why: "the provider kept retrying until each hunter's time budget ran out, so no hunter got an answer",
      fixes: [
        "Check the provider's status and your plan's usage limits, then re-run later:",
        "$ gh run rerun 4242 --failed",
      ],
      annotationFix:
        "check the provider's status and your plan's usage limits, then re-run the failed jobs later with `gh run rerun 4242 --failed`",
    },
    {
      cause: "provider_quiet",
      detail: "provider sent no content within the step's silence budget",
      why: "the provider answered but sent no content before each hunter's time budget ran out, so no hunter got an answer",
      fixes: [
        "Re-run the failed jobs:",
        "$ gh run rerun 4242 --failed",
        "If it repeats, route the hunters to another model with `models.hunter.general` in the `CRYSK_MODELS` variable.",
      ],
      annotationFix:
        "re-run the failed jobs with `gh run rerun 4242 --failed`; if it repeats, route the hunters to another model with `models.hunter.general` in `CRYSK_MODELS`",
    },
  ] as const;

  // The fix lines as the summary prints them: prose, a bash fence for each run of
  // commands, a blank line after each.
  function summaryOf(
    detail: string,
    why: string,
    fixes: readonly string[],
  ): string {
    const lines = [
      "## \u23F8 Review didn't run",
      "",
      `Not reviewed: Every hunter failed in the review: ${detail}`,
      "",
      `Why: ${why}`,
      "",
      "Fix:",
      "",
    ];
    for (const fix of fixes) {
      if (fix.startsWith("$ ")) {
        lines.push("```bash", fix.slice(2), "```", "");
      } else {
        lines.push(fix, "");
      }
    }
    lines.push(`<sub>CRYSK-HUNTERS-FAILED \u00B7 [Docs](${DOCS_LINK})</sub>`);
    return lines.join("\n");
  }

  function planOf(failures: readonly Record<string, unknown>[]) {
    const result = decidePublication({
      record: record(),
      cliStarted: true,
      cliRecord: {
        v: 1,
        outcome: "hunters-failed",
        head_sha: REVIEWED_HEAD,
        hunter_failures: failures as never,
      },
    });
    if (result.kind !== "remote") throw new Error("expected a remote plan");
    return result;
  }

  // What every run before this field rendered, for a record with these hunters.
  const TODAY_ANNOTATION = (detail: string) =>
    `::error title=crysk CRYSK-HUNTERS-FAILED::Not reviewed: Every hunter failed in the review: ${detail}. Why: no hunter returned a result, so there is no finding to report. Fix: re-run the failed jobs with \`gh run rerun 4242 --failed\`. Docs: ${DOCS_LINK}`;
  const TODAY_FIXES = [
    "Re-run the failed jobs:",
    "$ gh run rerun 4242 --failed",
    "If it repeats, report it.",
  ];
  const TODAY_WHY =
    "no hunter returned a result, so there is no finding to report";

  for (const entry of CASES) {
    test(`${entry.cause}: every hunter shares it, so the fix is that cause's`, () => {
      const failure = {
        cause: "protocol_truncation",
        provider: "openai",
        model: "luna",
        detail: entry.detail,
        opencode_cause: entry.cause,
      };
      const plan = planOf([failure, { ...failure }, { ...failure }]);
      expect(plan.rendered.code).toBe("CRYSK-HUNTERS-FAILED");
      expect(plan.rendered.what).toBe(
        `Every hunter failed in the review: ${entry.detail}`,
      );
      expect(plan.rendered.annotation).toBe(
        `::error title=crysk CRYSK-HUNTERS-FAILED::Not reviewed: Every hunter failed in the review: ${entry.detail}. Why: ${entry.why}. Fix: ${entry.annotationFix}. Docs: ${DOCS_LINK}`,
      );
      expect(plan.rendered.summary.join("\n")).toBe(
        summaryOf(entry.detail, entry.why, entry.fixes),
      );
      // The status keeps the detail first, as it does for every hunters-failed run.
      expect(plan.status?.description).toBe(
        `CRYSK-HUNTERS-FAILED: Every hunter failed in the review: ${entry.detail}`,
      );
      // No placeholder reaches the PR.
      for (const text of [
        plan.rendered.annotation,
        plan.rendered.summary.join("\n"),
        plan.commentBody,
      ]) {
        expect(text).not.toMatch(/[{}]|<(?!\/?sub>)[a-z][a-z-]*>/);
      }
    });
  }

  test("a cause that is shared with no transport cause and no detail still gets its fix", () => {
    const plan = planOf([
      { opencode_cause: "server_unresponsive" },
      { opencode_cause: "server_unresponsive" },
    ]);
    expect(plan.rendered.annotation).toContain(`Why: ${CASES[0].why}. Fix: `);
    // With no shared detail the sentence keeps the publisher's own words.
    expect(plan.rendered.what).toBe(
      "Every hunter failed in the review: each hunter's session ended without a result",
    );
  });

  test("hunters that name different OpenCode causes render exactly as before", () => {
    const detail = "OpenCode server stopped responding to HTTP requests";
    const plan = planOf([
      { detail, opencode_cause: "server_unresponsive" },
      { detail, opencode_cause: "server_exited" },
    ]);
    expect(plan.rendered.annotation).toBe(TODAY_ANNOTATION(detail));
    expect(plan.rendered.summary.join("\n")).toBe(
      summaryOf(detail, TODAY_WHY, TODAY_FIXES),
    );
  });

  test("one hunter with no OpenCode cause keeps today's text, even beside a shared one", () => {
    const detail = "OpenCode server stopped responding to HTTP requests";
    const plan = planOf([
      { detail, opencode_cause: "server_unresponsive" },
      { detail },
      { detail, opencode_cause: "server_unresponsive" },
    ]);
    expect(plan.rendered.annotation).toBe(TODAY_ANNOTATION(detail));
  });

  test("an old record, with no OpenCode cause on any hunter, renders exactly as before", () => {
    const detail = "OpenCode server stopped responding to HTTP requests";
    const plan = planOf([{ detail }, { detail }]);
    expect(plan.rendered.annotation).toBe(TODAY_ANNOTATION(detail));
    expect(plan.rendered.summary.join("\n")).toBe(
      summaryOf(detail, TODAY_WHY, TODAY_FIXES),
    );
  });

  // The reader drops a value outside the vocabulary (parseCliRecord); the publisher also
  // never trusts the table it is handed, so a value that slipped past still renders today's
  // text and never a variant that does not exist.
  test("a value outside the vocabulary renders exactly as before", () => {
    const detail = "OpenCode server stopped responding to HTTP requests";
    for (const bad of [
      "server_melted",
      "",
      "constructor",
      "default",
      "action",
    ]) {
      const plan = planOf([
        { detail, opencode_cause: bad },
        { detail, opencode_cause: bad },
      ]);
      expect(plan.rendered.annotation, bad).toBe(TODAY_ANNOTATION(detail));
    }
  });

  test("a shared transport cause with its own code keeps that code", () => {
    const entry = {
      cause: "model_unavailable",
      provider: "opencode",
      opencode_cause: "provider_quiet",
    };
    expect(planOf([entry, { ...entry }]).rendered.code).toBe(
      "CRYSK-MODEL-UNAVAILABLE",
    );
  });

  test("a request too large for the model keeps its own fix", () => {
    const entry = {
      cause: "context_window_exceeded",
      opencode_cause: "provider_quiet",
    };
    const plan = planOf([entry, { ...entry }]);
    expect(plan.rendered.annotation).toContain("max-changed-lines");
    expect(plan.rendered.annotation).not.toContain("models.hunter.general");
  });
});

// The head's status read, as the --jq filter prints it: [context, state, created_at, description].
// A failed read and a read with a corrupt row are both failed reads, and neither is an empty answer.
describe("runPublish — the override read before a repost is strict and logged", () => {
  const RUN_START = Date.parse("2026-10-17T12:00:00Z");
  const OVERRIDE =
    "pr-hero: overridden by @maintainer — no review on this head";
  const UNSETTLED = { state: "success", description: "review complete" };
  const overrideRow = JSON.stringify([
    "pr-hero",
    "success",
    new Date(RUN_START + 30_000).toISOString(),
    OVERRIDE,
  ]);
  const withCutoff = {
    ...REVIEWED,
    head_sha: REVIEWED_HEAD,
    unsettled_status: UNSETTLED,
    override_cutoff_ms: RUN_START,
  };
  const runWith = (latestStatus: GhResult) =>
    runPublishIn({
      record: record({ head_sha: TRIGGER_HEAD }),
      cliStarted: true,
      cliRecord: withCutoff,
      status: [ok()],
      viewer: ok("pr-hero-bot"),
      list: listing([10, "pr-hero-bot", "Bot", OLDER_MARKER]),
      latestStatus,
    });

  test("a failed head read reposts the unsettled status, and logs one warning", () => {
    const run = runWith(fail("gh: Server Error (HTTP 500)"));
    expect(statusCalls(run.calls)).toHaveLength(1);
    expect(run.exitCode).toBe(0);
    const warnings = run.stdout
      .split("\n")
      .filter((line) => line.startsWith("::warning"));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("could not read the statuses");
  });

  // A malformed row is skipped and the valid rows decide. The fresh override is a valid row, so it
  // stands: no repost, and no warning, because the head was read.
  test("a malformed row next to a valid fresh override: the override stands, no repost, and no warning", () => {
    const run = runWith(ok(`not a status row\n${overrideRow}`));
    expect(statusCalls(run.calls)).toHaveLength(0);
    expect(run.exitCode).toBe(0);
    expect(run.stdout).not.toContain("::warning");
    expect(run.stdout).toContain("an override on this head stands");
  });
});

// The reviewing path reads the head's status to decide whether the CLI's lock must be replaced. It
// keeps its previous reading: a malformed row is dropped and the rest is read, so a corrupt row can
// never turn a settled head into an error overwrite. Only a failed gh call reads as unknown.
describe("runPublish — the reviewing path's status read drops a malformed row", () => {
  test("a malformed row next to a settled pr-hero row reads as settled: no status is written on the head", () => {
    const run = runPublishIn({
      record: record({ head_sha: TRIGGER_HEAD }),
      cliStarted: true,
      cliRecord: { v: 1, outcome: "reviewing", head_sha: REVIEWED_HEAD },
      latestStatus: ok(
        `not a status row\n${JSON.stringify(["pr-hero", "success", "2026-10-16T10:00:00Z"])}`,
      ),
      list: listing(),
    });
    expect(run.exitCode).toBe(0);
    expect(statusReadEndpoints(run.calls)).toEqual([
      `repos/${REPO}/commits/${REVIEWED_HEAD}/status?per_page=100`,
    ]);
    expect(statusCalls(run.calls)).toEqual([]);
    expect(commentPost(run.calls)).toBeDefined();
  });
});

// SB3: a review run cancelled mid-review. The settle reads the CLI's reviewing record and
// the head's newest pr-hero status, and settles only this run's own pending.
const CANCEL_HEAD = "f".repeat(40);
const WRITTEN_MS = Date.parse("2026-10-17T10:00:00.000Z");
// A reviewing record on the head, or with no head when `head` is null (an optional
// default would turn an undefined argument into the head).
const reviewingRecord = (head: string | null = CANCEL_HEAD): CliRecord =>
  head === null
    ? { v: 1, outcome: "reviewing" }
    : { v: 1, outcome: "reviewing", head_sha: head };
const pendingAt = (ms: number) => ({
  state: "pending",
  created_at: new Date(ms).toISOString(),
});

// The created_at GitHub returned for this run's own pending, as the CLI recorded it.
const PENDING_ISO = new Date(WRITTEN_MS).toISOString();

describe("decideCancelSettle — the pure table (SB3)", () => {
  test("settles this run's own pending on the head the CLI locked", () => {
    expect(
      decideCancelSettle({
        record: reviewingRecord(),
        latest: pendingAt(WRITTEN_MS),
        pendingAt: PENDING_ISO,
      }),
    ).toEqual({ settle: true, headSha: CANCEL_HEAD });
  });

  // #347 round 1: the CLI rewrites its record just before its final status, so a cancel
  // in that window still holds the lock on the head.
  test.each(["reviewed", "hunters-failed"])(
    "a %s record that names the head still settles this run's pending",
    (outcome) => {
      expect(
        decideCancelSettle({
          record: { v: 1, outcome, head_sha: CANCEL_HEAD } as CliRecord,
          latest: pendingAt(WRITTEN_MS),
          pendingAt: PENDING_ISO,
        }),
      ).toEqual({ settle: true, headSha: CANCEL_HEAD });
    },
  );

  test("no record, or a record that names no head, is no lock in this run", () => {
    for (const record of [undefined, REVIEWED, reviewingRecord(null)]) {
      expect(
        decideCancelSettle({
          record,
          latest: pendingAt(WRITTEN_MS),
          pendingAt: PENDING_ISO,
        }),
      ).toEqual({ settle: false, reason: "no review lock in this run" });
    }
  });

  test("a settled head status, or none, is left alone", () => {
    for (const latest of [
      { state: "success", created_at: PENDING_ISO },
      undefined,
    ]) {
      expect(
        decideCancelSettle({
          record: reviewingRecord(),
          latest,
          pendingAt: PENDING_ISO,
        }),
      ).toEqual({
        settle: false,
        reason: "the head's crysk status is not pending",
      });
    }
  });

  // #347 rounds 2-3: another run's pending on the same head (a Force Review beside a push
  // run) is never this run's, however close in time it was posted.
  test("a pending one second away from this run's own is another run's", () => {
    for (const offset of [-1_000, 1_000, 600_000]) {
      expect(
        decideCancelSettle({
          record: reviewingRecord(),
          latest: pendingAt(WRITTEN_MS + offset),
          pendingAt: PENDING_ISO,
        }),
      ).toEqual({
        settle: false,
        reason: "the pending status is not this run's",
      });
    }
  });

  test("no record of this run's pending (it never landed) settles nothing", () => {
    for (const pending of [undefined, "not a time"]) {
      expect(
        decideCancelSettle({
          record: reviewingRecord(),
          latest: pendingAt(WRITTEN_MS),
          pendingAt: pending,
        }),
      ).toEqual({
        settle: false,
        reason: "the pending status is not this run's",
      });
    }
  });
});

// The run URL identifies the pending (SB3 follow-up): a pending the CLI posted in Actions names
// its run, so a settle is the same run's only when the URL is. The created_at rule stays for a
// pending with no run URL (an older CLI).
const CANCEL_RUN_URL =
  "https://github.com/acme/widgets/actions/runs/4242/attempts/1";
const OTHER_CANCEL_RUN_URL =
  "https://github.com/acme/widgets/actions/runs/4300/attempts/1";
const pendingWithUrl = (ms: number, targetUrl: string | null | undefined) => ({
  state: "pending",
  created_at: new Date(ms).toISOString(),
  ...(targetUrl === undefined ? {} : { target_url: targetUrl }),
});

describe("decideCancelSettle — the run URL identifies the pending", () => {
  test("this run's own URL settles, with no pending-at record", () => {
    expect(
      decideCancelSettle({
        record: reviewingRecord(),
        latest: pendingWithUrl(WRITTEN_MS, CANCEL_RUN_URL),
        pendingAt: undefined,
        runUrl: CANCEL_RUN_URL,
      }),
    ).toEqual({ settle: true, headSha: CANCEL_HEAD });
  });

  test("another run's actions URL never settles, even at this run's created_at", () => {
    expect(
      decideCancelSettle({
        record: reviewingRecord(),
        latest: pendingWithUrl(WRITTEN_MS, OTHER_CANCEL_RUN_URL),
        pendingAt: PENDING_ISO,
        runUrl: CANCEL_RUN_URL,
      }),
    ).toEqual({
      settle: false,
      reason: "the pending status is another run's",
    });
  });

  test("an actions URL settles nothing outside Actions, whatever the created_at", () => {
    expect(
      decideCancelSettle({
        record: reviewingRecord(),
        latest: pendingWithUrl(WRITTEN_MS, CANCEL_RUN_URL),
        pendingAt: PENDING_ISO,
        runUrl: undefined,
      }),
    ).toEqual({
      settle: false,
      reason: "the pending status is another run's",
    });
  });

  // An older CLI posted the pending with no run URL, or with a URL that is not a run's (the PR
  // page of a local post). Those keep the created_at rule.
  test.each([undefined, null, "https://github.com/acme/widgets/pull/7"])(
    "a pending with no run URL (%s) keeps the created_at rule",
    (targetUrl) => {
      expect(
        decideCancelSettle({
          record: reviewingRecord(),
          latest: pendingWithUrl(WRITTEN_MS, targetUrl),
          pendingAt: PENDING_ISO,
          runUrl: CANCEL_RUN_URL,
        }),
      ).toEqual({ settle: true, headSha: CANCEL_HEAD });
      expect(
        decideCancelSettle({
          record: reviewingRecord(),
          latest: pendingWithUrl(WRITTEN_MS + 1_000, targetUrl),
          pendingAt: PENDING_ISO,
          runUrl: CANCEL_RUN_URL,
        }),
      ).toEqual({
        settle: false,
        reason: "the pending status is not this run's",
      });
    },
  );
});

function runCancelSettleIn(options: {
  cliRecord?: object | string;
  statuses?: GhResult;
  // Answers to the head's status reads in order, before `statuses` answers the rest.
  reads?: GhResult[];
  post?: GhResult;
  // The Actions variables, merged over the default env of a run outside Actions.
  env?: Record<string, string>;
  // False when the pending-at record is not written (the pending never landed).
  pendingAtRecord?: boolean;
}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "prhero-cancel-"));
  try {
    if (options.cliRecord !== undefined) {
      // The CLI's record of its own pending, written once the pending landed.
      if (options.pendingAtRecord !== false) {
        writeFileSync(path.join(dir, PENDING_AT_FILE), `${PENDING_ISO}\n`);
      }
      writeFileSync(
        path.join(dir, CLI_RECORD_FILE),
        typeof options.cliRecord === "string"
          ? options.cliRecord
          : JSON.stringify(options.cliRecord),
      );
    }
    const calls: Call[] = [];
    const readAnswers = [...(options.reads ?? [])];
    const sleeps: number[] = [];
    let stdout = "";
    const exitCode = runCancelSettle({
      env: {
        CRYSK_OUTCOME_DIR: dir,
        GITHUB_REPOSITORY: REPO,
        GITHUB_RUN_ID: "4242",
        GITHUB_SERVER_URL: "https://github.com",
        ...options.env,
      },
      gh: (args, stdin) => {
        calls.push({ args: [...args], stdin });
        const endpoint = args.find((arg) => arg.startsWith("repos/")) ?? "";
        if (endpoint.includes("/commits/")) {
          return (
            readAnswers.shift() ??
            options.statuses ??
            fail("gh: status read not answered")
          );
        }
        if (endpoint.includes("/statuses/")) return options.post ?? ok();
        return fail("gh: unexpected call");
      },
      sleep: (ms) => {
        sleeps.push(ms);
      },
      stdout: (text) => {
        stdout += text;
      },
      appendSummary: () => {},
    });
    return { exitCode, stdout, calls, sleeps };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const liveRecordText = JSON.stringify(reviewingRecord());

describe("runCancelSettle — the shell (SB3)", () => {
  test("posts one CRYSK-CANCELLED error on the locked head for this run's pending", () => {
    const run = runCancelSettleIn({
      cliRecord: liveRecordText,
      statuses: statusRows(["pr-hero", "pending", PENDING_ISO]),
    });
    expect(run.exitCode).toBe(0);
    const posts = statusCalls(run.calls);
    expect(posts).toHaveLength(1);
    const post = posts[0];
    expect(post?.args).toContain(`repos/${REPO}/statuses/${CANCEL_HEAD}`);
    expect(post?.args).toContain("state=error");
    expect(post?.args).toContain("context=crysk");
    expect(post?.args).toContain(`description=${CANCELLED_STATUS_DESCRIPTION}`);
    expect(post?.args).toContain(
      "target_url=https://github.com/acme/widgets/actions/runs/4242",
    );
    expect(run.stdout).toContain("the crysk status is now CRYSK-CANCELLED");
  });

  // A pre-#457 half-landed pair: this run's pending on pr-hero stayed behind a later crysk
  // verdict. The verdict stands, so the cancel neither cancels it nor copies it onto pr-hero:
  // the legacy name is never written since #457.
  test("this run's pending pr-hero row behind a later settled crysk row keeps the crysk verdict: no cancel, no pr-hero write", () => {
    const later = new Date(Date.parse(PENDING_ISO) + 60_000).toISOString();
    const run = runCancelSettleIn({
      cliRecord: liveRecordText,
      statuses: statusRows(
        ["pr-hero", "pending", PENDING_ISO, "crysk reviewing", null],
        ["crysk", "success", later, "crysk: no blocking findings", null],
      ),
    });
    expect(run.exitCode).toBe(0);
    expect(statusCalls(run.calls)).toEqual([]);
  });

  test("an unreadable pending-at still exits 0 and writes nothing", () => {
    const dir = mkdtempSync(
      path.join(os.tmpdir(), "prhero-cancel-unreadable-"),
    );
    try {
      writeFileSync(
        path.join(dir, CLI_RECORD_FILE),
        JSON.stringify(reviewingRecord()),
      );
      mkdirSync(path.join(dir, PENDING_AT_FILE));
      const calls: Call[] = [];
      const exitCode = runCancelSettle({
        env: { CRYSK_OUTCOME_DIR: dir, GITHUB_REPOSITORY: REPO },
        gh: (args) => {
          calls.push({ args: [...args], stdin: undefined });
          return statusRows(["pr-hero", "pending", PENDING_ISO]);
        },
        sleep: () => {},
        stdout: () => {},
        appendSummary: () => {},
      });
      expect(exitCode).toBe(0);
      expect(statusCalls(calls)).toHaveLength(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a settled head status gets no write", () => {
    const run = runCancelSettleIn({
      cliRecord: liveRecordText,
      statuses: statusRows(["pr-hero", "success", PENDING_ISO]),
    });
    expect(run.exitCode).toBe(0);
    expect(statusCalls(run.calls)).toHaveLength(0);
    expect(run.stdout).toContain(
      "cancel: nothing to settle (the head's crysk status is not pending)",
    );
  });

  test("a run that took no lock reads no status and writes none", () => {
    const run = runCancelSettleIn({
      cliRecord: { v: 1, outcome: "reviewed" },
    });
    expect(run.exitCode).toBe(0);
    expect(run.calls).toHaveLength(0);
    expect(run.stdout).toContain(
      "cancel: nothing to settle (no review lock in this run)",
    );
  });

  test("no cli.json reads no status and writes none", () => {
    const run = runCancelSettleIn({});
    expect(run.exitCode).toBe(0);
    expect(run.calls).toHaveLength(0);
  });

  test("a failed status read warns and exits 0", () => {
    const run = runCancelSettleIn({
      cliRecord: liveRecordText,
      statuses: fail("gh: network"),
    });
    expect(run.exitCode).toBe(0);
    expect(statusCalls(run.calls)).toHaveLength(0);
    expect(run.stdout).toContain("::warning title=crysk::");
    expect(run.stdout).toContain(
      "could not read the head's status after the cancel",
    );
  });

  test("a failed status write warns and still exits 0", () => {
    const run = runCancelSettleIn({
      cliRecord: liveRecordText,
      statuses: statusRows(["pr-hero", "pending", PENDING_ISO]),
      post: fail("gh: HTTP 500"),
    });
    expect(run.exitCode).toBe(0);
    expect(run.stdout).toContain("::warning title=crysk::");
  });
});

// SB3 follow-up: the settle reads the run URL and the head's status read gets one retry.
describe("runCancelSettle — the run URL and one retry of the status read", () => {
  const IN_ACTIONS = { GITHUB_ACTIONS: "true", GITHUB_RUN_ATTEMPT: "1" };
  const statusReadEndpoint = (call: Call) =>
    call.args.find((arg) => arg.includes("/commits/")) ?? "";
  const reads = (calls: Call[]) =>
    calls.filter((call) => statusReadEndpoint(call) !== "");

  test("the settle's own status names this run's attempt in Actions", () => {
    const run = runCancelSettleIn({
      cliRecord: liveRecordText,
      statuses: statusRows(["pr-hero", "pending", PENDING_ISO]),
      env: IN_ACTIONS,
    });
    expect(statusCalls(run.calls)[0]?.args).toContain(
      `target_url=${CANCEL_RUN_URL}`,
    );
  });

  test("the status read asks for the target_url of each row", () => {
    const run = runCancelSettleIn({
      cliRecord: liveRecordText,
      statuses: statusRows(["pr-hero", "pending", PENDING_ISO]),
    });
    const read = reads(run.calls)[0];
    const jq = read?.args[read.args.indexOf("--jq") + 1] ?? "";
    expect(jq).toContain("target_url");
  });

  test("this run's own pending settles with no pending-at record", () => {
    const run = runCancelSettleIn({
      cliRecord: liveRecordText,
      statuses: statusRows([
        "pr-hero",
        "pending",
        "2026-10-17T10:00:09Z",
        null,
        CANCEL_RUN_URL,
      ]),
      pendingAtRecord: false,
      env: IN_ACTIONS,
    });
    expect(run.exitCode).toBe(0);
    expect(statusCalls(run.calls)).toHaveLength(1);
    expect(run.stdout).toContain("the crysk status is now CRYSK-CANCELLED");
  });

  test("another run's pending with this run's created_at is not settled", () => {
    const run = runCancelSettleIn({
      cliRecord: liveRecordText,
      statuses: statusRows([
        "pr-hero",
        "pending",
        PENDING_ISO,
        null,
        OTHER_CANCEL_RUN_URL,
      ]),
      env: IN_ACTIONS,
    });
    expect(run.exitCode).toBe(0);
    expect(statusCalls(run.calls)).toHaveLength(0);
    expect(run.stdout).toContain(
      "cancel: nothing to settle (the pending status is another run's)",
    );
  });

  test("a status read that fails once is retried after 2 s, and the second read decides", () => {
    const run = runCancelSettleIn({
      cliRecord: liveRecordText,
      reads: [fail("gh: Server Error (HTTP 500)")],
      statuses: statusRows(["pr-hero", "pending", PENDING_ISO]),
    });
    expect(run.exitCode).toBe(0);
    expect(reads(run.calls)).toHaveLength(2);
    expect(run.sleeps).toEqual([2_000]);
    expect(statusCalls(run.calls)).toHaveLength(1);
  });

  test("a status read that fails twice keeps the fallback: no write, and one warning", () => {
    const run = runCancelSettleIn({
      cliRecord: liveRecordText,
      reads: [
        fail("gh: Server Error (HTTP 500)"),
        fail("gh: Server Error (HTTP 500)"),
      ],
    });
    expect(run.exitCode).toBe(0);
    expect(reads(run.calls)).toHaveLength(2);
    expect(run.sleeps).toEqual([2_000]);
    expect(statusCalls(run.calls)).toHaveLength(0);
    expect(
      run.stdout.split("\n").filter((line) => line.startsWith("::warning")),
    ).toHaveLength(1);
  });
});

describe("runPublish — the override read gets one retry", () => {
  const OVERRIDE =
    "pr-hero: overridden by @maintainer — no review on this head";
  const RUN_START = Date.parse("2026-10-17T12:00:00Z");

  test("a head read that fails once and then succeeds honors the override", () => {
    const run = runPublishIn({
      record: record({ head_sha: TRIGGER_HEAD }),
      cliStarted: true,
      cliRecord: {
        ...REVIEWED,
        head_sha: REVIEWED_HEAD,
        unsettled_status: { state: "success", description: "review complete" },
        override_cutoff_ms: RUN_START,
      },
      status: [ok()],
      viewer: ok("pr-hero-bot"),
      list: listing([10, "pr-hero-bot", "Bot", OLDER_MARKER]),
      latestStatusReads: [fail("gh: Server Error (HTTP 500)")],
      latestStatus: ok(
        JSON.stringify([
          "pr-hero",
          "success",
          new Date(RUN_START + 30_000).toISOString(),
          OVERRIDE,
        ]),
      ),
    });
    expect(run.exitCode).toBe(0);
    expect(statusReadEndpoints(run.calls)).toHaveLength(2);
    expect(statusCalls(run.calls)).toEqual([]);
    expect(run.stdout).not.toContain("::warning");
  });
});

describe("runPublish — override notice titles", () => {
  test("a landed override opens its body with a gate-overridden title under the marker", () => {
    const run = runPublishIn({ record: overrideRecord() });
    const body = commentPost(run.calls)?.stdin ?? "";
    expect(body.split("\n")[0]).toBe(
      `<!-- crysk-override head=${SHA} run=4242 attempt=1 -->`,
    );
    expect(body.split("\n")[1]).toBe("");
    expect(body.split("\n")[2]).toBe("## ⚑ Gate overridden by @maintainer");
    expect(body.split("\n")[3]).toBe("");
  });

  test("an override that did not land opens its body with an override-not-applied title", () => {
    const run = runPublishIn({
      record: overrideRecord({ head_sha: undefined }),
    });
    const body = commentPost(run.calls)?.stdin ?? "";
    expect(body.split("\n")[2]).toBe("## ⚠️ Override not applied");
    expect(body.split("\n")[3]).toBe("");
  });
});
