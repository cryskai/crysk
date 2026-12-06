// Which state row owns each posted finding thread, and which row each finding of
// this run will hold. The post plan reads both so a finding never keeps a thread
// that belongs to another finding (#597, #574).
//
// WHY the poster needs this: the matcher in pr/inline.ts keeps a finding on any
// earlier comment of another head within the line window, on position alone.
// Every reader (crysk status, triage reply, the gate) binds a thread to a row
// through bindPriorsToPosted instead. When a NEW finding sits near the thread of
// a different, still-live finding, the poster gave it that thread while the
// readers gave the thread back to its own row: the new finding had no comment
// and no reply could clear it. The same happened with the outdated thread of a
// finding an earlier review had verified gone. Both are answered here with the
// readers' own binding and the state merge's own pairing, so the poster and the
// readers cannot disagree by construction.
//
// Pure: no I/O.

import type { PrHeroFindingRef } from "#compare/compare";
import {
  bindPriorsToPosted,
  type PostedForPrior,
  type RereviewProvenance,
} from "#rereview/prepare";
import { type ParsedStateBlock, pairFreshWithRows } from "#rereview/state";
import type { Finding } from "#review/findings";
import type { ThreadOwners } from "./inline";

export function threadOwners(input: {
  rereview: RereviewProvenance;
  // Every prior this run classified, live or retired, with the locs it was
  // read at: the verified-gone collapse binds its threads through the same list.
  rereviewPriors: readonly {
    id: string;
    claim: string;
    locs: readonly string[];
  }[];
  previousState: ParsedStateBlock | null;
  headSha: string;
  // This run's findings, each at the line it posts at, aligned by index with
  // `findings` (the same alignment the state merge reads).
  refs: readonly PrHeroFindingRef[];
  findings: readonly Finding[];
  posted: readonly PostedForPrior[];
}): ThreadOwners {
  const { rereview } = input;
  const retired = new Set([
    ...(rereview.resolved_ids ?? []),
    ...(rereview.worsened ?? []).map((w) => w.priorId),
  ]);
  // The merge's own pairing, over the same inputs it gets at post time. One
  // known gap: the merge leaves out findings below post_min_severity, which are
  // only known once the plan exists. Only advisory findings can be hidden, so
  // the two differ at most on which advisory finding takes an advisory row.
  const { rows, rowOfSurvivor } = pairFreshWithRows({
    headSha: input.headSha,
    live: rereview.live,
    previous: input.previousState,
    previousHead: input.previousState?.headSha ?? null,
    retiredIds: [...retired],
    ...(rereview.materiality_released_ids === undefined
      ? {}
      : { releasedIds: rereview.materiality_released_ids }),
    fresh: input.findings.map((finding, i) => ({
      ...finding,
      line: input.refs[i]?.line ?? finding.line,
    })),
  });
  const findingRow = new Map<string, string>();
  for (const [s, rowIndex] of rowOfSurvivor) {
    const id = input.refs[s]?.id;
    const row = rows[rowIndex];
    if (id !== undefined && row !== undefined) findingRow.set(id, row.id);
  }
  // A retired row still owns its thread. A verified-gone one is about to be
  // answered as gone by the collapse loop, so no finding may take it over. A
  // worsened one is replaced by a new row for the finding that returned it, so
  // that finding gets a new thread for its new row, which is the row every
  // reader will bind. Left out, a retired row's thread could also be bound by
  // a nearby live row and handed to that row's finding.
  const owners = [
    ...rows,
    ...input.rereviewPriors.filter((prior) => retired.has(prior.id)),
  ];
  const commentRow = new Map<number, string>();
  for (const [rowId, comment] of bindPriorsToPosted(owners, input.posted)) {
    commentRow.set(comment.id, rowId);
  }
  return { commentRow, findingRow };
}
