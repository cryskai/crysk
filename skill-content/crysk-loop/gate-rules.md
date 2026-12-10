# Gate rules: carry, hold, override and when to stop reviewing

Read this for a row marked **ask**, when `report.head` differs from `head`, before `/crysk stop`, or when
the fixes themselves keep producing findings.

## What a skipped push does to the gate

A review rule can skip a push: a low-risk or below-threshold delta, `once_per_pr`, `/crysk stop`, the attempt
budget (`ci_max_attempts`) used up, or `manual_only`. The head then inherits the last reviewed verdict:

- A green stays green.
- A red stays red, unless every blocking finding is answered when the push arrives. An answer is your
  `applied` reply to the last review, or a `dismissed` the CI adjudicator upheld. The gate then turns green,
  marked `fixes unverified`. No review checked those fixes, so `applied` must mean you fixed it and ran the
  tests. **Reply first, then push.**
- Under a used-up budget or `manual_only`, where the gate would turn green it holds the head `pending`
  instead (`reason_code=manual_review_hold`). No later push is reviewed on its own, so a person chooses.

`deferred` and `misclassified` never leave the count. They name something real, so the gate stays red until a
fix or an override the user approves.

Size and cost limits are different: they skip the review (`reason_code=review_skipped`). The gate turns red,
or stays absent in advisory mode, where status reads the skip from Crysk's notice on the pull request, which
may come from an earlier push. A forced review bypasses them and spends money, so it is the user's call.

## What to tell the user on an **ask** row

State the gate's situation, what was and was not reviewed (`git diff <report.head>..<head> --stat`), and the
choices, then recommend one of them by "Review or override: pick one" below:

| Situation | Choices |
|---|---|
| `reason_code=review_skipped` | Force a review with `/crysk review`, reduce the pull request, or the user approves an override. For a cost limit, the limit itself is a setting in the Crysk dashboard. |
| `reason_code=manual_review_hold` | `/crysk review` to verify the head, or `/crysk override`, with the user's yes, to merge it unverified. |
| `reason_code=carried_red_all_answered` | `/crysk review` to verify this head, or an override with the user's yes. |
| `reason_code=carried_red_findings_open` | Answer or fix what is open, `/crysk review` to verify this head, or an override with the user's yes. |
| `reason_code=carried_partial_all_answered` | `/crysk review` to retry the partial review, or an override with the user's yes. |
| `reason_code=review_needs_trigger` | `/crysk review`, or an override with the user's yes. |

## Review or override: pick one

A review is not owed on every push: it earns its cost when it can catch something. Recommend one choice and
say why in a sentence; never hand the user both as equals. Read the unreviewed delta
(`git diff <report.head>..<head>`).

Pick a **review** when the delta holds any of these, and name the files:

- new business logic, state or concurrency changes, auth, security or isolation edits, or a non-trivial
  refactor;
- code that no finding asked for;
- a fix whose test you have not seen fail without it.

Pick an **override** when all of these hold:

- the delta only fixes findings the last review raised, each answered `applied`;
- each fix has a test that fails without it: revert the fix, run the test, restore;
- no blocking finding is open, `deferred` or `misclassified`. Those need the user's yes whatever the policy.

Under the repository's loop policy this rule is what you act on, not a suggestion ("Loop policy" in the
playbook). The user's own setting of the policy assumes you pick by it.

## When an override is the right thing to propose

You post `/crysk override` only when the user tells you to for this pull request, or when `crysk status
--json` reports `policy.allows.override` as `true` (the playbook's "Loop policy"); never decide it otherwise.
When the user has not told you to, propose it on an **ask** row only when:

- a `deferred` or `misclassified` finding should merge unfixed;
- a contrived finding survives a rejected or inconclusive adjudication, and you have said why you consider it
  contrived;
- a partial review keeps failing on the same reviewers and their route cannot be fixed;
- the gate holds the head for a manual review and "Review or override: pick one" picks an override.

Do not propose it because reviews ran out while findings are still unanswered: answer them. If the review
itself is broken (every hunter failing, a credential or quota problem), report the failure. An override there
would hide it.

## `/crysk stop`

Post it only when `gate.state` is `success`, and before the push it should cover. It tells admission to skip
automatic reviews, and it stays in force until someone with write access comments `/crysk review` or
`/crysk recheck`. It starts no run and costs nothing. It cannot cancel a review that already started.

**On a red gate, do not post it: tell the user.** A stop turns the next push into a skip, and a skip can turn
a red whose findings you answered yourself into green, with no review having checked the fixes. That decision
is not the author's to take.

After the push, always run `status --wait` and act on what it returns. A skip can leave the head `pending` or
red, so never assume it is green.

Use it to save a review under the playbook's "Save the next review" rule. On platform data, the review after
1 or 2 fixed advisory findings found a new blocker about 9% of the time, against about 39% after fixed
blockers. Those numbers are a guide, to weigh with "Diminishing returns" below. If a later push adds behaviour
while the stop is in force, comment `/crysk review` so it gets read.

## When an unreviewed delta matters

`report.head` differing from `head` means `git diff <report.head>..<head>` was never reviewed, even when
`next_action=done` under a carried green. If that delta is load-bearing (see above), recommend `/crysk review`
to the user and name the changes before calling the pull request ready. If it is not, say the pull request is
ready and mention the unreviewed commits.

## Diminishing returns

Later passes hunt only the push delta. Once the real defects are fixed, hunters scanning a small fix-up commit
can produce increasingly contrived claims. Fixing one just to turn the gate green is worse than a wasted edit:
it creates a push, another review of an even smaller delta, and a spiral of defensive code.

- Never patch code to appease a contrived or over-severe finding.
- If the claim needs an impossible precondition, contradicts an intended invariant or is already guarded,
  answer `dismissed` with cited code and let `/crysk recheck` rule, with no code change and no push.
- If it is true but trivial, pre-existing or inflated to blocking, answer `misclassified` or `deferred`.
- When only such findings remain, stop and list each with one line on why, and tell the user what they
  would need to decide.

## Flawed design

Reaching zero findings through rounds of band-aids is a failure if the design was wrong. Many real findings in a
first review of a new feature are normal. Suspect the design when either signal appears:

1. **Whack-a-mole.** From the second round on, fixing the last round's findings produces new, legitimate blocking
   findings on the same seam, or a finding returns at a higher severity.
2. **A broken assumption.** Two or more findings show that the code's model of an external API, lifecycle,
   concurrency guarantee or module ownership does not hold.

Then:

- Stop the fix-and-push loop before replying or patching. Post no `applied` for fixes that will not be pushed,
  and do not push partial attempts.
- Name the one decision that caused the cluster, and report it to the user with the concrete alternative.
- After the redesign is pushed, if a `/crysk stop` is in force, a `/crysk review` lifts it so the new design gets
  reviewed. Treat that like any forced review: within the limits, and with the user's yes when a limit applies.
