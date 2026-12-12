import { describe, expect, test } from "bun:test";
import { claimFingerprint } from "#pr/preflight";
import {
  droppedStateNote,
  type FreshStateFinding,
  type LiveFinding,
  mergeStateFindings,
  pairBlockingSurvivors,
  parseStateBlock,
  renderStateBlock,
  type StateFinding,
  stateFinding,
} from "#rereview/state";

const HEAD = "8da9fad5bc9f650df38fc8cb0237253d80ff3245";
const BIG_BUDGET = 1_000_000;

function live(
  id: string,
  status: LiveFinding["status"],
  overrides: Partial<Omit<StateFinding, "id">> = {},
): LiveFinding {
  return {
    ...stateFinding({
      id,
      sev: "CRITICAL",
      tier: "blocking",
      channel: "inline",
      locs: ["src/app.ts:10"],
      claim: `claim for ${id}`,
      ...overrides,
    }),
    status,
  };
}

function fresh(
  line: number,
  tier: "blocking" | "advisory",
  over: Partial<FreshStateFinding> = {},
): FreshStateFinding {
  return {
    path: "src/app.ts",
    line,
    proof_refs: [],
    tier,
    severity: tier === "blocking" ? "BLOCKER" : "SUGGESTION",
    claim: `fresh claim at ${line}`,
    channel: "inline",
    ...over,
  };
}

function merge(
  input: Partial<Parameters<typeof mergeStateFindings>[0]> & {
    live: readonly LiveFinding[];
    fresh: readonly FreshStateFinding[];
  },
) {
  return mergeStateFindings({
    headSha: HEAD,
    reviews: 2,
    previous: null,
    stateBudget: BIG_BUDGET,
    ...input,
  });
}

describe("S2 — pairBlockingSurvivors returns survivor-to-row pairs", () => {
  test("a blocking survivor pairs with the row at its spot, one-to-one", () => {
    const pairs = pairBlockingSurvivors(
      [fresh(11, "blocking"), fresh(12, "blocking")],
      [{ tier: "blocking", locs: ["src/app.ts:10"] }],
    );
    expect(pairs).toEqual([{ survivor: 0, row: 0 }]);
  });

  test("an advisory survivor never pairs", () => {
    const pairs = pairBlockingSurvivors(
      [fresh(10, "advisory")],
      [{ tier: "advisory", locs: ["src/app.ts:10"] }],
    );
    expect(pairs).toEqual([]);
  });
});

describe("S2 — a fresh survivor that pairs updates its row in place", () => {
  test("a fresh blocking survivor keeps the prior id and takes the fresh locs and claim", () => {
    const merged = merge({
      live: [live("R001", "carried", { claim: "stale claim" })],
      fresh: [fresh(12, "blocking", { claim: "current claim" })],
    });
    expect(merged.rows.map((r) => r.id)).toEqual(["R001"]);
    expect(merged.rows[0]).toMatchObject({
      id: "R001",
      locs: ["src/app.ts:12"],
      claim: "current claim",
      sev: "BLOCKER",
      tier: "blocking",
      channel: "inline",
      status: "carried",
      c: claimFingerprint("current claim"),
    });
  });

  test("a suppressed prior keeps its sev when a fresh survivor pairs with it", () => {
    const merged = merge({
      live: [live("R001", "suppressed", { sev: "CRITICAL" })],
      fresh: [fresh(10, "blocking", { severity: "WARNING" })],
    });
    expect(merged.rows[0]).toMatchObject({
      id: "R001",
      sev: "CRITICAL",
      tier: "blocking",
      status: "suppressed",
    });
  });
});

// A fresh survivor the materiality gate demoted from blocking.
function demotedFresh(
  line: number,
  over: Partial<FreshStateFinding> = {},
): FreshStateFinding {
  return fresh(line, "advisory", {
    severity: "CRITICAL",
    materiality: { label: "immaterial", reason: "needs a pathological input" },
    ...over,
  });
}

