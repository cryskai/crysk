# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Security

- **Claude agents can only read the repository under review.** They ran in a mode that allowed their read tools on any path, so an agent could open files anywhere on the machine, and some searched the home folder for installed packages. They can now read the reviewed tree and, for the finding check, the library source Crysk downloaded for it. Links that lead out of the tree are refused too. One gap remains: the codegraph tool can still query another repository on the same machine that has its own codegraph index.

## [0.14.0] - 2027-01-01

### Added

- **`check_findings`: one check of every finding, in the refuter's place.** Off by default, and only on the `claude` profile. A Sonnet session reads the change and every finding about to post, and answers whether it is true, whether the change caused it and how much it matters. Minor and pre-existing findings are listed in the summary instead of getting a comment. A severe finding is never removed: one the check cannot confirm posts as advisory, with the reason. See [The finding check](docs/configuration.md#the-finding-check).
- **`check_suspicions`: what the hunter suspected and could not settle is checked too.** Off by default, and it needs `check_findings`. The check reads the published source of the libraries a suspicion names, downloaded at the pinned version and never run. Only confirmed suspicions are posted, always as advisory. Library names are sent to the public registries. See [Suspicions](docs/configuration.md#suspicions).
- **`check_libraries`: the finding check reads the libraries it has to know.** Off by default, and it needs `check_findings`. When a claim depends on what a dependency does, the check names it, Crysk downloads its published source at the pinned version and asks again about that claim only. Nothing is installed or run. Library names are sent to the public registries and GitHub. See [Library source for the check](docs/configuration.md#library-source-for-the-check).
- **`second_hunter`: two hunters on different models.** Off by default, and only on the `claude` profile. A Sonnet hunter with its own instructions reads the change as a whole beside the general Opus one, and large changes are no longer split between sessions. See [The second hunter](docs/configuration.md#the-second-hunter).

### Changed

- **The `openai` profile's general hunter runs on `gpt-6.3-astra` at `medium`.** It ran on `gpt-6.2-sol` at `high`. Astra's list price is four times Sol's per token. The other roles stay as they are. To keep the previous model, set `models` in your person config to `{"hunter.general": [{"model": "opencode:openai/gpt-6.2-sol", "effort": "high"}]}`.

### Fixed

- **A review with many findings no longer fails to post.** All the comments went to GitHub in one request, which GitHub cuts off at about 10 seconds, so a review with around 40 findings or more could end as an error with nothing on the pull request. Crysk now posts them in groups of 20. When GitHub fails or asks to slow down, Crysk waits, reads what is already on the pull request and sends only the rest. What still cannot be posted is listed in the summary.
- **A summary with many inline findings stays within GitHub's comment limit.** From about 60 findings the summary could pass 65,536 characters, which GitHub refuses. The hidden state block now shortens the text of advisory findings, first the ones whose own comment carries the full text. None of the review's findings is dropped, and blocking findings keep their full text, so a review with that many blocking findings can still be too long.
- **A finding GitHub did not take as a comment is recorded as having none.** It is listed in the summary, but the state block still said it had a comment.
- **A GitHub outage or rate limit while posting is now named.** The notice said `CRYSK-UNCLASSIFIED`; it now says `CRYSK-GITHUB-UNAVAILABLE` with the HTTP status, or the code for a refused token or permission.
- **`npx crysk` works when npm skips install scripts.** npm 12 skips them unless a package is allowed, which leaves the bundled Bun as a stub that cannot run. Since `npx` puts that stub first on `PATH`, Crysk ended with `no working Bun` even on a machine with Bun installed. It now uses the Bun binary npm already downloaded, and otherwise tries every `bun` on `PATH` instead of only the first.

## [0.13.4] - 2026-12-10

### Added

- **The Crysk dashboard can let the review-loop agent override or force a review without asking.** On a platform repository, `crysk status --json` now reports the repository's loop policy in `policy`, with `policy.allows.override` and `policy.allows.review` computed for the current head, and the `crysk-loop` playbook acts on a row it would otherwise ask about when one of them is `true`. Only a closed list of situations qualifies: an override needs every live blocking finding fixed or its dismissal upheld by the CI adjudicator, and a size or cost limit, an unfixed `deferred` or `misclassified` finding, or a review that keeps failing still goes to the user. An override the agent posts this way carries a second line naming the policy. Repositories without a policy, and summaries written before this version, keep today's behaviour: the agent asks. See [Loop policy](docs/github-actions.md#pr-comment-commands).

### Changed

- **The `crysk-loop` playbook picks one of review or override on a held pull request, and says why.** It asks for a review when the change since the last review holds new logic, state, concurrency, auth or security code, a non-trivial refactor, code no finding asked for, or a fix whose test it has not seen fail. It recommends an override only when the change just fixes the last review's findings, each fix has a test that fails without it, and nothing blocking, `deferred` or `misclassified` is open.
- **The agent may post `/crysk override` when the user tells it to for that pull request.** It still never decides one alone, outside a dashboard loop policy that allows it.
- **The loop's goal is a green pull request:** the `crysk` gate and every other check passing. It now runs `gh pr checks` before closing, fixes a failing check and loops, or stops and reports a check that fails for a reason outside the pull request. A fix no longer needs a new test that fails without it; running the existing tests stays.
- **`crysk-pr` no longer runs a detection script** to decide whether a repository uses Crysk.

## [0.13.3] - 2026-12-07

### Changed

- **A review moves to your other Claude credential when the first runs out of quota.** With both a subscription and an API key listed in `credentials.claude` (the default order lists both), a step that fails because the subscription reached its usage limit runs again on the key, and the rest of the review runs on the key too. The order also works the other way: `["api_key", "subscription"]` moves to the subscription when the key has no credit left. **This is a billing change** for anyone holding both secrets: a review that used to stop at the subscription's limit now finishes on the key, billed per token. In CI it moves to the key only when the pull request is within the size limits (`4000` lines and `50` files unless set) and the Crysk platform's dollar limits that a review started on the key would have had; a `/crysk review` comment clears them as it clears them for the review itself. A rejected key or token never moves it, an unlisted credential is never used, and `["subscription"]` turns the move off. A `::warning::` names the step that moved, and the run report sends the new `credential_fallback` field, so a review that finished on the key does not pause the repository's automatic reviews. When a role lists several Claude models, a spent quota now skips the other Claude models instead of trying each one on the same exhausted account. See [When the credential runs out](docs/configuration.md#when-the-credential-runs-out).

## [0.13.2] - 2026-12-06

### Changed

- **A large diff is now reviewed in parts.** Above 10 changed files or 800 changed lines, the diff is split into groups by module, with a test kept next to the source file it covers, and the general hunter runs once per group. One hunter given a whole large pull request read only a small part of it: on 15 large merged pull requests, the split version re-found about 50% more of the findings authors had applied (22.5 of 58 against 15, over two runs), with no change on BLOCKER and CRITICAL findings, more NIT-level findings, and about twice the model cost on those pull requests. Smaller diffs are unchanged. `CRYSK_HUNTER_BATCH_FILES` and `CRYSK_HUNTER_BATCH_LINES` set the limits; `0` turns a limit off, and both at `0` restore one hunter. The progress panel shows the hunter as running until its last part finishes, and the platform report counts every part under that hunter.

- **Releases are no longer copied to `juanmaagd/pr-hero`.** The mirror stays at v0.13.0. A workflow that still says `uses: juanmaagd/pr-hero@v0`, a binary from before the move to `cryskai/crysk` that never upgraded, and the old install URL keep working but stay on v0.13.0. To keep getting updates, change the workflow to `uses: cryskai/crysk@v0`; a binary that upgrades to v0.13.0 reads later upgrades from `cryskai/crysk` on its own.

### Fixed

- **Commit subjects no longer reach the review steps** (#609). The Claude CLI adds the branch and recent commit subjects to every session it starts in a git repository, outside the engine's tagged data blocks, so author-written text reached every hunter and the refuter. In a benchmark run a hunter dismissed a real stub because a commit subject called it intended. The engine now turns that snapshot off for every step.
- **`crysk status --wait` no longer stops while a requested review is starting** (item 6 of #574). With the automatic review budget used up, a push and a `/crysk review` sent together start two runs: the push's run writes the gate's "waiting for a manual review" status, and when it lands after the command, `--wait` took it as the answer and returned `override-or-fix` while the requested review was still starting. A manual-review hold no longer counts as an answer to a `/crysk review`, `/crysk review --full` or `/crysk recheck` comment, so `--wait` keeps waiting for that review, still for at most the 3-minute startup window after the comment.
- **A triage reply names the finding it answers** (item 4 of #574). GitHub lists each reply on its own in the conversation and collapses a resolved or outdated thread, so a reply in a finding's thread read as answering nothing. `crysk triage reply` now adds a line under the badge, `Finding R001 · \`path:line\``, and on a review thread a link to the finding's comment when the pull request's web address can be read. A reply to a finding listed only in the summary already named its row. The marker is still the reply's first line.
- **A new finding no longer takes over another finding's thread on a re-review** (#597, and items 1 to 3 of #574). A finding with a new claim was kept on any earlier comment from another head within 5 lines, so a different defect next to a still-live finding's thread, or next to the outdated thread of a finding an earlier review had verified gone, got no comment of its own. The summary linked it to the other thread, a claim update was posted there, and `crysk status` and `crysk triage reply` showed it with no comment (`comment_id: null`), so a blocking one could leave the gate red with nothing to reply to. An earlier thread now goes only to a finding that takes over that thread's state row, the same binding `crysk status` reads, and any other finding posts in its own thread. A finding keeps the nearest earlier thread as before when that thread carries its own unchanged claim, and every finding matches as before on a first review or when the re-review's summary is gone. A finding that returns a suppressed finding at a higher severity already took a new state row; it now also gets its own thread for that row instead of reusing the suppressed finding's thread. The 422 recovery and the `post --from --dry-run` preview decide the same way. Two limits remain. A different defect that the re-review pairs with the old finding's state row, within 5 lines of it, still takes that row and its thread (#598). And a state row follows renames but not line shifts, so the same defect found again with new wording more than 5 lines from its row already got a new row; it now also gets its own thread, a visible duplicate, where before it sat on the old thread with no comment of its own in `crysk status`.

## [0.13.1] - 2026-12-05

### Changed

- **The supported OpenCode is now 1.19.6, with `@opencode-ai/sdk` 1.19.6.** The pin was OpenCode 1.18.30 with SDK 1.18.25. A local OpenCode other than 1.19.6 is now refused: install OpenCode 1.19.6 (`curl -fsSL https://opencode.ai/install | bash -s -- --version 1.19.6`) and run `crysk upgrade` to move the SDK. CI installs both automatically. The HTTP contract Crysk consumes is unchanged: the 1.19.6 server's consumed-contract digest equals 1.18.30's.
- **The CI outcome names a fix for the OpenCode cause every hunter shares.** When every hunter fails for the same OpenCode cause (the server stopped responding, the server exited, the provider kept retrying, or the provider sent no content), `CRYSK-HUNTERS-FAILED` now gives the fix for that cause instead of the fixed "Re-run the failed jobs". The cause is a new optional `opencode_cause` field in each `hunter_failures` entry of the CLI record; a record without it, a mix of causes, or a Claude route renders exactly as before, and a value the reader does not know is dropped, not refused.

### Fixed

- **A review on an OpenCode route no longer hangs when the server starts its first session** (#617, #618). With an empty OpenCode config directory, or a reviewed repository that has its own `.opencode/`, OpenCode installs `@opencode-ai/plugin` in-process on the first session. On 1.18.30 that install never finished: the server stopped answering HTTP and every hunter went silent until the budget ran out. The server now starts with a pre-installed config, so that install never runs, and it ignores the reviewed repository's own OpenCode configuration (`OPENCODE_DISABLE_PROJECT_CONFIG=1`): its `.opencode/` directory, `opencode.json` and the `AGENTS.md`/`CLAUDE.md` instructions OpenCode would otherwise load. A reviewed repository no longer configures the process that holds the review's credential, as on the Claude route.
- **A failed OpenCode step now says why.** When a hunter's OpenCode attempt ends with nothing, its reason names the cause instead of the same "provider stream delivered no content" line for all of them: the server stopped responding (`/session/status` or the health check never answered, including a session that fails qualification), the server process exited, the provider kept retrying (with its own message), or the provider stayed quiet. The reason shows in the terminal progress and in the failure detail the CI record carries for each hunter. The server now runs with `--print-logs --log-level INFO`, and the failed attempt's log keeps the tail of the server's own log under `--- opencode server log (tail) ---`. Retries, outcome kinds and failure classification are unchanged.

## [0.13.0] - 2026-12-01

### Changed

- **One general hunter replaces the four default hunters.** A review now runs one hunter, `general` (`prompts/default/deep-review-general.md`), instead of the logic, reliability, resilience and security hunters. It sweeps every hunk for defects of any kind and follows each changed value to its callers, consumers and the equivalent existing code. Measured on the 50 pull requests of the Martian benchmark with the shipped prompt and the refuter change below, it trades recall for precision and cost: 42 of 66 high and critical defects against 49 for the four hunters, precision 49% against 34%, F1 46% against 42%, $0.47 against $1.45 a review at list prices (about 3 times cheaper), and 1.4 against 3.3 minutes per review (median). Dedupe, the refuter, consolidation, the materiality judge and the tiers are unchanged. On the `claude` profile it runs `claude:opus-latest` at `high`, the route it was measured on; on the `openai` profile it runs `opencode:openai/gpt-6.2-sol` at `high`, a choice made without a measurement, since no OpenAI run of it has been measured. A hunter added with `CRYSK_EXTRA_HUNTERS` keeps the profile's hunter route (Sonnet at `xhigh`, Terra at `xhigh`). The four old prompts are no longer shipped. Nothing you already have stops working: a `models.hunter.logic`, `hunter.reliability`, `hunter.resilience` or `hunter.security` role, and a leftover `deep-review-logic.md`, `deep-review-reliability.md`, `deep-review-resilience.md` or `deep-review-security.md` in a custom `agents_dir`, are accepted and ignored with one warning each, ending `is ignored: the general hunter replaced the logic, reliability, resilience and security hunters`. Set the general hunter's model with `models.hunter.general`. A custom `agents_dir` copied from an older default, with no `deep-review-general.md`, keeps working: the general hunter runs the bundled prompt, the directory's other prompts are used as before, and one warning says how to use your own (`<dir> has no deep-review-general.md: the general hunter runs the bundled prompt. ...`). To keep one of the old hunters, keep your own copy of its prompt in a custom `agents_dir` and name it with `CRYSK_EXTRA_HUNTERS=logic:deep-review-logic.md`. `crysk doctor` now probes the general hunter's route instead of the reliability hunter's.
- **Deterministic severe findings skip the refuter.** A `BLOCKER` or `CRITICAL` finding is no longer sent to the refuter when it and every duplicate merged into it have `evidence_class: "deterministic"`: it keeps `refuter_verdict: "not_submitted"` and is `blocking` on the hunter's evidence, also on a run the pipeline ceiling cut short. Across seven Martian benchmark arms the refuter changed the outcome of 3 of 146 such findings and none of the three correctly, while its correct refutations were all of inferential findings, which are still checked. This removes about half of the refuter steps, roughly 13% of a review's cost. The bundled hunter prompt now says that a `deterministic` severe finding blocks on its evidence alone, and the refuter prompt says which findings reach it. On a re-review, such a finding re-found as pre-existing releases the earlier blocking finding at its spot, as a refuter-checked one did. On a run the pipeline ceiling cut short, such a finding now keeps `blocking` even though neither the refuter nor the materiality judge ran on it; before, it was demoted to advisory.
- **The `openai` profile's refuter runs on `gpt-6.2-sol`.** It ran on `gpt-6.1-sol`, which GPT-6.2 Sol replaces. The other roles already run the newest Terra and Luna. To keep the previous model, set `models.refuter` to `opencode:openai/gpt-6.1-sol`.

### Fixed

- **Dedupe no longer merges two different findings from the same hunter.** Its second pass merges drafts that sit close together in one file and describe overlapping problems. It exists to merge one defect reported by several hunters, but it also merged one hunter's own distinct findings, and the merged one was not posted. With one general hunter this happened 3 times on the 50 pull requests of the Martian benchmark, all wrongly, and 2 of them lost a known bug. The second pass now merges a draft only into one from a different hunter. Two drafts with the same `dedupe_key` are still merged, from any hunter.
- **A review whose hunters start in parallel is no longer rejected for a missing executable hash.** Each attempt re-read the claude binary (about 274 MB) to record its hash under a 100 ms limit, and when several hunters started together some lost that race, recorded no hash, and the run was rejected as an executable identity mismatch. Attempts now record the hash the executable check already verified, so nothing is read again.

## [0.12.0] - 2026-11-22

### Changed

- **An `applied` triage reply must say what the fix swept.** `crysk triage reply --tag applied` now refuses, and posts nothing, unless the reasoning contains a line like `Class: <the rule the finding broke>. Swept <N> sites, fixed <M>.` (or, when the pull request's diff could not be read, `Class: <the rule>. Not swept: <why>.`) Most findings after the first review are bugs the previous round's fix wrote at another site of the same class, and the loop playbook asked for this sweep without anything checking it. The playbook now lists the sweep steps in place instead of only pointing at a companion file.

### Fixed

- **Two different defects on the same lines are no longer merged into one finding.** The hunters write every claim as Fact, Trigger and Consequence, so two defects that quote the same code shared most of their words and the duplicate filter kept only one of them. A real defect could disappear inside a finding about something else, and when the refuter rejected that other finding, both were gone. Claims are now compared on their consequence, and two claims whose consequence is too short to tell defects apart are never merged. On a 50-pull-request benchmark this kept 10 of the 14 defects that had been merged away; findings written without the three links are compared as before. Some duplicates now reach the consolidation step as two findings, where they are merged.
- **The consolidation step no longer drops a defect when its plan lists a finding twice.** If the model listed a blocking finding both in its own group and in another defect's group, the engine's repair rules moved the other group under the blocking finding and discarded it, together with its claim. Each finding now stays in the group it leads, and the other defect is posted.
- **The consolidation step no longer drops a defect it filed under another finding.** When the model wrote a second group under a finding that already had one, but that group described a defect of its own, the engine folded it into the first group and its description was posted nowhere. That group is now led by its own finding and posted.

## [0.11.0] - 2026-11-22

### Security

- **Crysk's marker comments are now read only from trusted authors.** The summary, finding, claim-update and outcome comments a review reads back count only when the review's own authors wrote them, and `ci_trusted_actors` is read from the default branch. If reviews on your repository are posted from a person's account (a local `crysk review --pr` or `crysk post`) and CI should recognise them, list that login in `ci_trusted_actors` on the default branch; otherwise CI starts its own summary. See "Who the gate trusts" in docs/github-actions.md.

### Changed

- **An advisory finding can be deferred or misclassified without an adjudicator.** `crysk triage reply --tag deferred` (or `misclassified`) no longer needs `--verdict` on an advisory finding: neither tag ever clears the gate, so the ruling decided nothing and the agent had to run an adjudicator or leave the finding unanswered. A blocking finding still needs it.
- **A finding thread that gets a new claim is reopened, and status says which review wrote it.** When a re-review posts a `claim-update` reply in a thread that was already resolved, it now reopens the thread, so GitHub does not fold the new claim away. `crysk status --json` adds `claim_head`, the head of the review that wrote the claim the thread shows (`head` stays the head the thread was first posted on).
- **A finding whose claim changed on a kept thread is no longer read as the old one.** A re-review keeps an existing thread for a finding near the same lines, and the thread's first comment then shows the earlier claim. On a sample of recent pull requests this happened to about one finding in seven, and the agent answering findings judged the old text. The review now replies in that thread with the new claim, and `crysk status --json` gives each finding its `claim`, `locs` and `claim_matches_comment`, so the loop judges what the review found. The loop's playbook no longer repeats an earlier answer when the claim changed.
- **One re-review closing comment stays visible, and only when it is needed.** A re-review that posts new review comments no longer adds a "re-review complete" comment, since those comments already notify. One is still posted when nothing new reached a thread (a clean pass, or findings that only land in the summary) or when the pass was partial. Each new closing comment hides the previous one as outdated.
- **A file-level finding comment is not posted twice when the code moves.** On a later push, a finding whose claim matches an existing file-level comment on the same file keeps that comment, however far its line moved.
- **A finding outside the diff lines of a changed file gets its own thread.** When the file is in the pull request but the finding's line is not, Crysk posts it as a file-level review comment on that file (Files changed), pinned to the reviewed commit, instead of printing its full text in the summary. It can be replied to, resolved and ruled on by the CI adjudicator like an inline finding, and the summary table links to it. A finding in a file the pull request does not change stays in the summary's "Comments Outside Diff" section. If the file-level comment cannot be posted, the finding falls back to the summary.
- **The PR summary comment answers "what did this review find?" first.** Its title is the verdict (`🔴 1 critical finding · 2 warnings`, `🟡 …`, `✅ No issues found`, `⚠️ Review incomplete`), followed by the confidence score, the reviewed commit and the PR summary. A blocking finding is called out in a red `[!CAUTION]` box, every finding still to deal with (this review's and the priors still live) is one row of a table with its location and state, a short "Before merging" checklist follows, and the agents and delta counts fold into "Review details". All-zero delta lines and the "No discovery hunter ran this pass" sentence are gone, and the footer is one short line. Finding comments no longer carry the "Prompt to fix with AI" block, which repeated the claim word for word.
- **Skip, stop and override notices open with what happened.** Each notice now has a one-line title (for example "⏸ Review skipped: this pull request is too large" or "⚑ Gate overridden by @login"), and the command to ask for a review is a highlighted tip. The "automatic reviews are done" notice folds its rules and gate explanation into a collapsible section.
- **Error comments open with what happened, not with a code.** A run that could not review now posts `## ⏸ Review didn't run` (or the case's own sentence, such as `## ⏸ Not reviewed` for a cancelled run), and the `CRYSK-*` code and the docs link move to a footer line. `crysk status` reads the code from both the new footer and the `### CRYSK-*` heading of comments posted before.

## [0.10.0] - 2026-11-19

### Added

- **The Crysk platform holds reviews when a provider refuses the account.** When every hunter of a platform-dispatched run stops on the same rejected credential or spent usage limit, the run report names the cause and the secret (`account_refusal`, names only, never a value). The platform then holds that repository's automatic reviews instead of dispatching runs that can only fail, renews a rejected subscription login once, tells the owners on the dashboard and with a `crysk/hold` commit status, and reviews what it held once the credential works again. `/crysk review` always runs (#573).
- **Installed skills follow the Crysk version your CI runs.** `crysk skills install` and `npx skills add` now
  install only a short `SKILL.md` stub per skill. The stub runs `crysk skills load <skill>`, which prints the playbook of the Crysk the
  repository's CI runs: the version that wrote the last review, else the version named by the `uses: cryskai/crysk@v…`
  line of a workflow on the default branch (read from git objects, never from the checkout), else the latest GitHub
  release. A moving tag and "latest" are resolved from GitHub, and an exact version must exist as a GitHub tag. When a
  version cannot be resolved or loaded, the command prints its bundled copy with a warning on stderr. The `npx` that
  fetches another version runs from an empty directory with no `node_modules/.bin` on its `PATH`, so a branch's `node_modules` cannot supply what is cached; an
  `npx` command an agent runs inside a checkout can still resolve that checkout's `node_modules`. Run
  `crysk skills install` one last time to get the stubs: it also removes the companion files an earlier install
  copied, keeping and reporting any you edited. After that, a release needs no reinstall.
- **`crysk status --json` names the engine version.** `report.engine_version` is the Crysk version that wrote
  the summary (read only from a summary a bot posted). `skills_reload` is the running CLI's own
  `skills load crysk-loop` command when the version recorded for the repository differs from that CLI (`null`
  otherwise), so the loader's GitHub tag check applies to the recorded version. The summary's admission block now
  carries the version in its JSON; its header line is unchanged.
- **`crysk status --json` gives agents data to branch on.** `reason_code` names why `next_action` is what it is, one
  closed value per decision. `forced_runs_on_head` counts the `/crysk review` and `/crysk recheck` commands that apply
  to this head (if the status history cannot be read, it counts from the latest status). Each finding gains `needs_reply` and `inconclusive_heads`. All are additive to `pr-hero.status/v1`,
  and the `next_action` values are unchanged.

### Changed

- **GitHub CLI is required.** `crysk doctor` now fails when `gh` is missing or not authenticated, instead of only warning. Every command that touches a pull request, including `status` and `triage reply`, runs through it.
- **The user docs are on crysk.dev.** [crysk.dev/docs](https://crysk.dev/docs/) is the maintained home of the
  quickstart, the review guides, the Action reference, the config reference and the error codes, and
  [crysk.dev/llms.txt](https://crysk.dev/llms.txt) indexes them for agents. The README is now short: what Crysk
  is, how to install it, a first review, notes for AI agents, exit codes and development, with links to the
  site. `docs/github-actions.md` and `docs/configuration.md` stay for existing links and say so at the top, and
  `docs/README.md` maps the folder.
- **A ChatGPT plan is not supported in the open-source Action.** OpenAI replaces its refresh token on every
  renewal, a review never holds the new one and nothing renews a repository secret, so a stored login stops
  working. OpenAI in the Action means `CRYSK_OPENCODE_OPENAI_API_KEY`; a ChatGPT plan needs the Crysk GitHub App.
  The workflow template, `crysk ci init`, the CI skill and the error fixes for a missing, rejected or expiring
  OpenAI login now say so and no longer tell a standalone user to store the login record. The Action still
  accepts `CRYSK_OPENCODE_OPENAI_OAUTH`, which the Crysk platform uses: nothing about how a run reads it changed.
- **Error annotations link to the error-code page on crysk.dev**
  (`https://crysk.dev/docs/reference/error-codes/#crysk-cred-missing` and the like). Comments already posted
  keep working: `docs/github-actions.md` still has every code section and anchor.
- **The agent skills are rewritten around the status fields and for pull requests reviewed by CI or the platform.**
  The review loop routes on `next_action` and `reason_code` in one table, with on-demand companion files, and no
  longer greps the workflow, which was wrong on platform repositories. An agent now posts `/crysk stop` only on a
  green gate, asks before forcing a review past a size or cost limit, reads `status --wait` before calling a pull
  request ready, never merges or force-pushes, and has a rule for a local adjudicator that returns `rejected` or
  `inconclusive`. `crysk-pr` applies only in repositories that use Crysk and checks before running `npx`. The CI skill
  splits day-to-day handling into `references/ci-operations.md` and stops using `crysk doctor` to verify CI. The
  unused `assets/admission-config.example.json` is gone.
- **`next_action: fix` now means there is something to push.** On a head no review read (a carried red, or a summary
  of an earlier head), status never returns `fix`: an unruled dismissal returns `recheck`, and anything else returns
  `override-or-fix` with its own reason code.
- **A size or cost skip in advisory mode no longer reads as "no review yet".** Advisory mode writes no status for it, so
  status now reports `review_skipped` from the skip notice, and the agent asks before forcing a review.
- **The review loop can save a review.** With a green gate, after a review whose new findings were only 1 or 2 advisory
  ones, all fixed, an agent posts `/crysk stop` before a push that holds only those fixes.

### Fixed

- **`crysk status` and pull request reviews work with an older GitHub CLI.** GitHub CLI 2.60 does not know the `baseRefOid` field and refused the whole request. Crysk now reads the base commit from the REST API when `gh` refuses that field (#561).
- **A platform re-review now resolves the threads it verified gone.** When the workflow token is refused the resolve
  (`Resource not accessible by integration`), a platform-dispatched run reports those review comments to the Crysk
  platform as `resolve_threads`, and the platform resolves the threads with the Crysk App's installation. The
  runner's token keeps its permissions. Without the platform, the thread still stays open for a person to close (#562).
- **An account outage no longer uses up a pull request's automatic reviews.** A run where every hunter stopped on the same rejected credential or spent usage limit no longer counts toward `ci_max_attempts` (#572).
- **A spent ChatGPT subscription is reported as a usage limit.** On the OpenCode route, a refused turn with status 429 that names a usage limit now ends as `CRYSK-PROVIDER-LIMITED`, naming the secret, without a retry. It used to be retried and published as `CRYSK-HUNTERS-FAILED`. An ordinary 429 keeps its retry (#571).
- **Text that did not match the code.** `crysk config` is read-only only when it lists: `set`, `unset` and `edit`
  write a config file, and the help now says so. `--from` is required for `post` and optional for
  `triage reply`. A local `--dry-run` that the size gate would skip no longer prints `(exit 1)`: it returns `0`,
  as before. `crysk ci init` and the CI guide no longer say the legacy `pr-hero` commit status is still posted:
  it is read, not written, so a branch protection rule on it must move to `crysk`. The README's `--full` line
  and its `v2.0` note are gone with the sections that held them; `--full` widens a re-review to the full pull
  request range. The size defaults read: locally 4000 lines and 150 files, in CI, when the
  workflow and the repo config set none, no limit on a Claude subscription and 4000 lines and 50 files on a
  pay-per-token route. `agents_dir` is listed in both config
  layers with the repo winning, and the materiality gate text matches the code (a safety guard keeps security,
  credential and data-loss findings away from the judge, which runs on its profile's judge model).
- **`crysk status` no longer reads findings or summaries a person typed.** Finding and summary markers count only from
  bots and from the logins in `ci_trusted_actors`, so a marker-shaped comment cannot send an agent to triage or to a paid
  review. A review posted under a person's account is not read unless the repository lists that account.
- **`crysk triage reply` refuses two replies it used to accept.** A different `--tag` on a finding already answered at
  this head, which was silently dropped with exit 0, and `--tag dismissed --verdict rejected`. Both exit non-zero and post
  nothing. Repeating the same tag still retries resolving the thread.
- **The notice for a leftover `OPENCODE_AUTH_JSON` secret no longer recommends `CRYSK_OPENCODE_OPENAI_OAUTH`,** and the
  workflow template's comments say what that forwarded line is for: the Crysk platform sets it, and a standalone repository leaves it unset.
- **SECURITY.md** no longer lists a `1.0` version that does not exist, and the package has a description.

## [0.9.0] - 2026-11-18

### Changed

- **A triage reply counts only from a login with write access, in the review too.** The gate already read
  replies that way. The review now does as well: a reply from someone who can only comment on the pull request
  is not read, so it cannot queue a dismissal for the CI adjudicator or buy a verification. On a pull request
  from an outside contributor, someone with write access answers the findings. `crysk status` reports the reply
  the gate counts in `triage`, and a `triage` reason names the logins whose replies do not count.
- **A command is read from the comment's first line.** `/crysk review`, `/crysk recheck`, `/crysk override` and
  `/crysk stop` run when the first line is exactly the command, whatever follows on later lines. Nothing may
  come before the command, and other words on its line still make it no command.
- **Reinstall the skills** (`crysk skills install`) to get the triage instructions for findings listed only in
  the summary and the command rule above.

### Fixed

- **A re-review no longer reads what a merge of the base branch brought in.** When the author merged the base
  branch into the pull request between two reviews, the next review's delta carried the base branch's own
  changes to every file the pull request also touches, and a finding could land on code from another, already
  merged pull request. The delta now keeps only the hunks that belong to the pull request's own diff. The
  report's diff stat and the size gate count that filtered delta. A push with no such merge is read exactly as
  before. The run's `pipeline.json` records how many hunks were left out (`rereview.base_merge_hunks_dropped`),
  and `diff.raw.patch` keeps the unfiltered delta.

- **A finding carried from an earlier review can be answered again.** A blocking finding that outlives its
  review keeps the comment of the review that first posted it. `crysk triage reply` stamped its reply with that
  comment's head, so in the next round it found the first round's reply and skipped, and `--from <run-dir>`
  could not match the finding at all: the finding stayed open until a fix or an override. A reply now carries
  the head of the review it answers (the summary's head), and the gate and `crysk status` count it. `--from`
  with a carried finding names the `R###` id to reply with. Replies already on pull requests are read as
  before. Reinstall the skills (`crysk skills install`) to get the updated triage instructions.

- **A finding listed only in the summary can be answered.** A finding GitHub cannot anchor has no comment of its
  own, so `crysk triage reply` had nothing to bind to and the gate counted it open whatever the author did: a
  blocking one could only be fixed or overridden. `triage reply --finding R###` now answers it with a top-level
  comment whose marker names the row; the gate counts an `applied` one, `crysk status` asks to triage a row with
  none, and the next review reads the reply, so an `applied` answer buys its verification. The summary's
  Comments Outside Diff entries show their row id. A `dismissed` reply to one is ruled on by `/crysk recheck` like any other: the CI adjudicator posts its verdict as a
  top-level comment that names the reply, and the gate, `crysk status` and the next review read it there. Reinstall the
  skills (`crysk skills install`) for the updated triage instructions.

- **A reply-shaped comment from someone without write access no longer blocks a real reply.** `crysk triage
  reply` skipped posting when a triage marker for the same review was already there, whoever wrote it, while the
  gate counts a reply only from a login with write access. Anyone could post the marker first and leave the
  finding with no reply the gate reads. The skip now counts only a reply whose author has write access; when
  GitHub does not return that permission, after one retry, the command posts nothing and says to run it again.

- **A command followed by more lines runs.** A pull request comment counted as a command only when the whole
  comment was the command, so `/crysk review` with a signature below it (coding agents sign their comments) did
  nothing, and said nothing. A comment is now a command when its first line is exactly the command; the lines
  below it are ignored. Other words on that line, as in `/crysk review please`, still make it no command. The
  same rule reads `/crysk recheck`, `/crysk override` and `/crysk stop`.

- **`crysk status` and the gate read the same replies.** The gate counts a triage reply only from a login with
  write access and not older than the review's verdict, and lets the newest one decide. `crysk status` took
  any author's newest reply, so it could say a fix was ready to push over a reply the gate ignores, and a
  later reply from a login without write access overrode, in status only, a writer's answer. One filter now
  serves both; `crysk status` asks GitHub for each reply author's permission, and a `triage` reason names the
  logins whose replies do not count. `crysk triage reply` skips a second reply only when the newest counted
  one already names this review, and it reads the pull request through the same read as `crysk status`, so a
  finding posted as a top-level comment is no longer answered twice. Under a green gate any author's reply still satisfies "every finding has a
  reply". The review applies the rule too: it reads a triage reply, and queues a dismissal for the CI
  adjudicator, only from a login with write access.

- **A reply in an unrelated review thread is never read for a finding posted as a top-level comment.** On an old
  pull request such a finding is an issue comment, and its id could coincide with a review thread's.

- **A skipped review no longer leaves its admission check in progress.** A skip (`/crysk stop`, an admission
  rule) was recorded in two writes to the `crysk/ci-admission` check, reserved and then settled. When the second
  write failed the check stayed "in progress" for good, the row counted as a spent attempt, and the log said
  nothing. A skip is now recorded in one write, already settled, and a write to that check that fails is a
  warning in the run's log.

## [0.8.1] - 2026-11-17

### Fixed

- **The npm package's `dist/` matches its release.** 0.8.0 was published with a `dist/` built from earlier code
  and left-over files from older builds; its `src/`, `bin/`, skills and prompts were correct, and the `crysk`
  command runs from `src/`, so only code importing the package through `require()` got the old build. `npm pack`
  and `npm publish` now delete `dist/` and rebuild it (`prepack`). 0.8.0 is deprecated on npm; use 0.8.1.

## [0.8.0] - 2026-11-17 (npm only, deprecated)

### Added

- **Per-request usage facts for the Crysk platform** (#548). A connected run reports, per step and attempt, the
  tokens of every request (uncached, cache read, cache write with its lifetime, output, reasoning), the exact
  model and provider, and whether it billed an API key, a subscription or a free route. The platform prices
  them itself, so cost counts on every route, subscription included, shown apart from API spend.

### Fixed

- **A review whose roles bill differently is compared with the platform's dollar limits on its API share
  only.** A setup with the hunters on a Claude subscription and the refuter, summary and consolidation on an
  API key used to be compared on the platform's whole estimate, subscription roles included, so a $1
  per-review limit skipped a review whose API share was about $0.03. The platform now sends
  `estimate_by_role_usd` beside `estimate_usd` (the same estimate split per model role: `hunter.<specialty>`,
  `refuter`, `consolidate`, `summary`, `judge`), and the engine compares the sum over the roles it bills on an
  API key, plus any role key it cannot map to one of its roles, with the per-review limit and with what is
  left of the month. Without the split (an older platform, a setup the platform cannot price in full) the whole
  estimate is compared, as before. A run with no API-billed role is never skipped, and a month used up still
  skips a run that bills an API key. The skip comment and the step summary say when the API share was
  compared; they still print no dollar figure.
  **What to check:** nothing to change; a mixed setup that used to skip under a low per-review limit now runs
  when its API share fits. Release order: the platform's `estimate_by_role_usd` ships first (additive field).
- **A plain `applied` reply now counts.** After the automatic reviews end, a carried red turns `pending` when
  every blocking finding is answered by someone with write access. Until now only a reply written by
  `crysk triage reply` (with its hidden marker) counted, so a team without the crysk-loop skill that answered
  `applied` by hand stayed red with `N blocking carried`. A reply in the finding's thread whose text starts
  with `applied` (any case) now counts as the same answer, at the head the finding was posted on; `crysk status`
  and the re-review read it the same way. `dismissed`, `deferred` and `misclassified` still need
  `crysk triage reply`, because they carry the adjudicator's verdict. The gate's comment says so.
  **What to check:** a reply that starts with `applied` from someone with write access now answers its finding;
  write anything else first (for example `not applied yet`) when the fix has not landed.
- **`crysk triage reply` works with only the PR number and the finding id.** `--from <run-dir>` is now
  optional. Without it, `--finding` takes the finding's stable `R###` id (the `id` that
  `crysk status --pr <n> --json` lists) and the driver reads the finding and its head off the pull
  request, so an agent in the cloud no longer downloads the review's run artifact first. With `--from`,
  `--finding` still takes the run's `F###` id, as before. An id the PR does not carry is refused with
  `PR #<n> has no posted finding <id>`. `crysk post` still requires `--from`.
  **What to check:** nothing for an existing call; a call without `--from` must pass an `R###` id.
- **The shipped skills pin the crysk version.** Every `npx -y crysk` call in the crysk, crysk-loop, crysk-pr
  and crysk-ci-setup skills now names the release it ships with (`npx -y crysk@0.7.0`), and each release
  bumps it. A skills scanner flagged the unpinned call as a critical risk, because npx runs whatever version
  is published next. **What to check:** reinstall the skills (`npx -y crysk skills install`) to get the
  pinned calls; a copy you edited keeps your version.

### Removed

- **The `/pr-hero` comment commands.** Only `/crysk review`, `/crysk review --full`, `/crysk recheck`,
  `/crysk override` and `/crysk stop` start or steer a run now. A comment that starts with `/pr-hero` is
  ignored like any other comment, the scaffolded workflow no longer lists the `/pr-hero` forms, and every
  hint, commit status and skip comment names only the `/crysk` form (the status used to say
  `/pr-hero override` while the comment said `/crysk override`).
  **What to check:** (1) comment `/crysk …` instead of `/pr-hero …`; (2) a workflow set up before the rename
  filters only `/pr-hero` in its `if:` and so starts on no command at all: re-scaffold it with
  `npx -y crysk ci init --force` (it rewrites `pr-hero.yml` in place; without `--force` an existing file is
  left alone).

- **The scout stage** (#545). The diff-only pre-hunter stage never earned its place and was off by default,
  so no review changes unless it asked for it. `--scout`, `--no-scout`, `--scout-model <model>`, the `scout`
  config key, the `models.scout` role and the action's `scout` input are still accepted and have no
  effect; each prints one warning that contains `is ignored: the scout stage was removed`.
  `crysk config set scout ...` is refused with `scout was removed: the scout stage no longer exists`.
  `pipeline.json` no longer has a `scout` key, and `scripts/m6.ts` and `scripts/scout-probe.ts` are gone.
  **What to check:** (1) a workflow, a script or a config file that still sets any of the options above
  keeps working and now logs the warning: remove the option to silence it; (2) a tool that reads
  `pipeline.json` and expects its `scout` key must stop reading it.
- **The parity hunter** (#546). The conditional hunter ran only when a repository declared
  `parity_trigger_paths`, so a review that did not declare it does not change. The `parity_trigger_paths`
  key (in the repo file or the person file), the `models.hunter.parity` role and a leftover
  `deep-review-parity.md` in a custom `agents_dir` are still accepted and have no effect; each prints one
  warning that contains `is ignored: the parity hunter was removed`. `crysk config set parity_trigger_paths ...`
  is refused with `parity_trigger_paths was removed: the parity hunter no longer exists`. `crysk config`,
  the plan card and the report no longer mention it. `parity_hunter_fired` stays in the findings envelope,
  `pipeline.json` and the store, and is always `false`.
  **What to check:** (1) a config file, a person profile or a custom prompt directory that still carries any
  of the above keeps working and now logs the warning: remove the key, the role or the file to silence it;
  (2) a tool that reads `parity_hunter_fired` still finds it, always `false`.
- **Dollar figures and the dollar ceiling** (platform-owned-cost). The engine no longer computes, shows,
  stores or decides on dollars; the Crysk platform prices every run from the usage the engine reports and
  owns the limits. Gone: the cost band (plan card, `--dry-run`, the confirm line), the default `$12` ceiling
  on an API key and the engine's own budget gate, cost in the result box, the CI step summary, the findings
  telemetry (`cost_usd_est`, `cost_usd_est_is_floor`), `pipeline.json` and the `crysk usage` rows (the
  local store stops writing its cost columns; existing rows keep theirs), the legacy platform report shape
  (the report always carries `usage_facts` and no `cost_usd`, `list_cost_usd`, `billing` or `cost_is_floor`;
  the `estimate` and `usage-facts` capabilities and `CRYSK_PLATFORM_ESTIMATE` go with it), and
  `gen_ai.usage.cost` and the cash and notional cost attributes in the platform trace. The spend ledger keeps
  its fence without an amount: an attempt on a metered credential whose usage the engine could not confirm
  still fences that credential for the rest of the run. Its dollar rules (a metered attempt that reports
  `$0` after producing output, a free route that reports a priced cost) are removed. The local store's API
  (the one `crysk mcp` reads: runs, a single run and usage) no longer returns the legacy `cost_usd_est`
  column (it is `0` on every new run, which would read as a free run), and the MCP run and usage tools no
  longer advertise a cost breakdown; they report tokens.
  **New:** the first connect step declares the `limits` capability. A platform that supports it answers with
  `{ "limits": { "review_usd"?, "month_left_usd"?, "estimate_usd"? } }` (absent for a forced `/crysk review`),
  and the run step applies one comparison: a run that bills an API key is skipped, with today's
  `skipped-budget` status and skip comment (which now names the limit that was hit and the dashboard
  setting, Review > Limits; the gate commit status reads `over a cost limit set in Crysk` where it used to
  read `estimated cost over the CI budget`), when the month's limit is used up or the platform's estimate is over the
  per-review limit or over what is left of the month. A subscription or free run is never skipped for cost,
  and `/crysk review` still forces. With no estimate and a month with money left the review runs.
  **Retired, still accepted, no effect, one warning each:** the `budget-usd` action input, the `--budget-usd`
  flag and `--billing` (which only chose whether `setup --ci` wrote a budget); the warnings contain
  `is ignored: dollar limits moved to the Crysk platform`. `setup --ci` no longer writes `budget-usd` and
  drops it from a workflow it refreshes. The `cost-usd-est` action output stays declared and is always
  empty (removed in a later release). The engine had no budget config key.
  **What to check:** (1) a workflow that sets `budget-usd`, or a script that passes `--budget-usd` or
  `--billing`, keeps working and logs the warning: remove it to silence it; (2) anything that reads
  `cost-usd-est`, `telemetry.cost_usd_est` in `findings.json`, `cost_usd_est` in `pipeline.json` or
  `usage.cost_usd_est` from `runPipeline` finds no figure any more; the platform's dashboards show the cost;
  (3) a script that read `cost_usd_est` from the store API, or matched the old gate status text, reads the
  new shape and wording. The README, `docs/github-actions.md`, `docs/configuration.md` and the `crysk`,
  `crysk-ci-setup`, `crysk-loop` and `martian-bench` skills now describe this behaviour: `setup --ci` no
  longer asks how CI pays or for a spend ceiling, and measured dollar figures (README "Cost and
  expectations", benchmark bands) are kept as history only.
  Release order: the platform's limits must be deployed before an engine with this change is released.

### Security

- The action's engine steps no longer read the checked-out repository's `bunfig.toml` or `.env`. Bun loads both from the working directory even for a script given by absolute path, and a `bunfig.toml` `preload` runs code, inside steps that receive the `crysk-secrets` input. Every `bun` call on an engine script now passes `--no-env-file --config=/dev/null`. This mattered wherever the checked-out code is not trusted, such as a `pull_request_target` workflow that checks out the pull request's head.

## [0.7.0] - 2026-11-16

### Added

- **A security hunter runs on every review** (#538). The default set gains a hunter for trust boundaries:
  outside input reaching something that interprets it, an operation on something that belongs to someone
  else, a control removed or stepped around, and a secret outside its place. It has no trigger, so every
  review now runs four hunters plus the conditional parity hunter, and costs and takes more. Its model
  role is `hunter.security`. **What to check:** (1) a workflow that sets `budget-usd: 10`, which is what
  `setup --ci --billing api` wrote when nobody chose another value, now skips every review, because the
  estimate's upper bound is above `$10` even for a small pull request: set it to `12` or more, or remove
  the line; (2) a custom `agents_dir` copied from an older default stops with
  `the spec references "deep-review-security.md" but the dir does not have it`: copy that file from
  `prompts/default/` of the installed package into the directory.
- **The hunters read the pull request's title and description** (#537). They arrive as data next to the
  patch, with a note that an author's text is often incomplete, out of date or wrong, so a hunter treats
  it as the stated intent and never as evidence. A pull request without a description sends an empty
  one. Local mode sends the head commit's subject as the title and no description.

### Changed

- **The default spend ceiling of a metered CI review is `$12`, up from `$10`** (#538). It applies when a
  review bills per token and the workflow sets no `budget-usd`. `12` admits what `10` admitted before the
  security hunter joined. A subscription review still has no ceiling.
- **One finding contract for the bundled hunters** (#536). The hunters define `severity`,
  `evidence_class` and `causal_disposition` in the same words. The consequence sets the severity: an
  irreversible consequence or a security boundary crossed is `BLOCKER` even when the trigger is
  uncommon, as long as a user or a caller can cause it; `WARNING` is for wrong behaviour that can be
  recovered from and needs a condition the claim names. Expect some findings to change severity, and
  with it whether they block.
- **The re-review verifier has its own instructions** (#539). It asks whether an earlier finding's defect
  is still present at the current head, and it used to run under the refuter's prompt, which describes
  another question. It still runs as the refuter's agent: a custom `review-refuter.md` sets its model,
  effort and tools, and no longer changes what it is told.

### Fixed

- **The bundled prompts no longer name one repository's files, tools or history** (#532, #540). The
  hunters, the refuter and the CI adjudicator carried references to the repository the set was tuned on,
  which told the model to check files and facts that no other repository has.
- **Statements in the bundled prompts that the engine contradicts** (#535, #540). Among them: a hunter
  count that was wrong, a category range of 1-14 where the contract says 1-15, "emit the finding anyway"
  against the rule that an unread proof is not admissible, and review instructions described as facts
  that outrank the prompt. The consolidation prompt's ban on judging a claim now agrees with its own
  step that deletes an aside naming no distinct defect.

## [0.6.1] - 2026-11-13

### Added

- **The platform runs `/crysk recheck` and `/crysk override` on managed repositories** (#525). A
  platform-managed repository's workflow listens only to `workflow_dispatch`, so those comments never ran
  there. The platform now dispatches them and names the command in its `/runs/token` answer, which is the
  only place the engine reads it. In platform mode the adjudicator posts as the platform App's bot, and a
  run now trusts that exact login on the findings it posted; a standalone workflow still trusts only
  `github-actions[bot]`. `/crysk stop` already worked there and is unchanged.

### Changed

- **An incomplete review exits `3`** (#527). A review in which a step failed (a hunter, the refuter, verify,
  adjudicate or the time ceiling; `run_status: "partial"`) used to exit `0`, so the CI job stayed green
  while the gate's own `crysk` status read "review partial", and a pipeline outside GitHub could not tell.
  One table now holds in local, `--pr` and CI mode, gate or advisory: `0` complete, `1` no usable
  review, `2` usage error, `3` incomplete (run it again). Findings still never change the code. A run in
  which no reviewer ran now exits `1` instead of `0`, matching its `error` status. **What to check:** a
  workflow or script that treated any finished run as success now sees a red job or a non-zero exit on an
  incomplete review; treat only `0` as a finished review. See "Exit codes" in the README.
- **`crysk watch` reports an incomplete review as incomplete** (#527): `status=incomplete exit=3` with the
  finding counts, and a "review incomplete, run it again" notification, instead of "review failed".

### Fixed

- **The npm package finds its bundled prompts from any directory** (#526, contributed by Juan Ma Perals).
  The npm build emits each bundled prompt and skill as a path relative to the working directory, so
  `crysk` installed from npm and run inside a repository could not read the consolidate, materiality,
  scout and summarizer prompts or its skill files. Those paths now resolve against the CLI module, as do
  the paths of model-profile prompt sets.

## [0.6.0] - 2026-11-12

### Added

- **Model profiles: `profile` picks a ready-made set of models for every role** (#518, #521). A new
  person-only key, `"profile": "claude"` (the default) or `"openai"`, refused in a repo file and for an
  unknown id. `models` still wins role by role; the profile fills every role it leaves out. Each profile is a
  data module behind one registry (`src/model/profiles/`), and `claude` is only the fallback. The `openai`
  profile runs every step on OpenAI through OpenCode: `gpt-6.1-terra` at `xhigh` for the hunters,
  `gpt-6.1-sol` at `high` for the refuter, `gpt-6.1-terra` at `high` for consolidation, `gpt-6.1-terra` for the
  scout and the materiality judge, `gpt-6-luna` for the summary. A profile's effort becomes the OpenCode
  variant. The `openai` judge runs on Terra by choice, not by a measurement; `models.judge` can still pick the
  measured Claude models. `crysk config` shows and edits the key; see "Profiles" in docs/configuration.md.
- **A `profile` action input** (#521), from `vars.CRYSK_PROFILE`, for a workflow not connected to the platform.
  The setup step validates it (`CRYSK-CONFIG-INVALID` with the new `profile-input` source) and writes it
  beside `models`; `crysk ci init` prints the variable and the profile's provider secrets. The connect step
  sends `X-Crysk-Capabilities: estimate,profile`, so the platform knows this engine accepts the key.

- **`operation: refresh-credential` renews a subscription login on the runner** (cryskai/platform
  odd/tasks/openai-oauth.md). The Crysk platform dispatches it before the access token expires, with
  `refresh-provider` naming the OpenCode provider (`openai`). Only the connect step, the install and the new
  `Refresh the subscription login` step run: it renews the login once at the provider's token endpoint, seals
  the new `CRYSK_OPENCODE_<P>_OAUTH` record with the target's GitHub public key, and posts only the ciphertext
  to `/runs/credential-refresh`, retrying for up to 10 minutes once the old refresh token is spent. A provider
  refusal (`refresh_token_reused`, `refresh_token_expired`, `refresh_token_invalidated`, `invalid_grant`) is
  reported as a failure so the dashboard asks for a new login. Reviews are unchanged: `operation` defaults to
  `review`, and every review step is skipped for a refresh. The endpoints are documented under "Subscription
  logins" in docs/github-actions.md. New dependency: `libsodium-wrappers` 0.8.4, loaded only by the refresh
  step.

### Changed

- **The Claude CLI is required only when a step routes to it** (#518, #521). With every step on OpenCode
  (all `models` on OpenCode, or `profile: openai`), a platform run skips the Claude CLI install, a PR review
  skips the Claude authority check, and `crysk doctor`, `crysk update`, the menu and the wizard stop requiring
  the CLI. A custom `agents_dir` keeps it required unless `models.default` covers every role, since its prompts'
  `model:` outranks the profile. A standalone workflow still installs it.
- **Credential failures name the OpenCode secret** (#518). A missing or rejected OpenCode credential points at
  `CRYSK_OPENCODE_<PROVIDER>_*`, and an OpenCode 401 is `auth_invalid` (not retried).
- **Probes, replays and benchmarks run on the production route plan** (#519): every harness step resolves its
  model through the same route path a review uses and records the route it ran. `martian-cal` refuses
  `--hunter-model`/`--refuter-model` (set `models` in the person config instead).

- **A review never renews a subscription login whose provider rotates its refresh token** (cryskai/platform
  odd/tasks/openai-oauth.md). OpenAI refuses a refresh token once it has been used, and a run cannot write the
  renewed token back to `CRYSK_OPENCODE_OPENAI_OAUTH`, so a review that renewed the login spent the stored
  record and the next review failed to authenticate. The review's copy of the record now carries an empty
  refresh token; a review refuses to start when the access token expires within two hours, and a step refuses
  one that has expired, both as `CRYSK-CRED-UNUSABLE` with the new `subscription_expiring` class. The Crysk
  platform renews the login ahead of time; a workflow managed by hand re-sets the secret before it expires
  (about ten days for OpenAI). Which providers rotate is one table, `src/security/oauth-providers.ts`.

## [0.5.1] - 2026-11-11

### Changed

- **Platform mode: the CI budget gate reads the Crysk platform's estimate** (cryskai/platform#12,
  #138). The connect step sends `X-Crysk-Capabilities: estimate` and passes the platform's `estimate` to
  the run as `CRYSK_PLATFORM_ESTIMATE`; the gate compares its high end to the ceiling instead of the
  band, which priced every model as Claude. The plan prints `estimate $X – $Y (platform: history)` or
  `(platform: catalog)`. A missing or malformed estimate leaves the band in charge. The platform prices
  the whole pull request, so a re-review whose discovery reads only what changed since the last review,
  or one that only verifies earlier findings, scales the platform's figure by the share of a full review
  it does; the band measures that share and never supplies the price.

### Fixed

- **The metered CI ceiling follows the routes the models use, not an OpenCode auth file on disk**
  (cryskai/platform#12). The `$10` default, and the metered size limits (4000 lines / 50 files), applied
  whenever an OpenCode auth file existed: for a ChatGPT subscription, a file left by an earlier run, or a
  run whose models use no OpenCode at all. A run is now metered on OpenCode only when the auth file exists
  and a model the run can route to is on a provider bound to an API key, by the same rule the run binds
  it. The routes are the run's own route plan, so every source counts the way routing reads it:
  `models` (any role or fallback), `--model`, `--scout-model`, a spec agent's model, a prompt's own
  frontmatter model and the engine's defaults. If the plan cannot be resolved, the auth file decides as
  before. A run that is no longer metered gets neither the ceiling nor the size limits unless the
  workflow or the repo config sets them.
- **Skip comments on a Crysk platform repository name only what applies there.** The budget, size,
  coverage and manual-required comments no longer suggest `/pr-hero review`, `pr-hero-force.yml` or
  `crysk ci init --force`: they name `/crysk review`, and the budget and size skips point at the model
  setup and the size limits in the Crysk dashboard. The size skip's step summary says the same.
- **A review trace shows each OpenCode model turn, and every agent that ran** (#511). An OpenCode attempt
  was one `chat` generation spanning the whole agent (465 s for a 78-call hunter), so per-turn latency,
  tokens and cost could not be read. It is now an `attempt <step>#<n>` span with one `chat` generation per
  turn under it, each with its own times, usage and cost, and each tool call under the turn that made it.
  A hunter still running when the job was cancelled left no span at all; it now gets one from the request
  plan it froze at spawn, marked `unsettled` (this holds for a cut-off Claude CLI attempt too). Settled
  Claude CLI attempts are unchanged.

## [0.5.0] - 2026-11-11

### Added

- **Platform mode: every run sends the Crysk platform its full trace.** A new `Upload the Crysk trace` step
  runs on every outcome (`always()`), failed, refused and cancelled runs included, and posts one
  OpenTelemetry trace in OTLP/JSON (GenAI semantic conventions, message schema v1.41.0) to `/runs/trace`: a
  root span for the run with its outcome and `CRYSK-*` code, a span per pipeline step with every field of its
  `pipeline.json` row, a `chat` span per attempt with the model, provider, token usage and list-price cost,
  and an `execute_tool` span per tool call read from the Claude session transcript or the OpenCode capture.
  The prompts, answers, tool arguments and results and the raw transcripts go only when the token exchange's
  new `trace_content` is `true` (output as `trace-content`; absent reads as `false`), and pass the secret
  redaction first. A trace over the platform's 25 MB cap drops transcripts, then content, and is marked
  `truncated`. The CLI records its run directory in the outcome directory (`run-dir`) so the step finds the
  files of a run whose `run_dir` output stayed empty. A failed upload is a warning (one retry on HTTP 503),
  and a standalone run sends nothing. See `docs/github-actions.md`, "Review traces".
- **Platform mode: the run report carries the cache split and the list-price cost.** The run's `usage`
  and each agent row gain `tokens` (`input_uncached`, `input_cache_read`, `input_cache_write`, `output`) and
  `list_cost_usd`, and the run's `usage` gains `billing` (`subscription` or `metered`), all read from
  `pipeline.json`'s `usage_v2`. On a Claude subscription the list cost is the notional cost, so the platform
  can show what a review costs even when `cost_usd`, the cash cost, is 0. An agent row sums every step it
  owns, the refuter's one step per finding included. Every new field is optional: a run without `usage_v2`,
  or with a malformed figure, leaves out only that field, and the existing fields are unchanged.
- **Every Claude CLI attempt keeps its session transcript in the run directory.** The session JSONL is
  copied to `steps/trace.<step>.attempt<n>.jsonl` before the credential home is removed, including for
  attempts that time out, are killed or are cancelled (each spawn now passes `--session-id`), and
  `pipeline.json` lists the copies in the step's `tracePaths`. The copy is redacted first and capped at
  4 MiB per line and 64 MiB per file. The shared redactor now also catches PEM private keys, AWS key ids,
  Stripe keys, unlabeled JWTs, `user:password@` in URLs and quoted or env/ini/YAML credential assignments.
  A missing file or a failed copy only warns.
- **Models per role.** The person config's `models` maps a role to the models it runs on: `default`,
  `hunter.<key>` for each hunter, `refuter` (which also covers the re-review verifier and the CI
  adjudicator), `consolidate`, `scout`, `summary` and `judge`, with a role not listed using `default`. A model
  name carries its backend: `claude:sonnet-latest`, `claude:opus-latest`, `claude:haiku-latest` and
  `claude:fable-latest` follow the newest version, a full `claude-*` id pins one, and
  `opencode:<provider>/<model>` runs on OpenCode; a bare `claude:sonnet` is refused with the name to write.
  Each role lists one to three models, none twice. The materiality judge runs only on `claude:sonnet-latest`
  (the default) or `claude:opus-latest`, never inherits `default` and has no fallback. With no `models`, every
  step runs the model its prompt declares, exactly as before. `models` is person-only: a repository file
  cannot set it. See [Models](docs/configuration.md#models).
- **Effort per model.** A `models` entry can be `{"model": "...", "effort": "..."}`, which wins over the
  prompt's `effort:` and the role default; each fallback runs at its own effort. On the Claude CLI it is
  `--effort` (`low` to `max`; `ultracode` is refused). On OpenCode it is the model's variant, checked against
  `opencode models <provider> --verbose --refresh` before the cost confirmation, because OpenCode runs an
  unknown variant at its default level without an error. `pipeline.json` records the `variant` sent and
  each model attempt's effort. See [Effort](docs/configuration.md#effort).
- **`CRYSK_*` secrets, passed in the `crysk-secrets` input.** One secret per credential:
  `CRYSK_CLAUDE_OAUTH_TOKEN`, `CRYSK_CLAUDE_API_KEY`, `CRYSK_OPENCODE_<P>_API_KEY` per OpenCode provider and
  `CRYSK_OPENCODE_OPENAI_OAUTH` for an OpenAI subscription. The workflow names each one on its own
  `NAME=value` line, never `toJSON(secrets)`, so the action never receives the repository's other secrets.
  Only the trigger, setup and Run Crysk steps read the input, on stdin; every value is masked and none
  reaches a child process through its environment. The setup step builds OpenCode's `auth.json` from the
  `CRYSK_OPENCODE_*` secrets for the providers the models name, and the credential kind follows the secret,
  so an `openai` API key now runs (metered) in CI. See [`CRYSK_*` secrets](docs/github-actions.md#crysk_-secrets).
- **`models` and `credentials` action inputs.** A standalone workflow sets the models per role and the Claude
  credential order from the `CRYSK_MODELS` and `CRYSK_CREDENTIALS` repository variables; the setup step checks
  them with the engine's own parser, and a refused value fails the run with `CRYSK-CONFIG-INVALID` naming the
  input, never its content. On a repository connected to the Crysk platform, the platform's settings win
  whole and the inputs are ignored with a warning. The scaffolded workflow forwards up to five OpenCode
  providers' API keys through slot lines driven by `vars.CRYSK_OPENCODE_PROVIDERS` (an unused slot renders as
  `CRYSK_OPENCODE__API_KEY=` and is skipped), and `crysk ci init` prints, never runs, the `gh secret set` and
  `gh variable set` commands for the person config's models, credentials and providers. See
  [OpenCode in CI](docs/github-actions.md#opencode-in-ci).
- **Several OpenCode providers in one review.** Models may name several providers, a DeepSeek key first and
  an OpenAI subscription as its fallback for example, and mix free models with metered ones. Each model runs
  through its own OpenCode server, which sees only its own provider's record, and bills to its own credential.
  See [Several OpenCode providers in one review](docs/configuration.md#several-opencode-providers-in-one-review).
- **Fallback models.** Each role in `models` lists models tried in order: a step moves to the next one only
  when the provider failed it (`rate_limit`, `quota_exhausted`, `network_transient`, `protocol_truncation`,
  a step timeout, `model_unavailable`) after its own retries, and a refused login (`auth_invalid`) skips the
  later models on the same credential. A bad answer, a context-window, output-limit or safety-refusal error,
  and every other cause stop on the model that ran. Every model is bound and admitted before the cost
  confirmation, so a fallback that cannot run fails before anything spends. `pipeline.json` records the model
  that ran (`model`, `route`, `effort_applied`) and every model tried in `model_attempts`, each with its
  attempts, cause and own usage; the platform report's per-agent model and the failed-hunter record name the
  model that ran. A list of one model behaves and records exactly as before. See
  [Fallback models](docs/configuration.md#fallback-models).

### Changed

- **A run uses one Claude credential, in the order `credentials.claude` sets.** Your person config's
  `credentials.claude` (`["subscription", "api_key"]`, either or both) names the order; the run uses the first
  one that is set, chosen once at the start and never switched mid-run, and a credential that is set but not
  listed is never used. **The default is `["subscription", "api_key"]`, a billing change for anyone holding
  both**: before, the Claude CLI preferred a set `ANTHROPIC_API_KEY` and the review billed per token with the
  `$10` CI ceiling; now the subscription runs, with no ceiling. Put `api_key` first to keep the old billing.
  With only one credential set nothing changes. The Claude child gets only the chosen one
  (`CLAUDE_CODE_OAUTH_TOKEN` or `ANTHROPIC_API_KEY`); the other and `ANTHROPIC_AUTH_TOKEN` are removed, and
  `ANTHROPIC_AUTH_TOKEN` is no longer used. A run on the API key attaches no macOS Keychain broker. The CI
  budget ceiling and size limits follow the chosen credential. A plan that sends a step to the Claude CLI
  with none of the listed credentials set stops before any spend, naming the order and what is set. The
  `CRYSK_CLAUDE_OAUTH_TOKEN` and `CRYSK_CLAUDE_API_KEY` variables count as the subscription and the key when
  they reach the run. The error fixes that told you to delete the API key secret so the OAuth token would
  win now say to change `credentials.claude`. See [Credentials](docs/configuration.md#credentials).
- **Breaking: error codes are `CRYSK-*`, not `PRH-*`.** Every code keeps its name after the prefix
  (`PRH-CRED-MISSING` is now `CRYSK-CRED-MISSING`) in annotations, job summaries, outcome comments and commit
  statuses, and the cancelled status now says `/crysk review`. `report.outcome_code` in `crysk status --json`
  reports `CRYSK-*` values: an outcome comment posted before the rename reads as the `CRYSK-*` code it became,
  and the codes removed with `routing` (`PRH-ROUTING-MISSING`, `PRH-ROUTING-INVALID`,
  `PRH-ROUTE-UNRESOLVABLE`) read as none. One code is new, `CRYSK-INPUT-REMOVED`. Each docs section keeps its
  old `#prh-*` anchor, so links in those comments still land. Anything that matches `PRH-` in a status
  description, a comment or `outcome_code` needs to match `CRYSK-`.
- **The doctor's Claude credential check follows the run's rule.** `crysk doctor` counts the
  `CRYSK_CLAUDE_*` and the Claude CLI's own variables, `~/.claude/.credentials.json`, or the macOS Keychain
  broker; `~/.claude.json` or `~/.claude/session.json` alone no longer count, nor does `ANTHROPIC_AUTH_TOKEN`.
  Its hint names `CRYSK_CLAUDE_OAUTH_TOKEN` and `CRYSK_CLAUDE_API_KEY`. The CI trigger's runner-login check
  follows the same rule.
- **Every action step that runs a script binds the Claude variables empty** (`ANTHROPIC_API_KEY`,
  `CLAUDE_CODE_OAUTH_TOKEN`, `ANTHROPIC_AUTH_TOKEN`, `CRYSK_CLAUDE_OAUTH_TOKEN`, `CRYSK_CLAUDE_API_KEY`), so a
  value set in the job's `env:` reaches no installer, `gh` or `git` call; a `CRYSK_OPENCODE_*` variable in the
  job's `env:` gets a warning naming it.

### Removed

- The `lifecycle` hunter is retired from the default review. Measured before the decision: on
  ReviewBench (6 PRs, 2 replicates) a review without it cost 39% less and took 38% less wall time,
  for about 2 valid findings lost per run and none of high severity; on the Martian 50 judgments it
  was the only hunter behind 0 of 52 High+Critical findings. One real case argued the other way: on
  a musive PR it was the only hunter to find a known blocker, once in two runs. A custom prompt set
  that still carries `deep-review-lifecycle.md` now fails the prompt-set check with a message that
  says to delete the file, or to keep the hunter with
  `CRYSK_EXTRA_HUNTERS=lifecycle:deep-review-lifecycle.md`.
- **Breaking: the `routing` config key.** Its alias-keyed mappings (`logical`, `gateway`, `modelSnapshot`,
  `disabled`, `allowSpend`) are replaced by `models` per role, not read beside it: a config that still has
  `routing`, in either file, is refused with the form to write, e.g. `"models": {"hunter.logic":
  ["claude:sonnet-latest"]}`.
- **Breaking: `summary.model`.** The summary model is the `summary` role under `models`, a person setting. The
  value `crysk init` used to write, `"haiku"`, still reads with a warning (in the person config it becomes
  `models.summary`, in a repository file it is ignored); any other value is refused. `crysk init` no longer
  writes it.
- **Breaking: the `anthropic-api-key`, `claude-token`, `opencode-auth` and `routing` action inputs**, with the
  `ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN` and `OPENCODE_AUTH_JSON` secrets and the `CRYSK_ROUTING`
  (`PRHERO_ROUTING`) variable they carried. A workflow that still passes a value in one stops at the trigger,
  before anything is installed, with `CRYSK-INPUT-REMOVED` naming each input and its replacement; an old input
  left empty is not refused. Re-run `crysk ci init --force`, or pass the `CRYSK_*` secrets in `crysk-secrets`
  and the models in `models`. The old secret names written inside `crysk-secrets` are not read either, and the
  trigger warns with the `CRYSK_*` name for each.
- **Breaking: the `#variant` suffix on an OpenCode model.** `opencode:openai/gpt-5#high` is refused wherever a
  model is written (`models`, `--model`, the CI `model` input), with the entry to write instead:
  `{"model": "opencode:openai/gpt-5", "effort": "high"}`.

### Fixed

- **A model whose provider has no credential is refused by name, before anything spends.** An OpenCode
  model with an effort used to fail listing its variants (`opencode models <provider> exited 1`) and was
  reported as `CRYSK-UNCLASSIFIED`; without an effort it passed admission and failed at its first hunter.
  Admission now checks that the OpenCode auth file holds a record for every model the plan may run,
  fallbacks included and free models excepted, and refuses the run naming the provider and the
  `CRYSK_OPENCODE_<PROVIDER>_API_KEY` secret that did not reach it, classified `CRYSK-CRED-UNUSABLE` with the
  route's OpenCode fixes. A plan with a Claude route and no Claude credential is now `CRYSK-CRED-MISSING`
  instead of `CRYSK-UNCLASSIFIED`. Both settle the CI admission row as a skip that spent nothing, and the
  setup step names a provider with no `CRYSK_OPENCODE_*` secret even when no auth file is written.
- A re-review with nothing new to discover no longer prints a model on the plan's summarizer and
  scout rows. Neither stage runs on that pass, so the rows read `not run this pass (nothing new to
  review)` instead of the default `haiku`, which named a model the review's `models` did not use.
  A model name longer than its column is also separated from the text after it, which read
  `(effort high)always`.

## [0.4.0] - 2026-11-06

### Security
- **Model text is made safe before it is published.** A pull request can steer what a model writes about it, and findings, the review summary, CI adjudication evidence and triage replies were posted as written. Credential-shaped text is now redacted, and mentions, Markdown images, raw HTML and HTML comments are defused, in PR comments, the step summary and the state block. A finding or path can no longer spell a marker that hides the real state block. `findings.json` in the run artifact still holds the original text.

### Added
- **Platform mode: a run the Crysk platform dispatched posts as the Crysk App's bot.** When the event is
  `workflow_dispatch` and the `dispatch-id` input is non-empty, a new `Connect to Crysk` step exchanges the
  run's GitHub OIDC token (audience `crysk`) for a repo-scoped installation token, masks it, and the trigger,
  run, publish and cancel-settle steps use it in place of `github.token`. The platform URL is a constant in
  the engine, never an input. Any failure (no `id-token: write`, HTTP 401, 403, 409 or 429, a network error,
  a token that cannot be written to `GITHUB_OUTPUT`)
  turns the run red with the cause; platform mode never falls back to `github.token`. Standalone runs take
  the same path as before. The publish and cancel-settle steps run the exchange again for a fresh token, so a
  long review's late posts never ride an installation token minted an hour earlier. The gate also trusts the
  App login the platform returns (`github_actor`) as a poster of findings and summaries, in platform mode only.
- **Platform mode: every finished run is reported to the Crysk platform.** The platform steps now also output
  the masked `run-token`, and a new `Report to Crysk` step after `Publish Crysk outcome` POSTs the run's
  outcome, PR number, shas, blocking and advisory counts, token and cost totals and per-agent usage to
  `/runs/report`, so each run is recorded with its cost. The body is metadata only: no finding, claim,
  summary or hop trail. Failed and skipped reviews are reported too (zero counts when the action
  published no run directory). A report failure, including one while reading or shaping the run
  directory, is a `::warning::` and never turns the job red. Standalone runs are unchanged. The report also
  carries the gate's own count of open blocking findings and each finding's state under the ids that last
  across runs, so the platform tells new, still-open and resolved findings apart without guessing, and the
  number of findings the refuter removed per hunter (counts only) with how long indexing took.
- **Platform mode: the run's findings are uploaded to the Crysk platform.** Right after a successful
  `/runs/report`, the `Report to Crysk` step POSTs `{ schema_version, findings }` to `/runs/findings` with
  the same run token: the `findings` array of `findings.json`, each object as the engine wrote it, at most
  the first 500 (a `::warning::` names how many were dropped). `debug.refuted`, `debug.deduped` and the
  summary are never sent, and a run with no `findings.json` or zero findings, or a failed report, sends
  nothing. In a `metadata_only` repository the code never leaves the runner: every token exchange outputs the
  platform's `data_mode` as `data-mode` and the report step reads the one that minted its run token, so a
  mode switched during a long run is honoured (anything but exactly `full` or `metadata_only` fails closed to
  `metadata_only`, with a `::notice::`), and each finding is then reduced to non-text fields (`id`,
  `category`, `path`, `line`, `severity`, `tier`, `hunter`, `evidence_class`, `refuter_verdict`,
  `causal_disposition`, `root_cause_id`, `hops_used`), never the claim, proof refs, hop trail, symbol, dedupe
  key or materiality. The platform encrypts what it receives in `full` mode. A failure
  (HTTP 409, 401, 400, 413 or a network error) is a `::warning::` with the status and message, never a
  token, and never turns the job red. Standalone runs are unchanged.
- **Platform mode: the review configuration the Crysk platform holds is applied on the runner.** The token
  exchange's `config: { person, repo }` now reaches the engine's own two-layer read. `person` is written to
  the personal config file the action already writes `routing` to (its `routing` wins over the `routing`
  input; without one the input keeps working), and `repo` is used only when the checkout has no
  `.crysk/config.json` (or legacy `.prhero/config.json`) of its own, through the CLI's existing `--config`
  override pointing at a temp file outside the workspace; a repository's own file wins whole and a
  `::notice::` says so. Empty objects change nothing. A value the engine's parsers refuse, a malformed
  `config`, or a file that cannot be written fails the run, naming the layer and the key or file, never a
  value or a token. Standalone runs are unchanged. In platform mode the personal config file belongs to the
  run (rewritten, or removed when there is nothing to write, so a runner whose `HOME` persists never reads an
  earlier run's keys), a `post` the platform sets is applied (`--post` is left out, since the flag would
  outrank the config), platform routing overrides the input for the OpenCode install and the no-credentials
  backend alike, and the refresh steps ignore the `config` in their response.

### Changed
- **The GraphQL issue-comments fallback reports Bot authors as `<login>[bot]`**, as the REST path and the
  review-comments fallback already did. Before, a bot's comments read on that path (for example
  `github-actions[bot]` summaries in standalone mode) arrived under the bare login, so exact-login trust
  checks missed them; they now match in every mode.
- **An exhausted review budget or `manual_only` no longer turns an unreviewed head green.** Under these two
  rules no later push gets an automatic review, so a carried green (or answered findings unlocking a carried
  red) let code no review read merge: one measured pull request merged green over 11 unreviewed commits. The
  gate now holds such a head `pending` with `crysk: waiting for a manual review (<rule>); carried from <sha>
  — /pr-hero review or /pr-hero override`. A red still carries as a red. The hold is not a review in
  flight: `crysk status` answers `override-or-fix` instead of `wait`, the next skip follows the hold to the
  commit it names, and the loop metrics count it as not green. `/crysk stop`, a low-risk or below-threshold
  delta, and once per PR still carry a green. A required `crysk` check now blocks merge on those heads until a
  maintainer reviews or overrides them.

### Fixed
- **`crysk status` sees a first review's outside-diff findings.** An outside-diff finding has no comment of its
  own; its only machine-readable copy is the summary's `crysk-state` block, and a first review wrote none. So
  `crysk status` reported no findings and `done` over open advisories, and routed a blocking one to "names no
  live blocking finding". The first review now writes the block too, and a `done` over summary-only findings
  says so in its reason ("N finding(s) live only in the summary comment"). The next review reads its priors
  from the block instead of recovering them from comment markers.
- **A long run of held pushes keeps its hold.** The hold names the commit whose verdict it held, and the next
  skip's walk jumps there, so a pull request with more than 20 commits since its last review no longer falls
  to a red "found no earlier verdict".

## [0.3.3] - 2026-11-04

### Added
- **A root `REVIEW.md` is the repository's review instructions, with `.crysk/gotchas.md` as the fallback.**
  It uses the file name Claude Code Review reads. When both exist, `REVIEW.md` wins, and the run and
  `crysk doctor` say `gotchas.md ignored: REVIEW.md takes precedence`. An empty `REVIEW.md` is refused; it
  never falls through to `gotchas.md`. The hunters and the refuter read it as facts about the codebase. With
  `materiality_gate` on, the materiality judge also applies its "Not blocking here" section to blocking
  findings, only for style, naming, test hygiene, generated code and dev scripts; it never demotes a logic,
  correctness, data, contract or security finding, even when the file says nothing is blocking. `crysk init` and `crysk setup` now scaffold `REVIEW.md` when
  the repo has no review instructions, and never write one beside an existing `gotchas.md`.

### Changed
- **Review instructions are optional.** A repo with neither `REVIEW.md` nor a gotchas file is reviewed with
  the default guidance instead of being refused, so a CI run that used to stop at `PRH-GOTCHAS-MISSING` for
  free now runs a review and spends. `crysk doctor` reports the missing file as degraded, not blocking. A file
  that exists but is empty or still the scaffold is refused exactly as before, and so is a `--gotchas` path
  to a file that does not exist. `PRH-GOTCHAS-MISSING` keeps its code; its text now names both files and
  offers deleting the file.

### Fixed
- **Review instructions and suspicion priors reach the agents verbatim.** A `$&`, `$$`, `` $` `` or `$'`
  in a gotchas file or a prior's text used to be expanded as a replacement pattern when it was inserted
  into the prompt, so `$$` came out as `$` and `$&` pasted the placeholder back in.

## [0.3.2] - 2026-11-03

### Changed
- **Crysk no longer writes the legacy `pr-hero` commit status, only `crysk`.** A branch protection or ruleset
  that still requires `pr-hero` must switch to `crysk`, or its pull requests stay blocked. Older `pr-hero`
  statuses are still read, so a head reviewed before this change keeps its verdict.
- **A finding the PR did not introduce no longer blocks it.** A `pre-existing` or `base-only` finding is posted
  as advisory, unless it touches auth, secrets, isolation or data loss, which keep blocking. `worsened`,
  `behavior-activated` and `unknown` still block.
- **The `crysk-loop` skill now fixes the class, not just the site.** Before replying `applied`, the agent names
  the defect class, sweeps the PR's own diff and its fix for other instances, fixes the ones the PR introduced
  in the same push, and says in the reply what it swept. Most findings after the first review were bugs of the
  same class written by the previous fix. `crysk setup` updates installed copies; a locally edited copy needs `crysk upgrade`.
- **The GitHub Action runs on Bun 1.4.4**, read from `packageManager` in Crysk's own `package.json`, so the
  action and the release builds use one pinned version.

### Added
- **`materiality_gate` demotes immaterial blocking findings to advisory (opt-in, off by default).** When
  `true`, an extra isolated judge checks each blocking finding against Crysk's posting policy, and a finding
  judged not material under normal use is posted as advisory instead of blocking. Findings about security,
  credentials or data loss are never demoted. It adds one judge call per blocking finding and runs on the
  Claude route only; other routes leave findings blocking. On a re-review, a finding that was blocking on an
  earlier head and is now demoted stops counting toward the gate.
- **`post_min_severity` sets the lowest finding a PR review posts.** `suggestion` posts everything (the
  default when unset), `warning` hides advisory suggestions, and `blocking` hides every advisory finding. A
  blocking finding always posts. Hidden findings get no inline or Outside Diff comment, and the summary says
  how many were held back. The gate and local reports still count every finding; re-review admission
  scores only the posted ones. `setup --ci` writes the recommended `warning` when the repo config has no value, and never replaces one.

### Fixed
- **A PR whose every changed file is excluded no longer fails the CI review.** It ends as a green no-op that
  says there is nothing to review, and spends no review attempt. Lockfile-only PRs hit this every time.

## [0.3.1] - 2026-10-31

### Changed
- **Every review rule keeps the last verdict, and an exhausted review budget no longer needs a human
  override.** When `ci_max_attempts` is used up, or `ci_review_policy` is `manual_only`, the `crysk` gate now
  carries the last reviewed verdict like the other skips (once per PR, low-risk or below-threshold deltas,
  `/crysk stop`) instead of writing a fixed failure, even over a green review.
- **Answered findings unlock a carried red, marked unverified.** With no review left to run, a carried
  blocking failure turns `success` with `crysk: N answered finding(s), fixes unverified (<rule>); carried from
  <sha>` when every live blocking finding's newest reply, from a login with write access, is `applied` at the
  head it was posted on or a `dismissed` the CI adjudicator upheld. Anything else keeps the red: an
  unanswered, `deferred` or `misclassified` finding, a reply older than the review that kept the finding, a
  failed permission lookup, a truncated comment read, or a partial review. Reply before you push: the gate
  reads the replies when the push arrives.
- **The end-of-budget comment explains the situation.** It says no more automatic reviews will run, why by
  the repository's rules (policy, attempts used, last reviewed head), what the gate does next, and how to ask
  for more rounds with `/crysk review`. It no longer asks for an override.
- `crysk status` reports the unverified green as `done`, and on a carried red names what is still open.
- The `crysk-loop` skill answers every blocking finding before the push and reserves `/crysk override` for a
  broken CI review, an accepted `deferred`/`misclassified` finding, or a partial review that keeps failing.
- The package homepage and README header point at crysk.dev.

### Added
- Every final release is mirrored to `juanmaagd/pr-hero` automatically by `release.yml`.

## [0.3.0] - 2026-10-29

### Changed
- **Renamed to Crysk.** The product, its documentation, CLI output and bundled skills now use the name Crysk. The
  new names are written everywhere; every old name is still read for one version, so an install made under
  `pr-hero` keeps working:
  - **Package and binary**: the npm package is `crysk` and the binary is `crysk`; `pr-hero` stays as an alias.
    Release binaries are uploaded under both names. The last `pr-hero` npm release is the same build, and
    `pr-hero` is then deprecated in favour of `crysk`.
  - **Skills**: `crysk`, `crysk-pr`, `crysk-ci-setup` and `crysk-loop` replace `pr-hero`, `pr-hero-pr`,
    `pr-hero-ci-setup` and `pr-hero-triage`. Setup and upgrade remove the old directories when they are unedited.
  - **MCP**: tools are `crysk_*` under the server key `crysk`; the old `prhero_*` tool names are still answered
    and the `pr-hero` registration is rewritten on sync.
  - **PR comments**: markers are `<!-- crysk-…` (the `<!-- pr-hero-…` ones are still read) and the commands are
    `/crysk review`, `/crysk review --full`, `/crysk recheck`, `/crysk override` and `/crysk stop`; `/pr-hero …` is
    still accepted. A workflow file scaffolded before this release only answers `/pr-hero …`: re-run
    `crysk ci init --force` to accept both.
  - **Commit status**: the gate is the `crysk` context, and `pr-hero` is posted beside it for one version so a
    branch protection rule that requires `pr-hero` keeps working (the same for `crysk/local` and `pr-hero/local`).
    Descriptions start `crysk:`; older ones are still read.
  - **Environment**: `CRYSK_*` variables win, then `PRHERO_*`; the workflow reads `vars.CRYSK_ROUTING`, then
    `vars.PRHERO_ROUTING`.
  - **Files and directories**: `~/.crysk`, `<repo>/.crysk/` and `.cryskignore`. `~/.prhero`, `.prhero/` and
    `.prheroignore` are still read when the new name does not exist; nothing is moved for you and `crysk doctor`
    prints the migration. The launchd labels are `io.crysk.watch` and `io.crysk.gc`; installing replaces the old
    `io.prhero.*` ones.
  - **CI**: `crysk setup --ci` writes `.github/workflows/crysk.yml`, named `Crysk Review`, with a `Run Crysk` step.
    A repository that already has `.github/workflows/pr-hero.yml` keeps that file: `crysk ci init --force` rewrites
    it in place and never adds a second one (with both present, setup refuses and `crysk doctor` reports a double
    review). The action finds its own workflow's past runs from `GITHUB_WORKFLOW_REF`, so either file name works.
    The action is named `Crysk`, uploads the run directory as `crysk-run-<pr>-<sha>`, and writes the admission
    ledger as the check run `crysk/ci-admission`; the old `pr-hero/ci-admission` rows are still read, so attempt
    counts survive the upgrade. The step id `pr-hero` and the `pr-hero-review-` concurrency group are unchanged.
  - **Repository**: the project moved to `cryskai/crysk`, and new workflows use `uses: cryskai/crysk@v0`.
    `juanmaagd/pr-hero` is kept as a mirror with the same tags and releases, so `uses: juanmaagd/pr-hero@v0`, the
    old install URL and `pr-hero upgrade` on an older binary keep working.
  - **Unchanged**: the findings envelope (`name: "pr-hero"`), the `pr-hero.status/v1` schema id and the `[pr-hero]`
    stderr tags.

### Fixed
- **A CI review whose every hunter fails names the provider error.** A spent API key, a rejected credential or a
  rate limit is reported as `PRH-PROVIDER-LIMITED` or `PRH-CRED-REJECTED`, naming the secret, instead of the generic
  `PRH-HUNTERS-FAILED`. Partial failures say which step failed and why.
- **The override status says what it did**: `crysk: overridden by @<login> — no new review run`. The older
  `— no review on this head` read as if the head had never been reviewed; both are still recognised.

### Removed
- **The Greptile head-to-head**: no Greptile fetch, no `comparison.md`, no "vs Greptile" section.
- **`comparison.json`**, with the `ledger` command, the MCP tool `prhero_get_comparison`, the HTTP route
  `/v1/runs/:id/comparison` and the bare `triage --pr --from` harvest. Triage verdicts live only in the
  `finding_triage` table (`crysk triage reply`); the historical comparison rows stay readable.

## [0.2.6] - 2026-10-28

0.2.5 reached npm but was never tagged on GitHub, so it has no GitHub Release and the `v0` Action tag stayed on
0.2.4. This release moves `v0` straight from 0.2.4 to 0.2.6; CI repositories on `@v0` get both releases' changes.

### Added
- **`setup --ci` asks how CI re-reviews a pull request** (#409): a level preset (`minimal`, `balanced`, `thorough`,
  `manual`), gate or advisory, how CI pays, the changed-lines threshold, and whether to tune the advanced settings
  (score weights, observe-only, trusted actors, files limit, `.prheroignore` exclusions). The level's keys and
  `max_changed_lines` (default 4000, on any billing) are always written to `.prhero/config.json`, validated by the
  review's own parser first, and a summary prints every setting. A subscription writes no `budget-usd`; an API key
  writes the ceiling you choose. At a terminal the CLI asks; an agent passes `--level`, `--ci-mode`, `--billing`,
  `--max-changed-lines` and `--budget-usd`; with neither, `balanced` and `gate` apply and the summary says nobody
  chose them. Re-runs start from what the repository already says: keys and workflow inputs nobody chose this run
  are kept, and setup prints `Changed` and `Kept existing` lines.
- **`setup --ci` checks the GitHub CLI** (#409): a missing or logged-out `gh` is reported with why the CI loop needs
  it, and at a terminal setup offers to install it (macOS with Homebrew) and to run `gh auth login`. It never blocks.

### Changed
- **The `pr-hero-ci-setup` skill asks the human the review settings** and passes them to `setup --ci` as flags,
  replacing its six-question admission interview (#409).
- **The README describes a CI-only path**: install the skills from skills.sh, add one workflow, no local install
  (#409).

## [0.2.5] - 2026-10-27

### Changed
- **A consolidation pass runs after the refuter, on by default** (#400): one tool-free Sonnet call per review merges
  findings that state the same defect and lifts "separately…" asides into their own findings, so each posted comment
  states one defect. Any failure leaves the findings as they were, a blocking finding never loses its tier or posts
  twice, and the stage stands down when the pipeline ceiling cannot fit it. On Martian's Code Review Bench (50 PRs,
  Opus 4.5 judge) it moved F1 from 38.6 to 42.3 against a same-session control, with 30 fewer false positives and
  52/66 High+Critical caught. `pipeline.json` records it under `consolidation`, and the cost band counts it.
- **The refuter prompt is back to the pre-v3.2 version** (#400): judging every severity measured negative on the full
  benchmark (F1 39.1 against 39.7), so only BLOCKER/CRITICAL findings are refuted, as before.
- **Hunters share the cached patch prefix, on by default** (#384), and a review needs `codegraph_explore` when the
  registry grants codegraph (#372).

### Added
- **`/pr-hero stop` on a PR skips its automatic reviews** until a `/pr-hero review` (#389).
- **`max_concurrent_steps`** caps the steps a review runs at once (#383).
- **The size gate reads its limits from the route's billing mode in CI** (#375).
- **Each finding's header shows the refuter's verdict** (#373).
- **A `pr-hero-pr` agent skill** opens or updates a PR and subscribes to its review loop (#390).
- **A general `pr-hero` agent skill ships beside triage and CI setup**: `skills/pr-hero/SKILL.md` is bundled into the
  package, `pr-hero setup`, `pr-hero skills install` and `pr-hero upgrade` install it into every detected coding agent
  under the same digest-guarded drift rules, and `pr-hero uninstall` removes it.
- **`pr-hero status --pr <n> --wait` deterministically subscribes until a PR review settles**: polls GitHub when a review
  is in flight (`next_action: "wait"`) or within the 3-minute runner startup window after a fresh push or `/pr-hero review` /
  `/pr-hero recheck` comment, then emits the settled status once. `pr-hero-triage` uses it to run the review → triage →
  fix/recheck → wait loop continuously without stopping to ask the user between transitions.

### Fixed
- **A draft is extracted when the prose around it has braces** (#378), **bare file-name proof refs are accepted** and
  a refused draft logs why (#396), and **a refused draft is retried with its reason while a failed write no longer
  spends a paid retry** (#397).
- **Verify steps run on the refuter's admitted route** (#381), **the OpenCode server closes on SIGINT and SIGTERM**
  (#380), and **OpenCode cache tokens are recorded** with a machine-independent Claude prompt prefix (#385).
- **The attempt evidence keeps its request plan pointer when the freeze timer wins** (#391).
- **A gotchas scaffold whose marker line is gone is refused** (#374).
- **The triage skill finds comment-triggered CI runs, names every `override-or-fix` case, and bounds forced runs**:
  the run-dir artifact is looked up by name (a `/pr-hero review` or `/pr-hero recheck` run is an `issue_comment` event
  that a branch listing never shows) into a fresh directory per candidate run, `override-or-fix` lists each of its
  causes with the right action, `/pr-hero review` / `/pr-hero recheck` are counted from the head's first `pr-hero`
  status and capped at six per head with a repeated reason going to a human, and the `inconclusive` path no longer
  asks for a stronger reply on the same head, which the driver's same-head guard skips.
- **The scaffolded workflow's comments mention `/pr-hero recheck`** where they listed only `review` and `override`.

## [0.2.4] - 2026-10-19

### Fixed
- **Incremental re-reviews anchor inline comments against the full PR diff** (#366): hunting still reads the push
  delta, but a finding on an untouched line of the PR now gets a review thread instead of landing in Comments Outside
  Diff, so it can be dismissed and rechecked. The run dir gains `anchor.patch`, which `post --from` and
  `triage reply` read (falling back to `diff.patch`).
- **A timed-out admission reserve POST is adopted by its own nonce** (#360, #367): each check-run write carries a
  per-call `postNonce`, and a failed POST adopts only the run carrying it, reused records included, so a POST GitHub
  accepted no longer leaves a `reserved` row counting toward the attempt budget.
- **"Review partial again" compares which hunters failed** (#363, #368): the partial status reads
  `(N of M hunters failed, set abc123)`, and the repeat text (fix the route or override) is written only when the same
  hunters failed again. Older texts without the key still parse and read as not a repeat.
- **A compacted Outside Diff entry keeps its tier** (#369): the size fallback now renders `🔴 blocking · <location>`
  instead of the bare location.
- **The state block stays within its PATCH budget, and a same-head re-post is idempotent** (#364).
- **A free route no longer shows a dollar band, and the cost footer and CI notice no longer claim a Claude
  subscription on it** (#355, #361).
- **Config-error and forced runs no longer use an automatic review attempt** (#353).
- **A dismissed, deferred or misclassified finding is re-verified when its code changes** (#351), and a finding that
  escalates to blocking posts its own comment (#349).
- **The CLI's pending status carries its run's URL, and a cancel settles only that pending** (#357).
- **The launcher probes the bundled Bun and forwards SIGINT without a TTY** (#356); **skills sync never overwrites a
  local copy it has no digest for** (#354); **OpenCode qualification retries transport failures with a per-request
  deadline** (#352); three small CI gaps from the e2e walkthrough (#350).
- **The plan's RUN row says `suspicion prior(s)`**, which is what it counts (#365).

### Docs
- An upheld dismissal takes effect in two steps (#359).


### Added
- **`setup --ci` says what the first PR needs**: when `.prhero/gotchas.md` is missing or still the scaffold, the next steps now
  include `npx -y pr-hero init`, writing real gotchas, committing `.prhero/` to the default branch, and requiring the `pr-hero`
  status check (not the `review` job). A repository that already has real gotchas is not told to write them again.
- **`PRH-GOTCHAS-MISSING` names the init command**: its Fix starts with `npx -y pr-hero init`, and the GitHub Actions Quick path
  gains the gotchas, commit and required-check steps, with the GitHub Free private-repository caveat.
- **The agent loop through `npx`**: the triage and CI-setup skills now run every command as `npx -y pr-hero ...`, so a
  coding agent needs Node and `gh` and no pr-hero install. The triage skill teaches the whole loop, including a dismissal
  closed by `/pr-hero recheck`: the CI adjudicator's `upheld` makes the next review stop counting the finding. The CI-setup
  skill gains troubleshooting rows for a partial review, `PRH-CANCELLED`, `PRH-MODEL-UNAVAILABLE` and `PRH-CRED-UNUSABLE`.
- **`pr-hero status` says when to recheck**: each finding carries `ci_verdict` (the CI adjudicator's ruling on its newest
  reply, on this head, from `github-actions[bot]` only), and a red gate whose blocking dismissals have no ruling answers
  `next_action: "recheck"`; once every dismissal is upheld it answers `review`.
- **`pr-hero skills install [--force]`**: installs the skills into every detected coding agent with no TTY, so an agent can
  run `npx -y pr-hero skills install` itself. Until now only the interactive `setup` wizard installed them.

### Added
- **`npx pr-hero` without Bun**: `bin/pr-hero.js` now starts under Node too. It runs the CLI in-process under Bun,
  and under Node it starts Bun on `src/cli.ts`: the bundled `bun` dependency (pinned to 1.3.14, an
  `optionalDependency`) first, then `bun` on PATH. It forwards SIGTERM, SIGHUP and the exit code (Ctrl+C reaches Bun from the terminal), and
  exits 127 with an install hint when no Bun is found. `@opencode-ai/sdk` moves to `dependencies`, and the action
  installs with `--omit=optional`, so CI does not download the bundled Bun. MCP and launchd registration refuse a
  run from npx's temporary cache: "install pr-hero (npm i -g pr-hero) to register".

### Changed
- **Gate: a partial review is red**: in gate mode a finished review where some hunters failed, and no blocking
  finding survived, sets `failure` with `pr-hero: review partial (N of M hunters failed) — /pr-hero review retries it`
  instead of `success`. A blocking count still wins. A skip carries a partial verdict red, and `pr-hero status`
  answers `review` for it. Advisory mode is unchanged.

### Fixed
- **A cancelled review no longer leaves its `pr-hero` status pending.** A cancel kills the CLI before its own settle lands, so the head's status stayed `pending: pr-hero reviewing` forever. A separate `Settle a cancelled review` step now runs only on a cancel and sets this run's own pending on the locked head to `error` `PRH-CANCELLED: not reviewed — /pr-hero review reviews this head`. The `!cancelled()` publish step is unchanged, so a superseded run still reports no false failure.
- **A re-review's fresh findings reach the state block.** From the second review on, the summary's `pr-hero-state` block holds this run's findings as well as the earlier ones. Before, it held only the earlier findings, so a blocking finding first raised by a re-review was forgotten by the next review, and a same-head forced re-review could read green. Known gap: the first review writes no state block, so its outside-diff findings are not persisted; its inline findings are recovered from their markers on the second review.
- **A run whose every hunter failed for one cause no longer shows placeholders.** The hunters-failed path renders a
  shared cause only when its sentence is complete with the params that path has: `model_unavailable` with the provider
  known, and `missing_provider_record` with the provider and model known. Every other cause keeps `PRH-HUNTERS-FAILED`.
  The sandbox reads `PRH-MODEL-UNAVAILABLE` and a hunter-route `PRH-CRED-UNUSABLE` as the same hunters-failed path.
- **A model the provider does not serve is named after the provider.** A provider refusal whose `status=` slot
  reports HTTP 404 now classifies as `model_unavailable`, a terminal cause that is never retried. Its CI outcome is
  `PRH-MODEL-UNAVAILABLE` with the lead `Provider <name>:` instead of `Unclassified:`, and the code's owner is now
  the provider. The `provider_configuration_invalid` cause keeps its `Your configuration:` lead. Other refusal
  statuses classify as before.
- **A run whose every hunter hit the same unserved model says so.** The CLI record of a `hunters-failed` run now
  names each failed hunter's transport cause, provider and model (`hunter_failures`). When every hunter failed with
  `model_unavailable`, the publisher renders `PRH-MODEL-UNAVAILABLE` with the lead `Provider <name>:` and the model,
  instead of `PRH-HUNTERS-FAILED`. Any other mix, and a record without the field, render as before.
- **A run whose every hunter lacks the route's credential record names it.** An OpenCode route whose provider has no
  record in the auth store now carries the typed cause `missing_provider_record`, from the broker's own refusal and not
  from its message text. When every failed hunter shares a cause with a code of its own, the publisher renders that
  code and its owner: `PRH-CRED-UNUSABLE` with `Your configuration:` and the route (`route <provider>/<model> has no
  usable credential record`). A mix of causes, or `runtime_unavailable`, still renders `PRH-HUNTERS-FAILED`.

### Added
- **`/pr-hero recheck` and the CI adjudicator**: a PR comment that is exactly `/pr-hero recheck` runs `/pr-hero review` with `--adjudicate`. The CI adjudicator rules on up to 5 pending `dismissed` replies to blocking findings, and only an upheld dismissal leaves the gate count. `deferred` and `misclassified` never do, and a rejected or inconclusive verdict keeps the finding counted. Verdicts are replies by `github-actions[bot]`, so a custom token fails closed. The recheck run never changes the count itself: an upheld finding leaves it from the next review of the same head, which reads the reply back. A verdict counts only on the head it was given, and a failed adjudicator step posts nothing and stays pending. Refused on fork pull requests, with the same permission check as `/pr-hero review`.
- **`pr-hero status --pr <n> [--json]`**: a read-only command that reads one PR's pr-hero gate, its posted
  findings, and a `next_action` (`wait`, `review`, `triage`, `fix`, `override-or-fix`, `done`) through `gh` alone. With
  `--json` it prints one `pr-hero.status/v1` object on stdout. It fails closed: a failed read or a truncated comment
  list, or a read that never answers within its bound, exits 1 with nothing on stdout. A green gate with a finding
  on this head that has no reply is `triage`, not `done`, because the triage skill answers advisory findings too. A
  green gate over a partial review of this head (some reviewers failed) is `review`. Each finding carries `blocking`,
  which is true for an unrecoverable tier as it is for a blocking one, so such a finding is never read as clear. A
  finding whose badge and state row both fail to give a tier reads as `tier: "unrecoverable"`, never `null`. The
  triage skill runs it as step 0. `docs/github-actions.md` has the shape.
- **Gate mode for CI**: the action's `mode` input (`gate` or `advisory`, default `gate`) decides what the
  `pr-hero` commit status says. `gate` sets `failure` on unresolved blocking findings, on a size or budget
  skip, and on a crash, and `success` otherwise. `advisory` keeps the previous posture: a finished review is
  always `success`. Local runs and the watcher post their status on `pr-hero/local`, which the required check
  never reads, so a local run cannot overwrite a red gate. A watcher run also stands down for a local review
  already in flight on the same head, while a `--ci` run still stands down only for a pending on `pr-hero`. When
  the review itself failed before delivery, a failed final status write is logged and never replaces that failure.
  When a delivered review's final status write fails, including when a step after the delivery failed, the publisher
  step of the same job posts that status once more, so the required check does not stay pending; the job still fails.
  `/pr-hero override` unlocks a red gate for the head it names, and is refused on a pull request from a fork. When the
  override's status is written, it also removes earlier outcome comments from the pull request, as a completed review
  does, and keeps every override record.
- **Reactions answer a `/pr-hero` comment the trigger does not review**: a refused or near-miss comment gets a
  reaction on the comment and no text reply. 👀 marks an accepted command, 👎 a refused one (no write access, or a
  refused override), and 😕 a near miss, which runs nothing. A reaction is best effort: when GitHub refuses it, the run
  prints one warning and its outcome does not change. Only a comment's first attempt reacts: a re-run keeps its decision and adds no reaction. A comment run's head lookup for an authorised commenter with no
  credential is retried once, so a transient failure no longer leaves that run without its status.

### Fixed
- **An unreadable override check is no longer silent**: when a review's override check cannot read the head's statuses, the verdict is written as before and the run logs a warning that says so, and the publisher's repost of an unsettled status logs the same warning. A malformed status row is ignored and the valid rows decide, so a valid fresh override beside a garbage row still stands and nothing is written over it; only a failed gh read (an error or a timeout) counts as unreadable and writes the verdict with the warning.
- **A skipped head no longer leaves the gate silent**: in gate mode, a head the admission gate skips (low-risk or
  below-threshold delta, or once per PR) inherits the verdict of the pull request's last reviewed commit, read from
  that commit's own statuses (the newest earlier commit with a review's verdict, within the last 20), never from
  comment content, so a comment naming a green head carries nothing. A skip's failure is not a verdict, so one skip no
  longer hides a green review on an older commit. A red review stays red and a clean one reads as
  no review needed. An override is never carried, and a head whose newest status is an override keeps it, when that
  head's statuses can be read: a re-run writes no skip status over it. When they cannot be read, the skip's status is
  written as planned and the run logs a warning. With no readable verdict, or when the attempt budget is used up, the head is
  `failure` with the way to review it. Before this, an admission skip posted no status, so a required check could
  block with no explanation, or pass a head nobody decided about.
- **An outside-channel triage reply keeps its `#issuecomment` link when the repo's web URL cannot be read**: the link
  is what binds the reply to its finding, and a failed `gh repo view` used to post the reply with no link at all. The
  reply now falls back to the PR's own URL, then to the repo's `nameWithOwner` on the GitHub host. It posts without a
  link only when none of the three is known.
- **The gate counts unresolved findings, not only this run's**: a blocking finding an earlier review left
  open stays counted through a re-review that carries it, through a same-head `/pr-hero review` that runs no
  hunters, through a triage reply on its own, and through later pushes after a rejected dismissal or a
  `misclassified` reply. Before this, each of those read green. A finding leaves the
  count only when the re-review verifies it gone or its files were deleted. Known gap: a blocking finding first
  raised by a re-review, rather than by the first review, is not yet carried to the reviews after it. An advisory
  finding from this run never clears a blocking one at the same spot.
- **An override holds against every verdict write of the review (`success` or `failure`), when the head's statuses can be
  read**: the check covers a body that failed after delivery, and the publisher step's repost of a status the CLI could
  not write. An `error` write, such as a
  review whose hunters all failed, is not a verdict and may replace the override. The run's start is stamped before its
  pending status is posted, with a 5-second clock-skew allowance, so an override posted while that post was slow stands;
  when that pending did not land, the allowance is dropped. The CLI's head-status read asks for 100 contexts per page, as
  the publisher's does, so a busy head's `pr-hero` row is not missed. A failed head lookup for `/pr-hero override` gets its
  own refusal notice, apart from the notice for a proven fork.

## [0.2.3] - 2026-10-16

### Added
- **Re-reviews post a closing comment**: a re-review with `--post` only edits the existing summary
  comment in place, and GitHub neither notifies on an edit nor moves the comment down the timeline.
  A re-review that found nothing therefore left the PR looking untouched, so nobody could tell "ran
  and found nothing" from "never ran". Every re-review now ends with a new comment
  (`<!-- pr-hero-rereview-closed head=<sha> -->`) carrying the reviewed head, the same delta line as
  the summary, how many new findings it posted, a partial-coverage warning when steps failed, and a
  link to the updated summary. A first review posts none, because its new summary is already visible.
  If the closing comment fails to post, the run logs it and still succeeds.

### Fixed
- **CI skip notices stay visible on later pushes**: a skipped review (size, budget, coverage, or
  manual override) used to edit its earlier notice in place. GitHub neither notifies on an edit nor
  moves the comment down the timeline, so a skip on a later push was invisible. On #315 the budget
  notice was created at 01:48 and silently re-edited at 02:48. The notice is now posted fresh at the
  bottom of the PR. Afterwards, older notices with the same marker are deleted, but only those
  posted by the same account, so the PR still carries a single notice. If the post fails, nothing is
  deleted. Every GitHub call is bounded by a timeout. A failed, rejected or hung listing or delete is
  logged and the run continues.

## [0.2.2] - 2026-10-07

### Added
- **`full` action input and `full` force-dispatch input**: the action passes `--full` when `full` is
  `'true'`, and `pr-hero-force.yml` (the scaffolded template and this repository's own) gains a
  boolean `full` dispatch input, off by default, wired to it. It is the only CI recovery when a prior
  review of the same head was hollow or wrong: that review's complete summary marker makes every later
  run on the head skip discovery ("No changes to discover"), and `--force` never widens discovery. Run
  `gh workflow run pr-hero-force.yml -f pr=<n> -f full=true`. See `docs/github-actions.md`, "Manual
  override".

### Fixed
- **Patches over 128 KiB can be reviewed on Linux** (#314, 2026-10-05): the Claude Code CLI
  transport passed the whole user prompt, which embeds the patch, as one argv string. Linux caps a
  single argv string at 131072 bytes, so on a 175,805-byte patch `execve` failed with `E2BIG` and
  every hunter failed in seconds without reaching the provider. The prompt now travels on stdin
  (`claude -p` with no positional prompt). `buildStepArgv` no longer takes a prompt argument.
- **A failed `claude` spawn reports why** (#314): a spawn that throws (for example `E2BIG`, `ENOENT`)
  is now a failed attempt whose reason reads `spawn failed: <code>: <message>`, instead of an attempt
  settled as cancelled with no cause. It is terminal (`runtime_unavailable`): no child started, so it
  is never retried with a format reminder. The progress output prints the reason for a failed hunter
  or summarizer, redacted and skipping the harness's own bookkeeping notes:
  `hunter logic: failed — <reason> (the run continues)`.
- **A CI run that yields to an in-flight review is no longer recorded as a failed admission**
  (2026-10-02): when another pr-hero review (for example a local hook-triggered one) already held a
  `pending` commit status on the PR head, the CI run stood down with exit 0 but left its
  `pr-hero/ci-admission` reservation unsettled, and teardown's safety net settled it `failed`. The PR
  showed a red check, and the row counted as a spent attempt for any later run on that head. The run
  now settles its reservation as a new terminal status, `yielded`, which completes the check run as
  `skipped`, never counts toward the budget, and does not block the next reservation.
- **This repository's force workflow reviews with the pull request's own engine** (found on #305,
  2026-10-02): `gh workflow run pr-hero-force.yml` starts on the default branch, and the workflow
  checked out that branch before `uses: ./`, so a forced review ran the default branch's engine
  instead of the one under review. On #305 `main` lagged `dev`: four hunters returned no drafts in 59
  seconds and the run posted a complete summary marker for the PR head, so every later run on that
  head skipped discovery. The gate now reads the fork verdict and the head commit in one
  `gh pr view` call before checkout, fails unless the head is a full 40-character commit sha, and
  checkout pins that commit.
  Consumer workflows run the published `juanmaagd/pr-hero@v0` and are unchanged.

## [0.2.1] - 2026-10-02

### Added
- **`effort:` agent frontmatter key**: a prompt may declare how hard its model works, one of `low`,
  `medium`, `high`, `xhigh`, `max` (the Claude CLI's `--effort` levels). An unknown value fails at
  preflight and names the file. When the key is omitted the engine supplies a per-role default (hunter
  `xhigh`, refuter `high`, summarizer, scout and rereview verifier `high`), so a custom prompt set still
  runs at an explicit level. See `docs/configuration.md`, "Effort".
- **Effort in the run artifacts**: each attempt's request plan records the `effort` that was requested
  and `effortApplied`, and each step in `pipeline.json` records `effort` and, when it has a route,
  `effort_applied`. The effort is not part of the route fingerprint.

### Changed
- **pr-hero now owns the effort and always passes `--effort`** (#299, 2026-10-02). It used to pass none,
  so every step ran at the Claude CLI's implicit default: `high`, except on Sonnet 5.5 and Opus 5.5,
  where it is `medium`. When the `sonnet` alias moved to claude-sonnet-5-5 the bundled hunters silently
  dropped from `high` to `medium` and stopped exploring: on a real 280-line PR, 0 of 8 hunter runs found
  anything at `medium`, 6 of 8 at `high`, 8 of 8 (and all 4 known bugs) at `xhigh` (about 4.5 minutes
  per review), and 7 of 8 at `max` (about 19 minutes). The bundled hunters keep `sonnet` and now declare
  `effort: xhigh`; the bundled refuter keeps `opus` and now declares `effort: high`. The refuter is
  `high`, not `medium`, because on real findings `medium` refuted a pre-labeled known blocker in 3 of 4
  verdicts (a deleted finding) where `high` kept it as latent in 3 of 4, even though `refuter-probe`
  had passed 16 of 16 at `medium`. This supersedes an earlier unreleased change that moved the hunters to
  `opus`; that change is reverted and the hunters stay on `sonnet`. Expect a higher per-review cost
  and wall time than the 0.2.0 band: `xhigh` hunters cost roughly three times `high` per hunter, and the
  cost band does not yet price effort. The child environment is an allowlist that never carries
  `CLAUDE_CODE_EFFORT_LEVEL`, so an operator's shell cannot override the engine's level. OpenCode has no
  equivalent control and does not map one: the requested level is recorded with `effortApplied: false`.

### Fixed
- **Verified execution snapshots no longer fill the disk** (#303, 2026-10-02): every step copied the
  verified provider binary (about 217 MB for `claude`) into `$TMPDIR/prhero-exec-snapshots` and never
  removed it, so one benchmark machine accumulated 153 GB and reached 98% disk. Each step now removes
  its snapshot after its last attempt, resolving a binding no longer writes one, a process removes the
  snapshots it still holds when it exits, and the next run (or `pr-hero gc`) sweeps snapshots left by
  processes that died without cleaning up: a dead owner pid, or older than 6 hours. Snapshots stay
  private per call; they are not shared across steps.

## [0.2.0] - 2026-09-26

### Added
- **OpenCode as an alternative execution runtime**: hunters, the refuter, and the scout can now run
  through the OpenCode SDK instead of only the Claude Code CLI — a route-keyed, provider-neutral
  runtime composition with exact-binding readiness checks feeding `doctor`/`init` and the review plan
  card, and a `provider_api_token` credential broker generic over every OpenCode provider (adding a new
  one is an `auth.json` entry, a route, and a pricing file — no code). Opt-in; Claude-only behavior is
  unchanged (#106, #107, #108, #112, #114, #115, #168).
- **OpenCode in GitHub Actions**: operators can select OpenCode in CI via a `PRHERO_ROUTING` variable
  and an `OPENCODE_AUTH_JSON` secret, with API-token CI correctly detected as metered rather than an
  unlimited subscription, documented end-to-end in `docs/github-actions.md` (#209, #210, #211).
- **Manual re-run from GitHub Actions**: a new `pr-hero-force.yml` `workflow_dispatch` workflow lets an
  operator dispatch `gh workflow run pr-hero-force.yml -f pr=<n>` to run a skipped review on Actions with
  `--force`, bypassing the size gate, CI admission, and the budget ceiling for that one run (#269).
- **Skip re-review when nothing justifies another run**: CI now skips re-reviewing a PR when the prior
  findings don't warrant another pass, instead of always re-running discovery (#109).
- **`.prheroignore`**: a repo-root file declaring which paths pr-hero excludes from a review. Excluded
  paths fall out of the reviewed diff and hunters/scout input, and stop counting toward the cost band,
  the size-gate threshold, and the watcher's pre-launch check, both locally and in CI (#202, #204, #205).
- **New `logic` hunter (category 15)**: a CWE-derived, language-agnostic local-logic-error sweep,
  promoted from a benchmark-only modifier into the bundled default prompt set (#261, #265).
- **Findings schema v1.1**: hunters may now report an open specialty slug instead of only the four
  built-in hunter names, and severity category `1-15` instead of `1-14`; a v1.0 reader/validator is kept
  for backward compatibility (#110).
- **Operator configuration guide**: `docs/configuration.md` documents the two-layer person/team
  configuration, routing, and credentials end-to-end, linked from the README (#283).

### Changed
- **The refuter now defaults to `opus`**: the bundled refuter prompt declares the `opus` alias instead
  of `sonnet`, so the adversarial step that judges every severe finding runs on the latest Opus the
  Claude CLI resolves, with no pr-hero release needed per model version. Hunters stay on `sonnet` and
  the summarizer on `haiku`. OpenCode operators whose routing maps only `sonnet` and has no `default`
  route: the refuter is now unmapped and falls through to the Claude CLI, which needs Claude
  credentials; map `opus` or add a `default` route to keep it on OpenCode (see `docs/github-actions.md`,
  "OpenCode in CI") (#292).
- **Provider-reported cost replaces bundled pricing tables**: a metered route is now admitted on the
  provider transport's own reported cost instead of a rate table pr-hero has to keep updated. Per-provider
  pricing catalogues (including a real z.ai rate table) shipped first to unblock non-Anthropic providers,
  then were removed once transport-reported cost proved sufficient for all routes (#162, #167, #170,
  #172, #198).
- **No more hardcoded Claude model alias**: the CLI resolves `sonnet`/other Anthropic aliases itself and
  pr-hero records what actually ran, instead of pinning and asserting a version internally — an alias
  repoint from Anthropic no longer needs a pr-hero release (#176).
- **Raised the size gate's default line limit**: the engine default (`DEFAULT_SIZE_GATE.maxChangedLines`)
  and the GitHub Action's `max-changed-lines` input both move from `1500`/`1000` to `4000` — an owner
  decision, not a new measurement, because the old defaults were skipping too many real PRs outright.
  The files ceiling (150 engine / 50 action) is unchanged.
- **Renumbered releases to 0.x**: `1.0.0` is now `0.1.0` and `1.1.0` is now `0.1.1` — the public API
  (CLI surface, config schema, GitHub Actions contract) is not yet stable, and the `1.x` numbering
  overstated that. The floating Action tag moves from `@v1` to `@v0`. The `v1` tag itself stays
  **frozen** at the last 1.x release so existing `uses: juanmaagd/pr-hero@v1` workflows keep resolving
  exactly what they always have — they simply receive no further updates. New and existing repos should
  migrate to `@v0`.
- **Release guard**: `.github/workflows/release.yml` now fails fast, before building anything, when the
  pushed tag's version does not match `package.json`'s `version` — see `docs/release-runbook.md`.

### Fixed
- **OpenCode works from the standalone binary**: the compiled binary installed by `install.sh` could
  not use the OpenCode backend at all — admission reported the SDK as "not installed" even when it
  was. pr-hero now loads the SDK's client entry, which has no external dependencies, instead of the
  full index; a load failure now names its real cause; and the compiled-binary smoke that gates CI and
  every release asset exercises this load path (#289).
- **OpenCode free models work again**: OpenCode's free-tier gateway began refusing any turn whose tool
  list lacks `bash` or `read` (`403 … free tier can only be used from within OpenCode`), and pr-hero
  always denies `bash`. On free routes only, those tools now stay visible with OpenCode permission
  `ask`, and pr-hero rejects every permission request automatically, so a step still never executes a
  command; every other route keeps denying them outright. The server attests the posture it launched
  with, and pr-hero refuses to lift the deny when that attestation is missing (#290).
- **OpenCode SDK transport stabilization**: a long tail of correctness fixes surfaced while
  operationalizing the OpenCode runtime — tool-surface enumeration instead of trusting the provider's
  default, text-part harvesting instead of reasoning text, turn boundaries ending at the actual end of
  turn, MCP registry wiring so hunters reach codegraph, credential-projection ordering, a typed session
  wire format with canonical snapshots and fail-closed identity reconciliation, terminal-state
  arbitration and usage-identity dedup, stream-delta dedup by event id, provider SSE refusals filed as
  `runtime_unavailable` instead of a burned format retry, a hunter that never made a tool call now fails
  instead of posting a clean bill, an absent SDK degrading `doctor` instead of crashing it, and resolving
  the SDK correctly from standalone compiled binaries (#117, #123, #125, #129, #130, #140, #143, #144,
  #145, #151, #208, #215, #216, #217, #218, #219, #220, #221, #222, #223, #225, #226, #227, #228, #263,
  #270, #273, #281).
- **Billing and credential correctness**: a `claude-code` route on an API key is now billed as metered
  instead of silently admitted as subscription (#278); the harness no longer performs a per-step
  credential projection the OpenCode transport never reads, which could throw and print a false
  "operator environment" warning (#282); an attempt whose credential projection degrades onto a raw key
  now has its spend fenced instead of going unreserved (#284).
- **`.prheroignore` scoping**: pr-hero's own default exclusions are now scoped to prose files only, so
  executable code inside `docs/research/**` is no longer accidentally excluded from review (#262).
- **In-flight lock released on cancellation**: a cancelled review run no longer leaves the PR's in-flight
  lock held, which had blocked the very next push's review from starting (#163).
- **Re-review checks proof against the reviewed tree**: `proof_refs` are now verified against the tree
  that was actually reviewed (#165).
- **Deduplication no longer discards on similarity alone**: a later claim looking similar to an earlier
  one is no longer treated as permission to drop the earlier finding (#155).
- **CI budget ceiling defaults to unlimited on a subscription route**: a subscription route no longer
  gets silently capped by a budget ceiling meant for metered spend (#160).
- **Subscription cost marked as notional**: a subscription run's reported cost is now clearly labeled as
  a notional list-price figure, not actual cash spend (#177).
- **Install → ready path**: fixed four defects (three found by inspection, one more while fixing them)
  blocking the documented install-then-review path, so a fresh `install.sh` run actually reaches a
  working `pr-hero` (#179).
- **Empty separator row removed**: the report no longer prints an empty separator row for a claim-less
  live finding (#181).
- **Partial review forces full coverage next time**: a review where some hunters or the refuter failed
  (but not all) no longer causes the next review on the same head to skip discovery entirely (#224).
- **Pipeline records why a step failed before its first attempt**: a step that died before spawning now
  carries a redacted failure reason in `pipeline.json` instead of silently discarding it (#271).
- **Re-review recovers carried finding state**: severity, tier, and claim text now carry forward
  correctly on a second review instead of resetting to generic placeholder values (#285).
- **Re-review reports skipped discovery honestly**: a re-review that skips discovery now says explicitly
  that no hunter ran, instead of falsely reporting a clean bill (#286).

## [0.1.1] - 2026-09-04

_Originally published as tag `v1.1.0`; renumbered to `0.1.1` afterward (see "Renumbered releases to 0.x"
above). `0.1.0` below was originally published as `v1.0.0`._

### Added

#### Multi-Runtime Execution Harness (D1)
- **Decoupled StepExecutionHarness**: Extracted provider-agnostic harness (`src/execution/harness.ts`) managing process-group lifecycle (`PGID`), signal escalation (`TERM → KILL → reap`), and terminal proofs.
- **Concurrency & Spend Limiter**: Integrated `concurrency-limiter` and `spend-limiter` with transactional spend reservation ledgers, protecting operators from runaway API spend.
- **Cross-Provider Usage Normalization**: Standardized token usage and cost accounting across models and transports (`src/execution/usage-normalized.ts`).
- **OpenCode SDK Transport Foundations**: Initial client adapter, server launcher, and event-stream mapping for OpenCode runtime support.

#### Security & Isolation Architecture
- **WorkspaceReadBroker**: Canonical path resolution and boundary verification, preventing symlink traversal and reads outside the workspace.
- **CredentialBroker**: Ephemeral credential projection isolating sensitive tokens from agent child processes.
- **Diagnostic Redaction**: Automated scrubbing of sensitive environment variables and credentials from diagnostic error tails.
- **Security Policy**: Added `SECURITY.md` establishing coordinated vulnerability disclosure through GitHub Private Vulnerability Reporting.

#### Distribution, CI & Packaging (Pillar 3)
- **CI Run Directory Upload**: Automatic upload of run artifacts (`findings.json`, `diff.patch`, `report.md`) from GitHub Actions runs, enabling local triage via `pr-hero triage reply`.
- **Automated Floating Major Tag**: Release pipeline now automatically updates the floating `v1` tag upon publishing stable semantic releases.
- **Compiled Binary Smoke Verification**: Added `scripts/compiled-smoke.ts` exercising 18 integrity checks on standalone compiled binaries prior to release artifact distribution.

### Fixed
- **BunFS Asset Resolution**: Corrected asset path resolution inside compiled Bun executables so bundled prompts and skills resolve reliably without filesystem dependencies.
- **Install Script Shell PATH Guidance**: Updated `install.sh` to explicitly instruct operators on exporting `$HOME/.prhero/bin` in the current shell session, preventing `command not found` on fresh installs.
- **Floating Tag Prerelease Exclusion**: Restricted floating major tag updates to stable semantic releases (`^v[0-9]+\.[0-9]+\.[0-9]+$`), preventing `-beta` or `-rc` builds from moving production tags.

## [0.1.0] - 2026-08-25

### Added

#### Core Review Engine & Pipeline
- **Parallel Multi-Agent Hunter Architecture**: Orchestrated fanout of specialized review hunters (`reliability`, `resilience`, `parity`, and `lifecycle`) executing in parallel across repository checkouts and pull request diffs.
- **Specialized Hunter Classes**:
  - `lifecycle`: Specialized state-machine and lifecycle-contract hunter focusing on latches, effects, unmount/cleanup paths, re-entrancy, and resource leaks.
  - `reliability`: Hunter targeting crash bugs, unhandled null/undefined values, type-boundary violations, and exception escapes.
  - `resilience`: Hunter evaluating edge-case degradation, timeout handling, retries, and network/subsystem fault tolerance.
  - `parity`: Hunter ensuring consistency and contract parity across mirrored implementations and platform bridges (triggered via `parity_trigger_paths`).
- **Mechanical Deduplication Stage**: Deterministic deduplication engine (`src/dedupe.ts`) that merges hunter draft findings, normalizes line/symbol ranges, reconciles overlapping candidate claims, and generates unified finding candidates.
- **Adversarial Refuter v2**: High-precision refutation engine (`src/refuter.ts`) evaluating high-severity candidate findings with mandatory own-expansion, visiting referenced proof sites, and actively hunting counterexamples.
- **4-Outcome Refuter Vocabulary**: Refuter verdicts standardizing on a strict 4-outcome vocabulary:
  - `corroborated`: Defect positively verified and supported by adversarial analysis.
  - `refuted`: Finding disproven with explicit, cited code contradiction (dropped from final output).
  - `inconclusive`: Counterexample search yielded no definitive contradiction; finding preserved and assigned to advisory tier.
  - `downgraded-latent`: Real defect mechanism identified but verified to be dormant or unreachable in the current code path; preserved and assigned to advisory tier (never deleted).
  - *(Plus `not_submitted` for findings below the refutation severity threshold).*
- **Deterministic Tiering**: Clean separation of blocking vs. advisory tiers computed strictly in deterministic code (`src/findings.ts`) based on severity, evidence class, and refuter verdicts—never delegated to model discretion.
- **Assistant Posture**: Core design philosophy operating as an intelligent code-review assistant rather than an obstructing merge gate; every report includes an explicit non-blocking disclaimer and CI runs exit 0 on discovered findings.
- **Incremental Re-Review (Item 7)**: Smart verification of prior findings across subsequent pushes (`src/rereview.ts`), validating fixed claims without re-running redundant whole-repo sweeps, avoiding archaeology, and explicitly reporting `unconfirmed` when verification is inconclusive rather than falsely assuming resolution from absence.
- **Reconnaissance Scout Stage (`--scout`)**: Opt-in pre-hunt scout phase (`src/scout.ts`) performing lightweight diff analysis to identify suspicious hotspots and route hunter attention efficiently.

#### Storage & Observability
- **Canonical Product Store (`prhero.db`)**: SQLite-backed canonical database (`~/.prhero/prhero.db`) serving as the durable source of truth for all review runs, structured findings, proof references, hop trails, and debug telemetry.
- **Query Server Daemon**: Local query daemon (`src/server.ts`, `pr-hero server`) providing IPC interfaces and query endpoints for inspecting review history, findings, and telemetry.
- **Historical Migration & Backfill**: Automated migration framework (`src/store.ts`) backfilling legacy run directories and comparison ledgers into the canonical database schema with zero data loss.

#### Configuration System (C5)
- **Two-Layer Person vs. Team Configuration**: Clear hierarchy between operator machine defaults (`~/.prhero/config.json`) and repo-committed team configuration (`<repo>/.prhero/config.json`).
- **Capped Operator Spend Protections**: Non-bypassable protection invariant where team-level configuration can only narrow or lower spend-sensitive knobs (`max_verification_steps`, `max_changed_lines`, `max_changed_files`, disabling `summary.enabled`, `scout`, `post`), preventing repository configs from enlarging the operator's bill.
- **Interactive Configuration Manager**:
  - `pr-hero config`: Read-only inspection displaying every effective key, resolved value, source layer (`repo`, `global`, `capped`, `default`), and file paths.
  - `pr-hero config set` / `unset`: CLI mutations supporting `--person`, `--team`, and `--watch` layer targets.
  - `pr-hero config --edit`: Full-featured interactive terminal editor with buffered drafts, layer switching, Save/Discard actions, and capped ceiling annotations.

#### Distribution & Onboarding (Pillar 1)
- **Cross-Platform Standalone Binaries**: Self-contained compiled executables with zero external runtime dependencies targeting `darwin-arm64`, `darwin-x64`, `linux-x64`, and `linux-arm64`.
- **NPM Global Package**: Published `pr-hero` package on npm for Bun and Node environments.
- **Universal Install Script (`install.sh`)**: One-line curl installer featuring automated platform detection, SHA256 checksum verification, and idempotent shell PATH configuration.
- **Interactive Setup Wizards (`pr-hero init` & `pr-hero setup`)**: Guided onboarding initializing `.prhero/config.json`, scaffolding `gotchas.md`, registering MCP servers, and synchronizing agent skills.
- **Bundled Asset Architecture**: In-binary asset bundling for agent prompts (`prompts/*.md`) and skills via static import manifests, eliminating external path dependencies.
- **System Doctor (`pr-hero doctor`)**: Comprehensive preflight diagnostics verifying Git status, Claude authentication / OAuth tokens, GitHub CLI (`gh`), codegraph availability, and configuration validity across both terminal and CI environments.

#### Terminal User Interface (Pillar 2)
- **Zero-Argument TUI Dashboard**: Interactive root dashboard menu launched by `pr-hero` in interactive TTY sessions with context-aware navigation, doctor status badges, and quick-action shortcuts.
- **Review Confirmation Plan**: Upfront execution plan displaying target branch/PR, diff statistics, participating hunters, refuter settings, and estimated USD cost bands prior to review execution (bypassed with `--yes`).
- **Activity & Run Monitor (`pr-hero activity`)**: Live dashboard showing in-flight review processes, elapsed execution time, PID management, safe process termination (`--kill <pid>`), daily watcher spend tracking, and recent run history.

#### GitHub Actions CI Integration (Pillar 3)
- **Official Composite Action (`action.yml`)**: Reusable GitHub Action referenced via `@v0` for automated pull request code reviews on `ubuntu-latest` and `macos-latest`.
- **CI Step Summary & Outputs**: Markdown summary output formatted for `$GITHUB_STEP_SUMMARY` and machine-readable Action step outputs (`status`, `findings-count`, `blocking-count`, `advisory-count`, `cost-usd-est`, `run-dir`).
- **Spend & Size Safety Gates**: Automated budget guards (`max-changed-lines`, `max-changed-files`, `budget-usd`) skipping oversized or cost-prohibitive PRs cleanly with explicit skip status annotations.
- **CI Automated Scaffolding**: `pr-hero setup --ci` and `pr-hero ci init` commands generating byte-accurate `.github/workflows/pr-hero.yml` configurations, complemented by the `pr-hero-ci-setup` agent skill.

[Unreleased]: https://github.com/cryskai/crysk/compare/v0.14.0...HEAD
[0.14.0]: https://github.com/cryskai/crysk/compare/v0.13.4...v0.14.0
[0.13.4]: https://github.com/cryskai/crysk/compare/v0.13.3...v0.13.4
[0.13.3]: https://github.com/cryskai/crysk/compare/v0.13.2...v0.13.3
[0.13.2]: https://github.com/cryskai/crysk/compare/v0.13.1...v0.13.2
[0.13.1]: https://github.com/cryskai/crysk/compare/v0.13.0...v0.13.1
[0.13.0]: https://github.com/cryskai/crysk/compare/v0.12.0...v0.13.0
[0.12.0]: https://github.com/cryskai/crysk/compare/v0.11.0...v0.12.0
[0.11.0]: https://github.com/cryskai/crysk/compare/v0.10.0...v0.11.0
[0.10.0]: https://github.com/cryskai/crysk/compare/v0.9.0...v0.10.0
[0.9.0]: https://github.com/cryskai/crysk/compare/v0.8.1...v0.9.0
[0.8.1]: https://github.com/cryskai/crysk/compare/v0.7.0...v0.8.1
[0.8.0]: https://github.com/cryskai/crysk/compare/v0.7.0...cc6cdec9
[0.7.0]: https://github.com/cryskai/crysk/compare/v0.6.1...v0.7.0
[0.6.1]: https://github.com/cryskai/crysk/compare/v0.6.0...v0.6.1
[0.6.0]: https://github.com/cryskai/crysk/compare/v0.5.1...v0.6.0
[0.5.1]: https://github.com/cryskai/crysk/compare/v0.5.0...v0.5.1
[0.5.0]: https://github.com/cryskai/crysk/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/cryskai/crysk/compare/v0.3.3...v0.4.0
[0.3.3]: https://github.com/cryskai/crysk/compare/v0.3.2...v0.3.3
[0.3.2]: https://github.com/cryskai/crysk/compare/v0.3.1...v0.3.2
[0.3.1]: https://github.com/cryskai/crysk/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/cryskai/crysk/compare/v0.2.6...v0.3.0
[0.2.6]: https://github.com/juanmaagd/pr-hero/compare/v0.2.4...v0.2.6
[0.2.5]: https://www.npmjs.com/package/pr-hero/v/0.2.5
[0.2.4]: https://github.com/juanmaagd/pr-hero/compare/v0.2.3...v0.2.4
[0.2.3]: https://github.com/juanmaagd/pr-hero/compare/v0.2.2...v0.2.3
[0.2.2]: https://github.com/juanmaagd/pr-hero/compare/v0.2.1...v0.2.2
[0.2.1]: https://github.com/juanmaagd/pr-hero/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/juanmaagd/pr-hero/compare/v1.1.0...v0.2.0
[0.1.1]: https://github.com/juanmaagd/pr-hero/releases/tag/v1.1.0
[0.1.0]: https://github.com/juanmaagd/pr-hero/releases/tag/v1.0.0