describe("releasedIds — the rows the gate count released are re-tiered advisory", () => {
  test("pairBlockingSurvivors alone never pairs a demoted survivor: the count decides releases", () => {
    expect(
      pairBlockingSurvivors(
        [demotedFresh(10)],
        [{ tier: "blocking", locs: ["src/app.ts:10"] }],
      ),
    ).toEqual([]);
  });

  test("a released row keeps its id, turns advisory, takes the demoted survivor's claim, and hw does not move", () => {
    const merged = merge({
      live: [live("R001", "carried")],
      releasedIds: ["R001"],
      fresh: [demotedFresh(11, { claim: "current claim" })],
    });
    expect(merged.rows.map((r) => [r.id, r.tier, r.claim])).toEqual([
      ["R001", "advisory", "current claim"],
    ]);
    expect(merged.hw).toBe(1);
  });

  test("a released row the posting floor hid still turns advisory and keeps what it said", () => {
    const merged = merge({
      live: [live("R001", "carried", { claim: "said earlier" })],
      releasedIds: ["R001"],
      fresh: [],
    });
    expect(merged.rows.map((r) => [r.id, r.tier, r.claim])).toEqual([
      ["R001", "advisory", "said earlier"],
    ]);
  });

  test("a released suppressed row keeps its sev and turns advisory", () => {
    const merged = merge({
      live: [live("R001", "suppressed", { sev: "BLOCKER" })],
      releasedIds: ["R001"],
      fresh: [demotedFresh(10)],
    });
    expect(merged.rows[0]).toMatchObject({
      id: "R001",
      sev: "BLOCKER",
      tier: "advisory",
      status: "suppressed",
    });
  });

  test("a released id on an unrecoverable row leaves it unrecoverable", () => {
    const merged = merge({
      live: [live("R001", "carried", { tier: "unrecoverable" })],
      releasedIds: ["R001"],
      fresh: [],
    });
    expect(merged.rows.map((r) => [r.id, r.tier])).toEqual([
      ["R001", "unrecoverable"],
    ]);
  });

  test("without releasedIds a demoted survivor leaves the blocking row alone and appends (fail closed)", () => {
    const merged = merge({
      live: [live("R001", "carried")],
      fresh: [demotedFresh(10)],
    });
    expect(merged.rows.map((r) => [r.id, r.tier])).toEqual([
      ["R001", "blocking"],
      ["R002", "advisory"],
    ]);
  });

  test("the release applies to a same-head re-post's earlier rows too", () => {
    const previous = {
      findings: [
        stateFinding({
          id: "R001",
          sev: "CRITICAL",
          tier: "blocking",
          channel: "inline",
          locs: ["src/app.ts:10"],
          claim: "earlier",
        }),
      ],
      hw: 1,
    };
    const merged = merge({
      live: [],
      previous,
      previousHead: HEAD,
      releasedIds: ["R001"],
      fresh: [],
    });
    expect(merged.rows.map((r) => [r.id, r.tier])).toEqual([
      ["R001", "advisory"],
    ]);
  });
});

describe("S2 — an unpaired fresh survivor appends with the next id", () => {
  test("a fresh advisory near a blocking prior appends and the blocking row stays", () => {
    const merged = merge({
      live: [live("R001", "carried")],
      fresh: [fresh(11, "advisory")],
    });
    expect(merged.rows.map((r) => [r.id, r.tier])).toEqual([
      ["R001", "blocking"],
      ["R002", "advisory"],
    ]);
  });

  test("a re-found advisory updates its advisory row in place instead of appending", () => {
    const merged = merge({
      live: [
        live("R001", "carried", {
          tier: "advisory",
          sev: "SUGGESTION",
          locs: ["src/app.ts:11"],
        }),
      ],
      fresh: [fresh(11, "advisory", { claim: "reworded" })],
    });
    expect(merged.rows.map((r) => [r.id, r.tier, r.claim])).toEqual([
      ["R001", "advisory", "reworded"],
    ]);
    expect(merged.hw).toBe(1);
  });

  test("an advisory survivor never takes a blocking row, even with an advisory row beside it", () => {
    const merged = merge({
      live: [
        live("R001", "carried", { locs: ["src/app.ts:11"] }),
        live("R002", "carried", {
          tier: "advisory",
          sev: "SUGGESTION",
          locs: ["src/app.ts:11"],
        }),
      ],
      fresh: [fresh(11, "advisory")],
    });
    expect(merged.rows.map((r) => [r.id, r.tier])).toEqual([
      ["R001", "blocking"],
      ["R002", "advisory"],
    ]);
    expect(merged.rows[0]?.claim).toBe("claim for R001");
  });

  test("a fresh blocking survivor with no prior at its spot appends", () => {
    const merged = merge({
      live: [live("R001", "carried", { locs: ["src/other.ts:1"] })],
      fresh: [fresh(40, "blocking")],
    });
    expect(merged.rows.map((r) => r.id)).toEqual(["R001", "R002"]);
  });
});

describe("S5 — the high-water id mark", () => {
  test("renderStateBlock always writes hw, defaulting to the highest row id", () => {
    const block = renderStateBlock(HEAD, [
      stateFinding({
        id: "R002",
        sev: "BLOCKER",
        tier: "blocking",
        channel: "inline",
        locs: ["a.ts:1"],
        claim: "x",
      }),
    ]);
    expect(block).toContain('"hw":2');
    expect(parseStateBlock(block)?.hw).toBe(2);
  });

  test("an explicit hw is written and read back", () => {
    const block = renderStateBlock(HEAD, [], undefined, 7);
    expect(parseStateBlock(block)?.hw).toBe(7);
    expect(parseStateBlock(block)?.findings).toEqual([]);
  });

  test("a block without hw still parses, and hw falls back to the highest row id", () => {
    const body =
      `<!-- pr-hero-state v=1 head=${HEAD} -->\n` +
      '<!-- {"findings":[{"id":"R001","sev":"BLOCKER","tier":"blocking",' +
      '"channel":"inline","locs":["a.ts:1"],"c":"aaaaaaaaaaaa","claim":"old"},' +
      '{"id":"R004","sev":"WARNING","tier":"advisory","channel":"inline",' +
      '"locs":["a.ts:2"],"c":"aaaaaaaaaaaa","claim":"newer"}]} -->';
    const parsed = parseStateBlock(body);
    expect(parsed?.findings.length).toBe(2);
    expect(parsed?.hw).toBe(4);
  });

  test("a block with no rows and no hw falls back to zero", () => {
    const body = `<!-- pr-hero-state v=1 head=${HEAD} -->\n<!-- {"findings":[]} -->`;
    expect(parseStateBlock(body)?.hw).toBe(0);
  });

  test("a malformed hw is rejected the way other malformed fields are", () => {
    for (const bad of ['"3"', "-1", "1.5", "null"]) {
      const body =
        `<!-- pr-hero-state v=1 head=${HEAD} -->\n` +
        `<!-- {"findings":[],"hw":${bad}} -->`;
      expect(parseStateBlock(body)).toBeNull();
    }
  });

  test("an id this run retired is never reissued, even with no earlier state block", () => {
    // Review 2: no state block yet; R003 was verified gone in this run, so live holds R001-R002.
    const merged = merge({
      live: [
        live("R001", "carried", { locs: ["src/a.ts:1"] }),
        live("R002", "carried", { locs: ["src/b.ts:1"] }),
      ],
      previous: null,
      retiredIds: ["R003"],
      fresh: [fresh(40, "blocking")],
    });
    expect(merged.rows.map((r) => r.id)).toEqual(["R001", "R002", "R004"]);
    expect(merged.hw).toBe(4);
  });

  test("a retired max id is never reused, even when its row is gone", () => {
    const previous: StateFinding[] = [
      stateFinding({
        id: "R001",
        sev: "WARNING",
        tier: "advisory",
        channel: "inline",
        locs: ["a.ts:1"],
        claim: "kept",
      }),
    ];
    const merged = merge({
      live: [live("R001", "carried", { tier: "advisory", sev: "WARNING" })],
      previous: { findings: previous, hw: 5 },
      fresh: [fresh(40, "blocking")],
    });
    expect(merged.rows.map((r) => r.id)).toEqual(["R001", "R006"]);
    expect(merged.hw).toBe(6);
  });

  test("the new id clears a retired row that the live set no longer holds", () => {
    const merged = merge({
      live: [],
      previous: {
        findings: [
          stateFinding({
            id: "R003",
            sev: "WARNING",
            tier: "advisory",
            channel: "inline",
            locs: ["a.ts:1"],
            claim: "retired",
          }),
        ],
        hw: 3,
      },
      fresh: [fresh(40, "blocking")],
    });
    expect(merged.rows.map((r) => r.id)).toEqual(["R004"]);
  });
});

describe("S6 — the cap evicts only prior advisory rows", () => {
  test("unconfirmed advisory priors go first, then carried, and the fresh row stays", () => {
    const rows = [
      live("R001", "unconfirmed", { tier: "advisory", sev: "WARNING" }),
      live("R002", "carried", { tier: "advisory", sev: "WARNING" }),
      live("R003", "carried"),
    ];
    const withFresh = merge({
      live: rows,
      fresh: [fresh(40, "blocking")],
    });
    const newRow = withFresh.rows.find((r) => r.id === "R004");
    expect(newRow).toBeDefined();

    // A budget that fits exactly R003 and the fresh R004: both advisory
    // priors must go, unconfirmed first, and the blocking row is kept.
    const budget = renderStateBlock(
      HEAD,
      [rows[2] as LiveFinding, newRow as LiveFinding],
      2,
      4,
    ).length;
    const capped = merge({
      live: rows,
      fresh: [fresh(40, "blocking")],
      stateBudget: budget,
    });
    expect(capped.rows.map((r) => r.id)).toEqual(["R003", "R004"]);
    expect(capped.dropped).toBe(2);
  });

  test("with a budget that fits one advisory prior, the carried one survives", () => {
    const rows = [
      live("R001", "unconfirmed", { tier: "advisory", sev: "WARNING" }),
      live("R002", "carried", { tier: "advisory", sev: "WARNING" }),
    ];
    const budget = renderStateBlock(
      HEAD,
      [rows[1] as LiveFinding],
      2,
      2,
    ).length;
    const capped = merge({ live: rows, fresh: [], stateBudget: budget });
    expect(capped.rows.map((r) => r.id)).toEqual(["R002"]);
    expect(capped.dropped).toBe(1);
  });

  test("blocking priors and fresh rows are kept even over budget", () => {
    const merged = merge({
      live: [live("R001", "carried"), live("R002", "unconfirmed")],
      fresh: [fresh(40, "blocking")],
      stateBudget: 10,
    });
    expect(merged.rows.map((r) => r.id)).toEqual(["R001", "R002", "R003"]);
    expect(merged.dropped).toBe(0);
  });

  test("suppressed and deferred advisory rows are never evicted", () => {
    const merged = merge({
      live: [
        live("R001", "suppressed", { tier: "advisory", sev: "WARNING" }),
        live("R002", "deferred", { tier: "advisory", sev: "WARNING" }),
      ],
      fresh: [],
      stateBudget: 10,
    });
    expect(merged.rows.map((r) => r.id)).toEqual(["R001", "R002"]);
    expect(merged.dropped).toBe(0);
  });
});

describe("S6 — the dropped note names the identities dropped from the state", () => {
  test("nothing is said when nothing was dropped", () => {
    expect(droppedStateNote(0)).toBe("");
  });

  test("one line that counts the dropped identities", () => {
    const note = droppedStateNote(3);
    expect(note).toContain("3 finding identities");
    expect(note.split("\n").filter((l) => l.length > 0).length).toBe(1);
  });
});

describe("S7 — the merge is pure and deterministic", () => {
  test("identical inputs produce identical rows, hw and dropped count", () => {
    const input = {
      live: [
        live("R001", "carried"),
        live("R002", "unconfirmed", { tier: "advisory", sev: "WARNING" }),
      ],
      fresh: [fresh(12, "blocking"), fresh(40, "advisory")],
      previous: null,
      stateBudget: 400,
    };
    expect(merge(input)).toEqual(merge(input));
    const a = renderStateBlock(HEAD, merge(input).rows, 2, merge(input).hw);
    const b = renderStateBlock(HEAD, merge(input).rows, 2, merge(input).hw);
    expect(a).toBe(b);
  });
});

describe("S1 — a tighter PATCH-sized budget re-merges with the same ids and hw", () => {
  const priors = [
    live("R001", "carried", { claim: "stale claim" }),
    live("R002", "carried", {
      tier: "advisory",
      sev: "SUGGESTION",
      locs: ["src/other.ts:3"],
      claim: "advisory prior",
    }),
  ];
  const survivors = [fresh(12, "blocking", { claim: "current claim" })];

  test("a budget too small for the advisory prior evicts it and keeps the blocking row", () => {
    const wide = merge({ live: priors, fresh: survivors });
    const tight = merge({ live: priors, fresh: survivors, stateBudget: 0 });
    expect(wide.rows.map((r) => r.id)).toEqual(["R001", "R002"]);
    expect(tight.rows.map((r) => r.id)).toEqual(["R001"]);
    expect(tight.rows[0]).toMatchObject({
      id: "R001",
      tier: "blocking",
      locs: ["src/app.ts:12"],
      claim: "current claim",
    });
    expect(tight.dropped).toBe(1);
    expect(tight.hw).toBe(wide.hw);
  });

  test("kept rows carry the same ids and hw as the first merge", () => {
    const first = merge({ live: priors, fresh: survivors });
    const second = merge({ live: priors, fresh: survivors, stateBudget: 0 });
    const firstById = new Map(first.rows.map((r) => [r.id, r]));
    for (const row of second.rows) {
      expect(firstById.get(row.id)).toMatchObject({
        id: row.id,
        locs: row.locs,
        claim: row.claim,
      });
    }
    expect(second.hw).toBe(first.hw);
  });
});

describe("S2 — a same-head re-post re-pairs its earlier rows", () => {
  const OTHER_HEAD = "1".repeat(40);
  const survivor = () => [fresh(30, "blocking", { claim: "same claim" })];
  const first = merge({ live: [], fresh: survivor(), previous: null });

  test("(a) merging twice at the same head gives the same rows and hw", () => {
    const second = merge({
      live: [],
      fresh: survivor(),
      previous: { findings: first.rows, hw: first.hw },
      previousHead: HEAD,
    });
    expect(first.rows.map((r) => r.id)).toEqual(["R001"]);
    expect(second.rows).toEqual(first.rows);
    expect(second.hw).toBe(first.hw);
  });

  test("(b) a different previous head merges exactly as when no head is given", () => {
    const previous = { findings: first.rows, hw: first.hw };
    const different = merge({
      live: [],
      fresh: survivor(),
      previous,
      previousHead: OTHER_HEAD,
    });
    const absent = merge({ live: [], fresh: survivor(), previous });
    expect(different).toEqual(absent);
    expect(different.rows.map((r) => r.id)).toEqual(["R002"]);
    expect(different.hw).toBe(2);
  });

  test("(c) a same-head previous row the fresh set no longer holds is kept", () => {
    const prior = stateFinding({
      id: "R001",
      sev: "CRITICAL",
      tier: "blocking",
      channel: "inline",
      locs: ["src/app.ts:10"],
      claim: "gone now",
    });
    const merged = merge({
      live: [],
      fresh: [],
      previous: { findings: [prior], hw: 1 },
      previousHead: HEAD,
    });
    expect(merged.rows.map((r) => r.id)).toEqual(["R001"]);
    expect(merged.rows[0]).toMatchObject({
      id: "R001",
      claim: "gone now",
      status: "unconfirmed",
    });
    expect(merged.hw).toBe(1);
  });
});

describe("mergeStateFindings freshIds", () => {
  const merge = (input: Partial<Parameters<typeof mergeStateFindings>[0]>) =>
    mergeStateFindings({
      headSha: HEAD,
      reviews: 2,
      live: [],
      previous: null,
      fresh: [],
      stateBudget: BIG_BUDGET,
      ...input,
    });

  test("a new finding gets the id it was appended with", () => {
    const merged = merge({
      fresh: [fresh(10, "blocking"), fresh(20, "advisory")],
    });
    expect(merged.freshIds).toEqual(["R001", "R002"]);
  });

  test("a finding found again keeps the earlier id", () => {
    const merged = merge({
      live: [live("R007", "carried", { locs: ["src/app.ts:10"] })],
      previous: { findings: [], hw: 7 },
      fresh: [fresh(10, "blocking"), fresh(99, "blocking")],
    });
    expect(merged.freshIds).toEqual(["R007", "R008"]);
  });

  test("no fresh findings means no ids", () => {
    expect(merge({}).freshIds).toEqual([]);
  });
});

// Rows were dropped by their full size and shortened afterwards, so a finding could be lost although
// the shorter rows had room for it.
describe("over the budget, claims shorten before any row is dropped", () => {
  const long = (name: string) => `${name} ${"x".repeat(900)}`;
  const prior = (id: string, channel: "inline" | "outside") =>
    live(id, "carried", {
      tier: "advisory",
      sev: "WARNING",
      channel,
      claim: long(id),
    });

  test.each([
    { budget: 4000, inline: true, outside: false, dropped: 0 },
    { budget: 2400, inline: true, outside: true, dropped: 0 },
    { budget: 1600, inline: true, outside: true, dropped: 1 },
  ])(
    "budget $budget: inline shortened $inline, outside shortened $outside, dropped $dropped",
    ({ budget, inline, outside, dropped }) => {
      const merged = merge({
        live: [
          prior("R001", "outside"),
          prior("R002", "outside"),
          prior("R003", "inline"),
          prior("R004", "inline"),
          prior("R005", "inline"),
          prior("R006", "inline"),
        ],
        fresh: [],
        stateBudget: budget,
      });
      expect(merged.dropped).toBe(dropped);
      expect(merged.rows).toHaveLength(6 - dropped);
      for (const row of merged.rows) {
        const shortened = row.claim.length === 160;
        expect(shortened).toBe(row.channel === "inline" ? inline : outside);
      }
    },
  );
});
