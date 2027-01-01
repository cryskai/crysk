# GitHub Actions Integration

> **The maintained user docs are on [crysk.dev/docs](https://crysk.dev/docs/)** (index for agents:
> [crysk.dev/llms.txt](https://crysk.dev/llms.txt)). Start with the
> [Quickstart](https://crysk.dev/docs/quickstart-github-actions/), and use the
> [Action reference](https://crysk.dev/docs/github-actions/action-reference/) and the
> [error codes](https://crysk.dev/docs/reference/error-codes/). This file is the engine's longer CI guide. It
> stays because tests and links already posted on pull requests point at its sections and error-code anchors,
> and the site is the source for anything that differs.

Crysk reviews every pull request automatically: a multi-agent hunt with adversarial refutation runs
inside a GitHub Actions job, posts findings as PR comments, and writes a step summary. Its commit status
(`crysk`; the legacy `pr-hero` status is no longer posted, so a branch-protection rule on it must move to `crysk`) is a gate by default: blocking findings turn it red, so
require `crysk` in branch protection to block a merge on them. `mode: advisory` keeps it green. See [Gate mode](#gate-mode-the-status-is-the-check).

## Quick path

1. **Add one Claude secret** (Settings → Secrets and variables → Actions → New repository secret):
   `CRYSK_CLAUDE_OAUTH_TOKEN` (your Claude subscription, from `claude setup-token`) or
   `CRYSK_CLAUDE_API_KEY` (an Anthropic API key, billed per token). One is enough. With both set, a run
   uses the subscription unless `credentials.claude` puts `api_key` first (see
   [Configuration, Credentials](configuration.md#credentials)). That is today's Claude CI; for OpenCode
   models, see the end of this list.
2. **Add the one workflow file.** Copy the YAML under [What the workflow does](#what-the-workflow-does)
   to `.github/workflows/crysk.yml`, or run `npx -y crysk setup --ci` (or `crysk ci init`) in a clone of
   your repo, which writes the same template (`uses: cryskai/crysk@v0`). You do not need Crysk
   installed locally: the file is the whole install. The command also checks the GitHub CLI: if `gh` is
   missing or logged out, it prints why the CI loop needs it (`gh secret set`, `crysk status`,
   `crysk triage reply`) and how to fix it, and in a terminal it offers to install it (macOS with
   Homebrew) and to run `gh auth login`; the workflow is written either way. Its next steps print the
   `gh secret set` and `gh variable set` commands for your setup (see [`crysk ci init`](#scaffolding-with-crysk-ci-init)).
   It reviews every push to a pull request, answers a
   `/crysk review` comment (see [Re-review on demand](#re-review-on-demand)), and answers a
   `/crysk override` comment (see [Overriding a red gate](#overriding-a-red-gate)). Do **not** copy this
   repository's own `.github/workflows/crysk.yml`: that file is generated with
   `OWN_CI_WORKFLOW_OPTIONS` so this repo can dogfood the checkout (`uses: ./`,
   `max-changed-lines: 5000`, and a step that pins the pull request head on a comment run).
   `test/packaging.test.ts` asserts each file against its own generator options; it does **not** assert
   the two are byte-identical. The template names every `CRYSK_*` secret it can pass; a secret your
   repository does not have arrives empty and counts as absent, so a Claude-only repository keeps every line.
3. **Write the repository review instructions (optional, recommended).** Put a `REVIEW.md` at the
   repository root (the file name Claude Code Review uses) with the facts a reviewer cannot infer from
   the diff: a deliberate oddity that looks like a bug, an invariant enforced outside the diff, an
   ownership rule a newcomer would break. `npx -y crysk init` scaffolds one when the repo has no
   instructions yet: replace its placeholder lines and delete the `human-attention-required` marker
   line. A repo that already has `.crysk/gotchas.md` can keep it: without a `REVIEW.md`, Crysk reads
   that instead. The hunters and the refuter read the file as facts about the codebase; with
   `materiality_gate` on, the materiality judge also applies its "Not blocking here" rules to blocking
   findings, only for style, naming, test hygiene, generated code and dev scripts (never to logic,
   correctness, data, contract or security findings). With neither file the review runs on the default guidance; a file that exists
   but is empty or still the scaffold fails the run with [`CRYSK-GOTCHAS-MISSING`](#crysk-gotchas-missing).
4. **Commit the file to the default branch.** Comment-triggered runs read the base branch, so the file
   must be there, not only on your feature branch.
5. **Require the check.** In branch protection, require the `crysk` status check (the gate). The legacy `pr-hero` status is no longer posted, so a repository that still requires it is blocked until the rule moves to `crysk`. Do not require the
   `review` job, which stays green even when it finds blocking issues. A private repository on GitHub Free
   cannot require status checks (GitHub returns HTTP 403), so there the gate is advisory in practice.
6. **Open a pull request** from a branch in this repository (not a fork). Crysk comments inline, posts
   a summary review, and writes a `$GITHUB_STEP_SUMMARY` block within a few minutes. If no credential
   secret is set, the run fails red and its step summary lists the commands that set one.
7. **Verify readiness any time** with `crysk doctor` — locally it checks for the workflow file's presence.

To pick the models each step runs on (OpenCode models included, as primary or fallback), set them per role
in the `CRYSK_MODELS` repository variable and add each OpenCode provider's `CRYSK_OPENCODE_*` secret — see
[OpenCode in CI](#opencode-in-ci). You do not need a different Action.

**Upgrading a workflow from before the `CRYSK_*` secrets.** The `anthropic-api-key`, `claude-token`,
`opencode-auth` and `routing` inputs are removed: a workflow that still passes a value in one stops at the
trigger with [`CRYSK-INPUT-REMOVED`](#crysk-input-removed), before anything is installed. Re-run
`npx -y crysk ci init --force` (it rewrites the workflow and prints the commands for the new secrets and
variables), or replace those lines by hand with the `crysk-secrets`, `models` and `credentials` lines of the
template, and set the [`CRYSK_*` secrets](#crysk_-secrets).

## What the workflow does

```yaml
name: Crysk Review

on:
  pull_request:
    types: [opened, synchronize, reopened]
  issue_comment: # `/crysk review` — read from the default branch's copy of this file
    types: [created]

permissions:
  actions: read # admission gate lists this workflow's past runs
  contents: read # actions/checkout
  pull-requests: write # inline comments + review + step summary
  issues: write # resolving/replying on review threads (GitHub models PR conversations as issues)
  statuses: write # commit status updates
  checks: write # admission attempt ledger

jobs:
  review:
    # Same-repo pushes, and comments that start with `/crysk review`, `/crysk recheck` or `/crysk override`. Never reads secrets.
    if: >-
      (github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name == github.repository) ||
      (github.event_name == 'issue_comment' && github.event.issue.pull_request && startsWith(github.event.comment.body, '/crysk review')) ||
      (github.event_name == 'issue_comment' && github.event.issue.pull_request && startsWith(github.event.comment.body, '/crysk recheck')) ||
      (github.event_name == 'issue_comment' && github.event.issue.pull_request && startsWith(github.event.comment.body, '/crysk override'))
    concurrency:
      group: ${{ ((github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name == github.repository) || (startsWith(github.event.comment.body, '/crysk review') && contains(fromJSON('["OWNER","MEMBER","COLLABORATOR"]'), github.event.comment.author_association)) || (startsWith(github.event.comment.body, '/crysk recheck') && contains(fromJSON('["OWNER","MEMBER","COLLABORATOR"]'), github.event.comment.author_association)) || (startsWith(github.event.comment.body, '/crysk override') && contains(fromJSON('["OWNER","MEMBER","COLLABORATOR"]'), github.event.comment.author_association))) && format('pr-hero-review-{0}', github.event.pull_request.number || github.event.issue.number) || format('pr-hero-noop-{0}', github.run_id) }}
      cancel-in-progress: ${{ github.event_name == 'pull_request' }}
    runs-on: ubuntu-latest
    timeout-minutes: 90
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0 # see "Why fetch-depth: 0" below
      - name: Run Crysk
        id: pr-hero
        uses: cryskai/crysk@v0
        with:
          github-token: ${{ secrets.GITHUB_TOKEN }}
          crysk-secrets: |
            CRYSK_CLAUDE_OAUTH_TOKEN=${{ secrets.CRYSK_CLAUDE_OAUTH_TOKEN }}
            CRYSK_CLAUDE_API_KEY=${{ secrets.CRYSK_CLAUDE_API_KEY }}
            CRYSK_OPENCODE_OPENAI_OAUTH=${{ secrets.CRYSK_OPENCODE_OPENAI_OAUTH }}
            CRYSK_OPENCODE_${{ fromJSON(vars.CRYSK_OPENCODE_PROVIDERS || '[]')[0] }}_API_KEY=${{ secrets[format('CRYSK_OPENCODE_{0}_API_KEY', fromJSON(vars.CRYSK_OPENCODE_PROVIDERS || '[]')[0])] }}
            CRYSK_OPENCODE_${{ fromJSON(vars.CRYSK_OPENCODE_PROVIDERS || '[]')[1] }}_API_KEY=${{ secrets[format('CRYSK_OPENCODE_{0}_API_KEY', fromJSON(vars.CRYSK_OPENCODE_PROVIDERS || '[]')[1])] }}
            CRYSK_OPENCODE_${{ fromJSON(vars.CRYSK_OPENCODE_PROVIDERS || '[]')[2] }}_API_KEY=${{ secrets[format('CRYSK_OPENCODE_{0}_API_KEY', fromJSON(vars.CRYSK_OPENCODE_PROVIDERS || '[]')[2])] }}
            CRYSK_OPENCODE_${{ fromJSON(vars.CRYSK_OPENCODE_PROVIDERS || '[]')[3] }}_API_KEY=${{ secrets[format('CRYSK_OPENCODE_{0}_API_KEY', fromJSON(vars.CRYSK_OPENCODE_PROVIDERS || '[]')[3])] }}
            CRYSK_OPENCODE_${{ fromJSON(vars.CRYSK_OPENCODE_PROVIDERS || '[]')[4] }}_API_KEY=${{ secrets[format('CRYSK_OPENCODE_{0}_API_KEY', fromJSON(vars.CRYSK_OPENCODE_PROVIDERS || '[]')[4])] }}
          models: ${{ vars.CRYSK_MODELS }}
          credentials: ${{ vars.CRYSK_CREDENTIALS }}
          profile: ${{ vars.CRYSK_PROFILE }}
          mode: gate
```

`crysk setup --ci` generates this file, with comments explaining each piece — see
`generateCiWorkflowTemplate` in `src/ci/setup.ts`. It writes `.github/workflows/crysk.yml`, unless the
repository already has the pre-rename `.github/workflows/pr-hero.yml`: that file stays where it is, and
`--force` rewrites it in place (no `crysk.yml` appears beside it, because two workflow files would review
every pull request twice; if both exist, setup refuses to write either and `crysk doctor` reports it).
It refuses to overwrite a customized workflow unless you pass `--force`, and it never touches a
`pr-hero-force.yml` scaffolded by an older version (that file keeps working; you can delete it once this
one is on your default branch). The name of the file does not matter to Crysk, so you can also keep
`pr-hero.yml` for good or rename it to `crysk.yml` yourself.

**Upgrading from the `/pr-hero` commands.** The commands are now `/crysk review`, `/crysk review --full`,
`/crysk recheck`, `/crysk override` and `/crysk stop`. The `/pr-hero …` spellings are no longer
commands: a comment that uses them starts nothing. A workflow file scaffolded earlier only starts a run on
`/pr-hero …` comments, so no comment starts a run there: re-run `crysk ci init --force` (or copy the `if:`
and `group:` lines above) to accept `/crysk …`.

The action does the rest: it checks that a credential is set (and fails the run red, with the commands
that fix it, when none is), parses a `/crysk review` comment and checks that its author has write
access, resolves the pull request and its head commit from the event, and uploads the run directory
(see [Triaging a CI review](#triaging-a-ci-review)).

Three choices in the job are load-bearing:

- **Concurrency is per job and keyed on the pull request number.** A workflow-level group keyed on
  `github.head_ref || github.ref` would put every comment on every pull request into one group, because
  `head_ref` is empty on `issue_comment`, so any comment could cancel any in-flight review. A fork's
  push, a comment that does not start with `/crysk review`, and a comment whose author GitHub does not
  associate with the repository as `OWNER`, `MEMBER` or `COLLABORATOR` each get a unique group, so
  those jobs never cancel or replace a review.
- **Only a new push cancels.** The `if:` filter is a prefix, so a near-miss comment ("/crysk review
  please") from an associated author lands in the pull request's group too; cancelling there would kill
  a paid review in flight before the action ignores the comment. A comment run queues instead. A push
  never waits: it cancels whatever is running, a forced review included, because that head is gone;
  comment again on the new head. GitHub keeps one *pending* run per group and a newer run replaces it,
  which is why a stranger's comment never enters the group: it could otherwise replace a maintainer's
  queued review with a run the action then refuses. Known gap: an associated author's later comment (a
  writer's near-miss or second real command, or a read-only member's or collaborator's refused one)
  still replaces a comment run already waiting behind a running review, and `--full` followed by a plain
  `/crysk review` loses the `--full`. Comment again to recover. The job `if:` does not check the
  association, so a writer GitHub reports under another one (a private org member shown as
  `CONTRIBUTOR`) still gets a review, because the action checks the real permission, but in its own
  group, unserialized beside a review already running.
- **Fork pushes are skipped.** GitHub gives fork `pull_request` runs no secrets. A maintainer comments
  `/crysk review` instead; see [Fork pull requests](#fork-pull-requests).

Keep every `with:` line even when you only use Claude: an unset secret or variable expands to empty,
which the Action treats as absent. Deleting the line for the credential you *did* set is what breaks. An
unused provider slot renders as `CRYSK_OPENCODE__API_KEY=` and is skipped.

**A run that cannot start the review still says so on the pull request.** When there is no
model credential, the pull request number or head cannot be resolved, the commenter's permission
cannot be verified, or an install step fails before Crysk starts, Crysk posts one `crysk`
commit status (`error`) and one comment on the pull request. A review that starts and then fails also
does, when the CLI reports an error or every review hunter fails; if the CLI takes the review's lock and then
stops before it reports an outcome, Crysk posts the comment, and its `error` status on the head that lock is on, when that head's `crysk` status is still `pending` or cannot be read. A review cancelled mid-review sets `error` `CRYSK-CANCELLED: not reviewed — /crysk review reviews this head` on its head, so a cancelled gate never stays pending. The `pending` status names its run: in Actions it links to that run's attempt, so the status's link opens the Actions run, and a cancel settles only the pending that names its own run. A `pending` from an older pr-hero, with no run link, is matched by its creation time instead. Without a readable record of the lock, pr-hero posts the comment alone, with no status. A settled status (`success`, `error` or `failure`) stays as the CLI left it. The comment gives the error code, whose fix it is (your configuration, a provider, pr-hero,
or unclassified) and the command that fixes it.
A newer comment replaces the older one from the same author. Crysk removes its earlier outcome comment once a later run has completed a review. A denied or ignored `/crysk review`
comment posts no comment: the trigger reacts to it instead ([Reactions on a command](#reactions-on-a-command)). A review that ran keeps its own status. A size or limits skip sets a `failure`
status in gate mode and none in advisory (see [Gate mode](#gate-mode-the-status-is-the-check)).

### Scaffolding with `crysk ci init`

`crysk ci init` (the same as `crysk setup --ci`) writes the workflow above and, in its next steps, prints the
commands that put your setup where the workflow reads it. It reads your person config
(`~/.crysk/config.json`) first, and prints, never runs:

- `gh secret set CRYSK_CLAUDE_OAUTH_TOKEN` (or `CRYSK_CLAUDE_API_KEY` to bill per token);
- one `gh secret set CRYSK_OPENCODE_<P>_API_KEY` per OpenCode provider your `models` or your `profile` name
  (fallbacks included, the judge's list skipped), and for `openai` also a note that a ChatGPT plan is not
  supported in this Action and needs the Crysk GitHub App;
- `gh variable set CRYSK_MODELS --body "$(jq -c .models ~/.crysk/config.json)"` when your config has
  `models`, the same for `CRYSK_CREDENTIALS` when it has `credentials`,
  `gh variable set CRYSK_PROFILE --body openai` when it has `profile`, and
  `gh variable set CRYSK_OPENCODE_PROVIDERS --body '["DEEPSEEK"]'` with the `<P>` token of each OpenCode
  provider.

Setting a secret or a variable is your call, so nothing is set for you. When your models name more than five
OpenCode providers, or a provider id no `CRYSK_OPENCODE_*` name can carry, it stops before writing anything
and says why: the workflow forwards the keys of at most five providers. A person config the parser refuses
stops it too.

### Reactions on a command

The trigger answers a `/crysk` comment command with a reaction on that comment, and no text reply:

- 👀 (`eyes`): the command is accepted. That is a writer's `/crysk review`, an override that unlocks its gate, and an authorised review on a repository with no credential, which then fails for the credential and says why.
- 👎 (`-1`): the command is refused. The commenter has no write or admin access, or the override is refused: on a fork, or when the lookup cannot say whether the pull request is a fork.
- 😕 (`confused`): a near miss, a comment that starts like a command but is not one, such as `/crysk review please` or `/crysk override --force`. A near miss runs nothing: no permission lookup, no review and no override. Only a comment whose first line is exactly a command runs; lines below it, such as a signature, are ignored.

A commenter whose permission cannot be verified gets no reaction: its run is red, and its error comment explains why. A reaction is best effort. When GitHub refuses one, the run prints one warning, and its decision and exit code do not change. Only the first attempt of the comment's job reacts: a re-run (attempt 2 or later) keeps the decision, notices and exit code of the first attempt and adds no reaction, so the comment keeps the one the first attempt gave.

### Why `fetch-depth: 0`

`actions/checkout`'s default is a **shallow** clone. Crysk computes the pull request's diff range and
commit ancestry from full git history — a shallow clone does not fail loudly here, it makes the review
silently miss context (wrong merge-base, incomplete blame). This is load-bearing, not cosmetic: never
trim it.

## Authentication

| Name | Kind | Required | Notes |
|---|---|---|---|
| `GITHUB_TOKEN` | secret | Yes (auto-provided) | GitHub injects this automatically; the action's `github-token` input defaults to it — you rarely need to set it explicitly. |
| `CRYSK_CLAUDE_OAUTH_TOKEN` | secret | One credential at least | The long-lived token printed by `claude setup-token` (valid ~1 year). Consumes directly from your Claude subscription (Pro/Team/Enterprise) with **zero extra API billing/costs**. Must come from that command — see the warning under Option 1. |
| `CRYSK_CLAUDE_API_KEY` | secret | One credential at least | A standard Anthropic API key, billed per token via your Anthropic Console account. |
| `CRYSK_OPENCODE_<P>_API_KEY`, `CRYSK_OPENCODE_<P>_OAUTH` | secrets | One credential at least | One per OpenCode provider your models use (see [`CRYSK_*` secrets](#crysk_-secrets)). |

Every credential reaches the action through one input, `crysk-secrets`, one `NAME=value` line per secret
(the example below). With no `CRYSK_*` credential (and no Claude or OpenCode login on the runner), the run
fails red before any spend, and its step summary lists the commands that set one (`CRYSK-CRED-MISSING`).
When both Claude secrets are set, `credentials.claude` picks one, the subscription first by default.
Reference every secret **by name** (`${{ secrets.CRYSK_CLAUDE_OAUTH_TOKEN }}`) — never paste a literal key
into the workflow file, a log line, or a PR comment. The action itself follows the same rule: it never
echoes, logs, or truncates a secret value anywhere in its output.

**The old inputs are removed.** `claude-token`, `anthropic-api-key`, `opencode-auth` and `routing` (with
the `CLAUDE_CODE_OAUTH_TOKEN`, `ANTHROPIC_API_KEY` and `OPENCODE_AUTH_JSON` secrets and the
`CRYSK_ROUTING` variable they carried) are read by nothing. They stay declared only so a workflow that
still passes a value in one stops at the trigger, before anything is installed, with
[`CRYSK-INPUT-REMOVED`](#crysk-input-removed) naming the input and its replacement. Move each secret to its
`CRYSK_*` name, and the models per role to the `CRYSK_MODELS` variable (the `models` input), or to the
Crysk platform's model settings on a connected repository. An old input left empty (an unset secret) is not
refused. The old names written inside `crysk-secrets` are not read either, and the trigger prints a warning
naming the `CRYSK_*` secret for each.

### How to obtain and configure credentials

#### Option 1: Claude Subscription OAuth Token (`CRYSK_CLAUDE_OAUTH_TOKEN`)
*Best for developers with Claude Pro, Team, or Enterprise subscriptions.*

1. In your local terminal where Claude Code CLI is installed, run:
   ```bash
   claude setup-token
   ```
2. Authorize via the browser login window.
3. Copy the resulting token string. The command prints it once and reports its
   validity period (~1 year); regenerate it the same way before it lapses.

> **Use only the token this command prints.** Two different credentials are both
> called a "Claude OAuth token", and only this one survives in CI. The session
> token that `/login` leaves in your keychain (or `~/.claude/.credentials.json`)
> expires in **hours** — the CLI hides that locally by silently rotating it with
> a refresh token, which CI does not have. Paste that one into the secret and
> reviews work for about a day, then stop with no error you will notice.

#### Option 2: Anthropic API Key (`CRYSK_CLAUDE_API_KEY`)
*Best for pay-as-you-go per-token billing on an Anthropic Console account.*

1. Go to [Anthropic Console Keys](https://console.anthropic.com/settings/keys).
2. Click **Create Key**, assign a name (e.g. `crysk-ci`), and copy the `sk-ant-...` key.

#### Setting the secret in GitHub

* **Via GitHub CLI (Fast):**
  ```bash
  gh secret set CRYSK_CLAUDE_OAUTH_TOKEN # or CRYSK_CLAUDE_API_KEY
  ```
  Paste the token when prompted. For OpenCode, see the `CRYSK_OPENCODE_*` secrets below.
* **Via GitHub Web UI:**
  1. Go to `https://github.com/<owner>/<repo>/settings/secrets/actions`.
  2. Click **New repository secret**.
  3. Enter Name (`CRYSK_CLAUDE_OAUTH_TOKEN` or `CRYSK_CLAUDE_API_KEY`).
  4. Paste the token into Secret and click **Add secret**.

Then name the secret in the workflow's `crysk-secrets` block (below): a secret the workflow does not pass
never reaches Crysk.

### `CRYSK_*` secrets

The `CRYSK_*` secrets are the only way to pass a
credential: the trigger reads which ones are set, the setup step builds the OpenCode auth file from the
`CRYSK_OPENCODE_*` secrets, and Run Crysk hands the `CRYSK_CLAUDE_*` secrets to the review's credential
choice.

Each credential gets one secret, with one name per kind:

| Secret | What it holds |
|---|---|
| `CRYSK_CLAUDE_OAUTH_TOKEN` | Claude Code subscription: the token `claude setup-token` prints (replaces `CLAUDE_CODE_OAUTH_TOKEN`) |
| `CRYSK_CLAUDE_API_KEY` | Claude Code on an Anthropic API key (replaces `ANTHROPIC_API_KEY`) |
| `CRYSK_OPENCODE_<P>_API_KEY` | An OpenCode provider's API key |
| `CRYSK_OPENCODE_<P>_OAUTH` | A login record the Crysk platform writes for a connected repository (`openai` only). Do not set it yourself: a ChatGPT plan is not supported in this Action (see "A review never renews the login" below) |

`<P>` is the [Models.dev](https://models.dev) provider id in upper case, with `-` and `.` written as `_`:
`deepseek` becomes `DEEPSEEK`, `github-copilot` becomes `GITHUB_COPILOT`, and `wafer.ai` becomes `WAFER_AI`.
Two names are reserved for several Claude accounts: `CRYSK_CLAUDE_OAUTH_TOKEN_<NAME>` and
`CRYSK_CLAUDE_API_KEY_<NAME>`. Crysk does not read them yet, and the run prints a notice when it gets one.

The workflow names each secret it passes. It never passes `toJSON(secrets)`, which would hand every
secret in the repository to the action and to everything the action installs. A secret the repository
does not have arrives empty, and an empty value counts as absent, so one block can list every provider
you might use:

```yaml
      - uses: cryskai/crysk@v0
        with:
          crysk-secrets: |
            CRYSK_CLAUDE_OAUTH_TOKEN=${{ secrets.CRYSK_CLAUDE_OAUTH_TOKEN }}
            CRYSK_CLAUDE_API_KEY=${{ secrets.CRYSK_CLAUDE_API_KEY }}
            CRYSK_OPENCODE_DEEPSEEK_API_KEY=${{ secrets.CRYSK_OPENCODE_DEEPSEEK_API_KEY }}
            CRYSK_OPENCODE_OPENAI_OAUTH=${{ secrets.CRYSK_OPENCODE_OPENAI_OAUTH }}
```

What the action does with the input:

- **Only three steps see the values: the trigger, the setup step and Run Crysk.** The installers do not.
  Each step's shell pipes the input to its script on stdin (`src/ci/trigger.ts`, `src/ci/setup.ts`,
  `src/ci/run.ts`) and starts it with the variable emptied, so no process the step spawns inherits the
  values. The trigger keeps only whether a credential is there. Run Crysk hands the Claude values to the
  review's credential choice, never through the environment: the Claude CLI child gets exactly the
  chosen credential under its own variable, and a job-level `ANTHROPIC_API_KEY` or
  `CLAUDE_CODE_OAUTH_TOKEN` is not read.
- **Every value is masked** with `::add-mask::` before anything else is written. That includes the
  strings inside a decoded `_OAUTH` record, which GitHub would not otherwise know are secret.
- **Later steps learn only what exists**, through the step's outputs: `crysk-secrets` (the names
  kept), `claude-credentials` (`subscription`, `api_key`), `opencode-providers` (the `<P>`
  tokens) and `opencode-auth-file` (`true` when it wrote the OpenCode auth file, which also installs the
  OpenCode CLI). Nothing is written to `GITHUB_ENV`.
- **The step fails** with `CRYSK-CRED-UNUSABLE` (`malformed_payload`) and names the secret when:
  - an `_OAUTH` value is not padded standard base64, does not decode to a JSON object, or decodes to a
    record whose `type` is not `oauth`;
  - one name has a value on two lines;
  - a line is not `NAME=value`, which is usually a base64 value that wrapped onto a second line.
- **Other names are ignored**, each with a notice. A `CRYSK_` name is named in the notice. Any other
  name is reported by its line number only, because it may be part of a value.

#### How the OpenCode secrets become the auth file

The setup step builds OpenCode's `auth.json` from the `CRYSK_OPENCODE_*` secrets, in the same place and
with mode `0600` (`$XDG_DATA_HOME/opencode/auth.json`, or
`~/.local/share/opencode/auth.json`):

- **Only the providers your models use.** The step reads the `opencode:` models in the `models` in
  effect (the `models` input, or the platform's on a connected repository), every role and every fallback,
  and writes one record per provider. A secret for a provider no model names is not read. The judge runs
  only `claude:` models, so an `opencode:` model listed for `judge` adds nothing. With no `models`, the step
  writes nothing from these secrets. An OpenCode model given only in the `model` input gets no record:
  name it in `models`.
- **`_API_KEY`** becomes OpenCode's own API record, `{"type": "api", "key": "…"}`.
- **`_OAUTH`** is the provider's login record, decoded and written whole, refresh token included. A review's
  OpenCode never reads that file: the credential broker hands it a copy of the record in a directory of its
  own, and for a provider which rotates its refresh token that copy's refresh token is empty (see "A review
  never renews the login" below).
- **`_OAUTH` is read for `openai` only, for now.** That is the one login Crysk can project, and the one the
  Crysk platform writes for a connected repository. An `_OAUTH` secret for another provider your models use
  fails the step with `CRYSK-CRED-UNUSABLE`, naming the secret and telling you to set that provider's
  `_API_KEY` instead.
- **Subscription first.** When `openai` has both `CRYSK_OPENCODE_OPENAI_OAUTH` and
  `CRYSK_OPENCODE_OPENAI_API_KEY`, the subscription builds the record and the API key is not used.
- **The bill follows the secret.** An `openai` model on `CRYSK_OPENCODE_OPENAI_API_KEY` is billed per
  token like any other API key. Before, an `openai` model was always taken for the ChatGPT subscription,
  so an API key in its place was refused.
- **The choice is recorded.** The step prints a notice per provider naming the secret it used and the one
  it left unused, and writes `crysk-credentials.json` beside `auth.json`: names and kinds only, never a
  value. The review reads that file to bind each OpenCode model to the right kind of credential. An
  auth file the step did not build (a self-hosted runner's own) has no such record, and an `openai`
  record there is taken for the subscription.
- **A provider your models use with no secret** gets a notice naming both secret names it looked for.
- **When no `CRYSK_OPENCODE_*` secret serves your models**, the step writes no auth file and leaves one
  already on the runner alone, so a self-hosted runner can keep its own OpenCode login.

**A review never renews the login.** OpenAI issues a new refresh token on every renewal and refuses the old
one afterwards, and a run cannot write a renewed token back to the GitHub secret. A review that renewed the
login would spend the stored record and lose the new one with the run's copy, so every later review would fail
to authenticate. So the review's copy of an `_OAUTH` record carries no refresh token (for a provider that
rotates it), a review refuses to start when the access token expires within two hours, and a step refuses a
login that has already expired (`CRYSK-CRED-UNUSABLE`, `subscription_expiring`). On a repository connected to
the Crysk platform, the platform renews the login ahead of time, on your runner (see
[Subscription logins](#subscription-logins)).

In a workflow you manage yourself nothing renews the secret, so **a ChatGPT plan is not supported in the
open-source Action**. Use an OpenAI API key (`CRYSK_OPENCODE_OPENAI_API_KEY`), or the Crysk GitHub App for a
ChatGPT plan. See [Use OpenAI models](https://crysk.dev/docs/github-actions/openai/).

A configuration whose models name several OpenCode providers runs each model on its own provider's secret,
through its own OpenCode server that sees only that provider's record (see "Several OpenCode providers in
one review" in [configuration.md](configuration.md)).

## OpenCode in CI

Leave `CRYSK_MODELS` unset to keep today's Claude CI: every step runs the model its prompt declares, on the
Claude CLI. To run OpenCode models, as the first model of a role or as its fallback, you set three things.
The Action is backend-agnostic: the next provider is data (a model name and a secret), not a new input.

### Wire it

1. **Repository variable `CRYSK_MODELS`**: the `models` object of a person config, from role to an ordered
   list of models (roles, names and effort are in
   [Configuration, Models](configuration.md#models)). It is public, so never put a credential in it; a model
   name that looks like one is refused. An OpenCode model is `opencode:<provider>/<model>`, with the model
   id `opencode models <provider>` lists:

   ```bash
   gh variable set CRYSK_MODELS --body '{"default": ["opencode:deepseek/deepseek-v4-flash"]}'
   ```

   That runs every step on DeepSeek, the refuter and the summarizer included. The materiality judge runs only
   on Claude, so with no Claude step and no `models.judge` it stands down. A mixed setup, with the hunters on DeepSeek falling back to Claude and the refuter on Claude:

   ```bash
   gh variable set CRYSK_MODELS --body '{"default": ["opencode:deepseek/deepseek-v4-flash", "claude:sonnet-latest"], "refuter": ["claude:opus-latest"], "summary": ["claude:haiku-latest"]}'
   ```

   Any step left on a `claude:` model needs a `CRYSK_CLAUDE_*` secret in the same run.
2. **One secret per OpenCode provider**, `CRYSK_OPENCODE_<P>_API_KEY`, `<P>` being the provider id upper
   case with `-` and `.` as `_` (see [`CRYSK_*` secrets](#crysk_-secrets)). OpenAI runs on
   `CRYSK_OPENCODE_OPENAI_API_KEY`; a ChatGPT plan is not supported in this Action and needs the Crysk
   GitHub App:

   ```bash
   gh secret set CRYSK_OPENCODE_DEEPSEEK_API_KEY   # paste the key when asked; never echo it
   gh secret set CRYSK_OPENCODE_OPENAI_API_KEY
   ```

3. **Repository variable `CRYSK_OPENCODE_PROVIDERS`**: a JSON array of the `<P>` tokens whose API keys the
   workflow forwards, at most five:

   ```bash
   gh variable set CRYSK_OPENCODE_PROVIDERS --body '["DEEPSEEK"]'
   ```

   The scaffolded workflow has five slot lines after the fixed ones. Slot `i` reads the `i`-th token and
   forwards `CRYSK_OPENCODE_<token>_API_KEY` by that exact name, so the action never receives any other
   secret; an unused slot renders as `CRYSK_OPENCODE__API_KEY=` and is skipped. `CRYSK_OPENCODE_OPENAI_OAUTH`
   has its own fixed line, which stays empty in a repository you manage yourself, so an OpenAI API key
   needs its token here: `OPENAI`. A repository connected to the Crysk platform gets the same five slots filled from the
   platform's `opencode-providers` dispatch input instead, from the review's models.

`crysk ci init` prints all three commands from your person config (see [`crysk ci init`](#scaffolding-with-crysk-ci-init)).
The setup step writes the models to `$HOME/.crysk/config.json` on the runner (person layer) and builds
OpenCode's `auth.json` from the secrets, `0600`, for the providers the models name
([How the OpenCode secrets become the auth file](#how-the-opencode-secrets-become-the-auth-file)). It never
writes the repository's `.crysk/config.json`, whose parser refuses `models`. A value the parser refuses in
either variable, malformed JSON included, fails the run with [`CRYSK-CONFIG-INVALID`](#crysk-config-invalid).

### Pin 1.19.6

The Action installs OpenCode CLI **1.19.6** in its own step, only when the setup step wrote an OpenCode
auth file from the secrets **or** the models in effect name an `opencode:` model (a free model needs no
credential, and a self-hosted runner may have its own login). It never uses `latest`. The install appends
`$HOME/.opencode/bin` to `GITHUB_PATH` so a **later** step (Run Crysk) sees the binary — the install step
itself is not the review. Claude-only CI (no `opencode:` model) skips this install and still starts.

The Claude Code CLI is installed on every run that reviews, unless the run is known to send no step to it:
a repository connected to the Crysk platform whose models have a `default` and name only `opencode:` models,
fallbacks and `judge` included, with no `model` input. Every other run installs it, a standalone run with
OpenCode-only `CRYSK_MODELS` included.

### openai vs deepseek

| Secret | CI outcome |
|---|---|
| A non-openai `CRYSK_OPENCODE_<P>_API_KEY` (tested: **deepseek**) | Metered: an invoice route, not an unlimited subscription, so the platform's dollar limits (Review > Limits) can skip it. |
| `CRYSK_OPENCODE_OPENAI_API_KEY` | Metered, billed per token like any API key; the platform's dollar limits apply. |
| `CRYSK_OPENCODE_OPENAI_OAUTH` | A ChatGPT login the Crysk platform manages. Do not set it yourself: this Action cannot keep one valid. With both OpenAI secrets set, the login is used. |
| An `_OAUTH` secret for another provider your models use | **Refused**, naming the secret: only OpenAI's subscription can be projected. Set that provider's `_API_KEY`. |
| Several OpenCode providers in one run | Supported: each model runs through its own OpenCode server, projected with only its provider's record ([configuration.md](configuration.md), "Several OpenCode providers in one review"). |
| `claude:` models beside OpenCode ones | Supported. Pass a `CRYSK_CLAUDE_*` secret beside the OpenCode ones. |

### Edges

- **Fork pushes** skip: GitHub does not give fork `pull_request` runs repository secrets. The review
  job `if` never reads `secrets`. A maintainer's `/crysk review` comment reviews a fork — see
  [Fork pull requests](#fork-pull-requests).
- **OpenCode-only** (only `CRYSK_OPENCODE_*` secrets, no Claude secret) counts as a credential and
  reviews, as long as no step runs a `claude:` model. With `materiality_gate` on, the judge runs on its
  profile's judge model: on `claude` it joins the plan only when `models.judge` names it or another step runs
  on Claude, and then needs a Claude secret; on `openai` it runs on Terra with the OpenAI secret. A plan that sends a step to the Claude CLI with no Claude
  credential stops before it spends.
- **`profile: openai`** (the `profile` input from `vars.CRYSK_PROFILE`, or the platform, which sends it only
  to an engine that lists `profile` in `X-Crysk-Capabilities`) runs every step on OpenAI through OpenCode. It needs
  `CRYSK_OPENCODE_OPENAI_API_KEY` (or the login the Crysk platform manages) and installs the OpenCode CLI. On a
  repository connected to the platform it also skips the Claude CLI, unless a `models` entry names a Claude
  model or a custom `agents_dir` may apply; a standalone workflow still installs the Claude CLI, unused. See
  [Profiles](configuration.md#profiles).
- **Mismatch fails closed:** an OpenCode model with no secret for its provider gets a notice at setup, and
  then the review **fails** for that provider's missing record ([`CRYSK-CRED-UNUSABLE`](#crysk-cred-unusable)),
  rather than skipping as a clean review, unless the provider serves that model free.
- **48 KB** is the GitHub variable size cap for `CRYSK_MODELS`; a `models` object is far smaller (at most
  three models per role).

## Token permissions

The workflow's `permissions:` block needs six scopes, each for a specific reason:

- **`contents: read`** — `actions/checkout` needs to read repository contents.
- **`pull-requests: write`** — posting inline findings, the summary review, and the step summary.
- **`issues: write`** — resolving and replying on review threads. GitHub's API models every PR
  conversation as an issue thread, so this scope is required even though nothing here touches an issue.
- **`statuses: write`** — updating the PR commit status context (pending, success, failure, error).
- **`checks: write`** — durable CI admission ledger (attempt reservations and terminal outcomes on Check Runs).
- **`actions: read`** — the admission gate lists this workflow's past runs (`gh run list`). A public
  repo serves that without the scope, so a missing grant only fails on a private repo, with HTTP 403.

The workflow token may also be unable to resolve review threads, even with `issues: write`. GitHub returns
`Resource not accessible by integration` for that mutation, and the log says so once per run. The
verified-gone reply is still posted, and the gate is unaffected: the thread stays open for a person to close.
In [platform mode](#platform-mode) the run reports those threads to the Crysk platform, which resolves them with
the Crysk App's installation, so the runner's token keeps its permissions. Without the platform, the limitation
stands.

## Platform mode

When the Crysk platform dispatches a run, the action posts as the Crysk App's bot instead of
`github-actions[bot]`. Platform mode is on only when the event is `workflow_dispatch` **and** the
dispatch input `dispatch-id` is non-empty; the platform's workflow stub sets both. Every other run is
**standalone** and is unchanged: the step is skipped and the `github-token` input (default
`github.token`) is used exactly as before.

In platform mode a `Connect to Crysk` step runs first, before the trigger:

1. It asks GitHub for the run's OIDC token with audience `crysk`.
2. It sends that token to `https://api.crysk.dev/runs/token` with the dispatch id (recorded by the
   platform), and receives a repo-scoped installation token and the login that token posts as.
3. It masks the tokens in the log and hands the installation token to the trigger, run, publish and
   cancel-settle steps in place of `github.token`. The publish and cancel-settle steps take a freshly
   exchanged token (see below).

The platform URL is fixed in the engine. It is not an input and not an environment variable, because
anyone with write access can dispatch with arbitrary inputs and the OIDC token must never go to a server
they pick.

Platform mode never falls back to `github.token`. Any failure turns the job red with an error that names
the cause, and no review runs:

- **No `id-token: write`** — the workflow's `permissions:` lacks it, so GitHub issues no OIDC token.
- **HTTP 401** — the token was not issued for audience `crysk`.
- **HTTP 403** — the workflow is not the platform stub on the default branch, or the repository is not
  connected or not set up.
- **HTTP 409** — this OIDC token was already exchanged. The platform keys the exchange on the OIDC token's
  id, not on the dispatch id; each exchange needs a newly requested OIDC token, which the step always
  asks GitHub for.
- **HTTP 429** — the platform rate-limited the exchange.
- **Network or malformed reply** — the exchange could not complete.
- **The token could not be handed on** — the step could not write `GITHUB_OUTPUT`; the run fails rather than
  continue on `github.token`.

The platform's own `message` is included in the error. No token is ever printed.

Two consequences follow from the posting identity and from the token's life:

- **Who the gate trusts.** The gate and the review read a summary, finding or outcome comment only from a
  bot login (`github-actions[bot]` or a GitHub App's bot, such as the Crysk App's), a login in
  `ci_trusted_actors` as the default branch lists it, and, in platform mode, the login the platform returned
  in the exchange reply (`github_actor`, the Crysk App's bot). The step hands it to `Run Crysk` as
  `CRYSK_PLATFORM_ACTOR`; a standalone run never sets it, and a reply without a plausible login adds
  nothing. The run's actor (`GITHUB_ACTOR`, whoever triggered the event) is not a marker author: a marker
  they type counts for nothing. Their triage replies and `/crysk` commands count as before, judged by their
  permission on the repository.
- **The token's life.** GitHub App installation tokens last about an hour, and a review may run up to 75
  minutes. So the publish step and the cancel-settle step do not reuse the first token: a `Refresh the Crysk
  token` step runs the same script again right before each. Every run of the script requests a NEW OIDC
  token from GitHub, so the platform (which refuses a second exchange of the same OIDC token) exchanges it
  again, and they prefer its result. The `Run Crysk` step itself keeps the token it started with, so a
  review that runs past the hour can still fail its own terminal post; the publish step then reports it
  with the fresh token.

### PR comment commands

A platform-managed repository's workflow stub listens only to `workflow_dispatch`, so the platform reads
the pull request comments instead. It checks that the comment's first line is exactly a command and that
its author has write access, then dispatches the run:

- `/crysk review` and `/crysk review --full`: a forced review, as standalone.
- `/crysk recheck`: a forced review plus the CI adjudicator, as standalone. Its rulings are posted as the
  Crysk App's bot, and a ruling counts when that bot also posted the finding it rules on (see
  [Rechecking a dismissal](#rechecking-a-dismissal)).
- `/crysk override`: no review runs. The run writes the same `success` status and audit comment a standalone
  override writes, naming the commenter, on the head the comment was made on. If the pull request has new
  commits by the time the run starts, the override is refused with a notice and nothing is written; comment
  it again. An override reports no round to the platform and uploads no trace.
- `/crysk stop`: starts nothing, as standalone. The admission gate of every later automatic run reads it.

The command reaches the run in the platform's token-exchange answer (`command`, with the override's actor
and head), never as a dispatch input: anyone with write access can dispatch the workflow by hand with any
inputs. A dispatch without it is an ordinary review.

**Loop policy.** The dashboard lets an organization, or one repository, choose whether `/crysk override` is
allowed at all, and whether the review-loop agent may override or force a review without asking its user
first. With overrides turned off, the platform refuses the comment with 👎 and dispatches nothing. With
forced reviews left to the agent, the platform also caps the forced reviews one pull request may start,
for everyone who comments, since an agent's comment cannot be told from its user's. The token-exchange
answer carries the policy (`loop_policy`), the run writes it into the summary comment's admission block,
and `crysk status --json` reads it from a bot's summary only and reports `policy.allows.override` and
`policy.allows.review` for the current head. Those two are computed by the engine from a closed list of
gate situations: a forced review past a size or cost limit, a finding accepted unfixed (`deferred` or
`misclassified`) and a review that keeps failing are never left to the agent. A standalone repository, or
one whose summary predates the policy, reads the defaults, where the agent asks.

What the agent does with "auto" follows one rule (the loop skill's "Review or override: pick one"). It asks
for a review when the unreviewed change holds new logic, state, concurrency, auth or security edits, a
non-trivial refactor, code no finding asked for, or a fix it has not seen its test fail without. It
overrides only when the change just fixes the findings the last review raised, each with a test that fails
without the fix, and no blocking finding is open. When the rule picks a command the policy does not allow,
the agent asks you; it never posts the other one because it is allowed.

Only the two platform checks are enforced: a refused override and the forced-review cap. The two agent
settings are advice to the agent, not a control: it comments as its user, and anyone with write access
can edit the summary the policy is read from. A change in the dashboard reaches open pull requests through
the platform, which rewrites the policy in the summary of each one it has reviewed, within a minute or so,
and later on one with a review still running. To stop overrides at once, turn overrides off: the platform
refuses them from that moment, whoever comments.

### Review configuration

Review settings live on the Crysk platform. The exchange reply carries them as
`config: { person: {...}, repo: {...} }`, split by the engine's own per-key rules: `person` holds the keys
whose direction is `person` or `capped` (including `models` and `credentials`), `repo` the keys whose direction
is `repo`.
The action applies them on the runner, so the engine's usual two-layer read resolves them against the
repository's own `.crysk/config.json` with the same per-key rules a local run uses. Either object may be
empty, and an empty one writes nothing and changes nothing. The values are validated on the platform, but
the engine's own parsers re-check them on the runner and stay the authority.

- **`person`** is the runner's personal config layer. It is written to the personal config file
  (`$HOME/.crysk/config.json`, or `$HOME/.prhero/config.json` when that is the one that exists), validated
  whole by the engine's person parser first. A non-empty `person` wins whole over the `models` and
  `credentials` inputs: they are not even read, and the step prints a warning when either holds a value. With
  an empty `person`, the inputs apply as on a standalone run. Platform models that name `opencode:` install
  the OpenCode CLI and build the auth file from the `CRYSK_OPENCODE_*` secrets, exactly as the input does,
  and the no-credentials message names OpenCode's credential for them. The platform's workflow fills the
  OpenCode provider slots of `crysk-secrets` from its own `opencode-providers` dispatch input. In platform
  mode the personal file belongs to the run: it is rewritten from the layer in effect, and removed when there
  is nothing to write, so a file an earlier run left on a runner whose `HOME` outlives the job is never read as
  this run's layer. A `post` the platform sets (in `person`, or in a `repo` layer that is delivered) applies:
  the run step then leaves out `--post`, which would otherwise outrank the config, so the `post` input no
  longer forces it.
- **`repo`** is used **only when the checked-out repository has no repo config file of its own** (the
  file the engine's repo reader opens: `.crysk/config.json`, or the pre-rename `.prhero/config.json`). It
  is then written to a `0600` temp file under the runner's temp directory, outside the workspace, and the
  run step hands it to the CLI's existing `--config` flag, which repoints the repo layer and nothing else.
  The checkout is never written to. When the repository has its own file, that file wins whole,
  `config.repo` is ignored, and the log says so with a `::notice::`.

A configuration that cannot be applied turns the job red and no review runs, because a review with the
wrong limits is worse than no review: a malformed `config` in the reply, a value the engine's parser
refuses, or a file that cannot be written. The error names the layer and the key or file, never a value
and never a token. The refresh steps, which run after the review and never use the configuration, ignore
the `config` in their response. Standalone runs never reach any of this.

### Run reports

In platform mode every finished run is also reported to the platform, so it is recorded and priced there. The
`Connect to Crysk` step and each refresh step also output the exchange's `run-token` (masked like the
installation token). A `Report to Crysk` step right after `Publish Crysk outcome` posts to
`https://api.crysk.dev/runs/report` with the newest run token (the refresh step's, else the first
exchange's). It runs unless the job was cancelled, so a failed or skipped review is reported too, and
only when the run is platform-dispatched and a run token exists; a standalone run never reaches it.

The report body is metadata only: the action's `status` as `outcome`, the PR number, the head and base shas, the
run status, schema and engine versions, the model, the blocking and advisory counts, the token and wall-time
totals, and one row per agent (key, model, tokens, duration, attempts, status). It never carries findings,
claims, summary text, hop trails or any other text that can quote your code. It carries **no dollar figure**:
the engine computes none, and the platform prices the run from the facts below.

The run's `usage` and each agent row also carry, when `pipeline.json` has them, the token split `tokens`:
`{ input_uncached, input_cache_read, input_cache_write, output }`, where `output` includes reasoning tokens, and
each key is sent only when the engine measured it. An agent row sums the steps it owns: every `refuter-<id>` step
goes to `refuter`, `summarizer` to `summary`, `verify-<id>` to `verifier`, `adjudicate-<id>` to `adjudicator` and
`hunter-<key>` to `<key>`. Steps no row owns, such as the warmups, count only in the run's totals.

The body always carries `usage_facts`, what each model request measured, for the platform to price: a table of
steps, a table of routes (provider, the model id exactly as the provider reported it, and the credential kind
`api`, `subscription` or `free`), one tuple per request with its disjoint token counts (uncached input, cache
read, cache write at the default lifetime, cache write at the one-hour lifetime, visible output, reasoning),
`remainders` for what the provider's own summary counts beyond those requests, and `gaps` for attempts whose
per-request facts could not be read. It holds identifiers and integers only, so it travels in metadata-only
mode too. A missing or malformed figure leaves out that field and nothing else. A review whose run directory the action never published
(skipped, size-gated, failed before writing, and the cases in the known gap under "Downloading the run
directory": every hunter died, a fatal error, a cancelled job) is reported with zero counts and usage, even
if the CLI wrote a `findings.json` that run, from the head the trigger resolved; an empty status
is reported as `error`.

The report never fails the job. A platform that is down, a rejected token (HTTP 401) or a rejected field
(HTTP 400, with the API's message) prints a `::warning::` naming the status and message and the step exits
0. A repeat of the same run attempt is answered as already recorded and is not an error.

#### Findings upload

Right after the report is accepted, the same step posts the run's findings to
`https://api.crysk.dev/runs/findings` with the same run token. The body is exactly
`{ "schema_version", "findings" }`: the `findings` array of `findings.json`, each object as the engine
wrote it (in `full` mode; see below), and nothing else. `debug.refuted`, `debug.deduped`, the summary and the telemetry are never
sent. A run with no `findings.json` (including every case where the action published no run directory),
an unreadable one, or zero findings sends nothing, and a failed report sends nothing either, since the
report creates the run the findings attach to. At most 500 findings are sent: the first 500 in the
engine's order, with a `::warning::` saying how many more were dropped.

**Metadata-only repositories never send code.** Every token exchange (`Connect to Crysk` and the refresh
steps) returns the repository's `data_mode`, and the step outputs it as `data-mode` (only `full` or
`metadata_only`; a missing or unrecognised value is treated as `metadata_only` and a `::notice::` says so).
The report step reads the same exchange as its run token: the refresh after the run when it ran, else the
first, so a repository switched to `metadata_only` during a long run is honoured. In `full` mode each finding is sent whole, as described above. In
`metadata_only` mode each finding is reduced on the runner to `id`, `category`, `path`, `line`, `severity`,
`tier`, `hunter`, `evidence_class`, `refuter_verdict`, `causal_disposition`, `root_cause_id` and
`hops_used`: never the `claim`, `proof_refs`, `hop_trail`, `symbol`, `dedupe_key`, `materiality` or any key
not on that list. The count, order and 500 cap are unchanged.

The platform encrypts what it receives in `full` mode and also applies each repository's mode on its side.
It answers 200 with `{ stored, recorded, mode }` (`recorded: false` is a
repeat of the same upload and is not an error). Like the report, the upload never fails the job: HTTP 409
(the run was not reported first), 401, 400 (with the API's message), 413 (too large) or a network error
prints a `::warning::` naming the status and message, never the token, and the step exits 0.

### Review traces

In platform mode every run also sends the platform its full trace, so a review can be studied after the
runner is gone, a failed one above all. An `Upload the Crysk trace` step runs after `Report to Crysk` and
after the cancelled-run token refresh, on **every** outcome (`always()`): a reviewed run, a run where every
hunter failed, a fatal error, an admission refusal such as a missing provider credential, and a cancelled
job. It runs only when the run is platform-dispatched and a run token exists; a standalone run never
reaches it and sends nothing anywhere.

**What is sent.** One OpenTelemetry trace in OTLP/JSON (`ExportTraceServiceRequest`), following the
OpenTelemetry GenAI semantic conventions; the message JSON follows the v1.41.0 schema (the conventions are
still in Development, so the engine pins that version and records it as `crysk.genai.semconv`):

- a root span `invoke_workflow crysk.review` with the outcome, `run_status`, the `CRYSK-*` code (the one the
  publish step renders), the CLI's error class, the PR number, the head sha and the engine version, plus every
  field of `pipeline.json` (consolidation and the rest of its stage records), `findings.json` (each
  finding's tier and refuter verdict, the dedupe merges, the root causes) and `cli.json` as `crysk.pipeline.*`,
  `crysk.findings.*` and `crysk.cli.*` attributes;
- an `invoke_agent <step>` span per pipeline step, carrying every field of that step's `pipeline.json` row as
  `crysk.step.*` (route, effort, status, attempts, each fallback model in `model_attempts`, usage,
  reservations, failure);
- a `chat <model>` span per attempt, with `gen_ai.provider.name`, `gen_ai.request.model`,
  `gen_ai.response.model`, `gen_ai.response.finish_reasons`, the token usage (`gen_ai.usage.input_tokens`
  including the cache, `gen_ai.usage.output_tokens` including reasoning, the cache read and creation and the
  reasoning tokens apart) and the attempt's evidence and settlement as `crysk.attempt.*`. The trace carries
  no dollar figure: the platform prices the run from the report's usage facts;
- for an OpenCode attempt, whose capture records each model turn, an `attempt <step>#<n>` span instead,
  carrying the attempt's status, evidence and total usage as `crysk.*` attributes only, and under it one
  `chat <model>` span per turn with that turn's own times, response model, finish reason and token usage,
  and `crysk.turn.number`. Only the turns are generations, so a backend can attribute time and tokens to
  single turns. The first turn carries the prompt, each turn its own
  answer;
- an `execute_tool <tool>` span per tool call the model made, read from the Claude CLI session transcript
  or the OpenCode capture, with `gen_ai.tool.name`, the call id, its timing and whether it failed, under
  the turn that made it. A metadata trace has them too, without the arguments and result (see below).

Every span has its start and end time, from the attempt's settlement record and the transcript. An attempt
still running when the job was cancelled has settled nothing, so its `chat` span comes from the request plan
it froze at spawn (`steps/evidence.<step>.attempt<n>.request.json`): its route's model and provider, from the
file's time to the trace step, with `crysk.attempt.status` `unsettled`. The body is
`{ schema: "crysk.trace.v1", outcome, code, content, truncated, otlp, transcripts }`, gzip-compressed, posted
to `https://api.crysk.dev/runs/trace` with the newest run token (the cancelled-run refresh's, else the
publish refresh's, else the first exchange's). When the run published no run directory (every hunter
failed, a fatal error, a cancelled job), the step reads the directory the CLI recorded in the outcome
directory as soon as it created it. With no run directory at all (a refusal before the review started), the
trace is the root span alone, built from `cli.json`.

**Content and `trace_content`.** Content means the system prompts, the prompts, the model's answers (its
thinking included when the transcript recorded it), tool call arguments and results, error text, and the
raw per-attempt transcripts (the Claude CLI session JSONL and the OpenCode capture) the trace was built from.
The platform decides whether a run's trace may carry it: every token exchange returns `trace_content`, and
the step outputs it as `trace-content` (`true` only when the platform sent exactly `true`; anything else,
or nothing, is `false`). The trace step reads the value from the same exchange as its run token. With
`false` the trace carries metadata only: no content attribute, no status message, no transcript, and no
attribute that is more than one word. The step then reads no prompt or output file and holds no transcript
whole: it scans each Claude session line by line, at most 4 MiB at a time (a longer line is skipped), and
parses each OpenCode capture (at most 4 MiB, as its writer caps it), keeping only each tool call's name, id,
times and status, the finish reason and the response model. So a metadata trace has the same spans as a
trace with content, with no content on them. Each finding keeps only the fields the findings upload keeps for a
`metadata_only` repository (never its `symbol`, `dedupe_key`, `hop_trail` or `proof_refs`), and the
refuted, merged and root-cause records become their counts. Today the platform answers `true` for a `full` repository and `false`
for a `metadata_only` one, and strips content again on its side. Every string in the OTLP document, a
single word as much as a prompt (a bare key is one word), passes the engine's secret redaction on the
runner before it is sent, and so do span names. The Claude session transcripts are the copy the CLI already
redacted; the OpenCode capture is redacted again by key, so a value under a credential-like name
(`apiToken`) never leaves.

**Size.** The platform accepts at most 25 MB compressed and 200 MB uncompressed. A larger trace drops the
transcripts, the largest first, then the content, and sets `truncated: true`; the metadata always stays. A
trace too large even then is not sent, with a `::warning::`. The step serializes and compresses the OTLP
document and each transcript once, as separate pieces of one gzip stream, so both sizes of any choice of
transcripts are exact and nothing is encoded twice; content whose text alone passes 200 MB is not built
past that point. Eight 30 MB Claude sessions peaked at about 1.5 GB of memory with content, and at
under 0.2 GB without, their 10,000 tool calls scanned.

The trace never fails the job; the step is also `continue-on-error`, so even the runner killing it cannot
turn the job red. An HTTP 503 (the platform could not store it) is retried once; any other
failure, a 401, 400, 413, 5xx or a network error, prints a `::warning::` naming the status and the API's
message, never the token, and the step exits 0. A repeat of the same run attempt is answered as already
recorded and is not an error.

### Subscription logins

A subscription login (`CRYSK_OPENCODE_<P>_OAUTH`, today `openai`) carries an access token that expires (about
ten days for OpenAI) and a refresh token that renews it. OpenAI issues a new refresh token on every renewal and
refuses the old one for good (`refresh_token_reused`), so a review never renews the login (see "A review never
renews the login" above). Instead, before the access token expires, the platform dispatches the stub with
`operation: refresh-credential` and `refresh-provider: <provider id>`, one at a time per login. The renewal runs
on your runner: the platform never holds the login, only its ciphertext for the moment it writes the secret.

With `operation: refresh-credential` only `Setup Bun`, `Connect to Crysk` (unchanged, so the job needs
`id-token: write`, which the stub grants), `Install dependencies` and `Refresh the subscription login` run.
Every review step is skipped. `operation` absent, `review` or empty is a review, unchanged; any other value
fails the refresh step. The step reads the provider's `_OAUTH` line from `crysk-secrets` on stdin, masks every
value, and then:

1. `POST https://api.crysk.dev/runs/credential-refresh/targets` with `{"provider": "<id>"}`. The platform
   answers `{"key_id": "…", "key": "…"}`, the GitHub public key of the secret's target (the organization or the
   repository), as GitHub's `secrets/public-key` endpoint does.
2. `POST https://api.crysk.dev/runs/credential-refresh/begin` with `{"provider": "<id>"}`. The platform records
   that the stored refresh token is about to be spent. Then one form-encoded POST to the provider's token
   endpoint (`grant_type=refresh_token`, the stored refresh token, the provider's `client_id`; for OpenAI,
   `https://auth.openai.com/oauth/token` and Codex's client id, as OpenCode does). That request is never
   retried: one that may have reached the provider may have spent the token.
3. The new record, in OpenCode's shape (`type: "oauth"`, `access`, `refresh`, `expires` in milliseconds,
   `accountId`), is encoded as the secret stores it (standard base64 of its JSON), sealed with libsodium's
   `crypto_box_seal` to the target's key, and posted to `https://api.crysk.dev/runs/credential-refresh`:

   ```json
   {
     "provider": "openai",
     "key_id": "…",
     "encrypted_value": "<standard base64 of the sealed box>",
     "issued_at": "2026-11-11T12:00:00.000Z",
     "expires_at": "2026-11-21T12:00:00.000Z",
     "provider_account_id": "…"
   }
   ```

   `encrypted_value` is exactly what GitHub's "create or update a secret" API takes, and the platform writes it
   as the same `CRYSK_OPENCODE_<P>_OAUTH`. `issued_at` is the runner's clock when the provider answered,
   `expires_at` the record's `expires`, both ISO 8601 in UTC; `provider_account_id` is null when the provider
   has none. Once the provider has answered with new tokens the stored refresh token is spent, so this POST is
   retried on a network error, a 5xx or a 429, with backoff from 5 seconds up to a minute, for up to 10
   minutes; any other 4xx stops it. Every retry sends the same body, sealed once, and the platform answers a
   repeat of a result it already recorded with 200 and `{"recorded": false}`, so a retry after a lost response
   is not an error. `expires_at` comes from the answer's `expires_in`, else the access token's `exp`, each
   believed only when it is after `issued_at` and at most a year later, else `issued_at` plus an hour (as
   OpenCode does). A refresh job's `timeout-minutes` and the platform's lease must outlast
   that.

When the provider refuses the login with one of its permanent codes (for OpenAI `refresh_token_reused`,
`refresh_token_expired`, `refresh_token_invalidated`, and the standard `invalid_grant`), the step posts
`{"provider": "<id>", "failure": "<code>"}` to the same endpoint instead, and the dashboard asks for a new
login. Any other error answer from the provider (a 5xx, a 429, an unknown code, or no access token) posts
`{"failure": "provider_error"}`; the provider's own text is never sent. A provider request that fails in flight
posts nothing. Each of these ends the job red.

Every request to the platform carries `Authorization: Bearer <run token>` (from the connect step) and
`X-Crysk-Dispatch-Id: <dispatch id>`. A failure before the provider request (the target, `begin`, a missing or
malformed record, an unknown provider, a key that is not 32 bytes) ends the job red with nothing spent, so the
platform may dispatch again. The step writes no file and no output, and no token reaches the log or an error
message. The provider's endpoints, client id, permanent codes and where its account id lives are one entry in
`src/security/oauth-providers.ts`; the contract types are in `src/ci/credential-refresh.ts`.

## Security considerations

### Fork pull requests
In GitHub Actions, pull requests originating from forks do not receive repository secrets (the
`CRYSK_*` secrets). This is GitHub's intentional security boundary to prevent untrusted pull requests from
exfiltrating credentials or consuming API budget. Repository **variables** (`CRYSK_MODELS`,
`CRYSK_CREDENTIALS`, `CRYSK_PROFILE`, `CRYSK_OPENCODE_PROVIDERS`) are visible; that is why they must not contain credentials,
and why a model name or effort that looks like a credential is refused.

So the generated workflow skips a fork's `pull_request` runs: they could never authenticate. To review
a fork pull request, a user with write access comments `/crysk review` on it. That run is an
`issue_comment` run in the base repository's context, with its secrets: the action fetches the fork's
head commit and reviews it, while config and review instructions (`REVIEW.md` or `.crysk/gotchas.md`) still come from the base checkout. A comment from
a user without write access is refused, so nobody outside the repository can spend its credentials.
If GitHub's API fails while checking that access (a 5xx, a rate limit, a timeout), the action retries
once and then fails the run red, asking for the comment again: it never reviews unchecked, and never
refuses silently.
No `pull_request_target` is involved. If you wire `pull_request_target` yourself, the action reviews
fork heads there too: that event runs in the base repository's context, with its secrets, so choosing
it is choosing base-context reviews of forks. Crysk reads the head as text and never runs its code: its own steps run Bun with `--no-env-file --config=/dev/null`, so the checkout's `bunfig.toml` and `.env` are never loaded.

The job `if` never reads `secrets` (GitHub does not allow it there). Credential presence is checked
inside the action instead: a same-repo pull request with no `CRYSK_*` credential in `crysk-secrets` fails
red, with the commands that fix it, rather than skipping green and reading as a clean review. A
credential already on the runner counts too: a Claude login file (`~/.claude/.credentials.json`) or the
OpenCode `auth.json` store. A self-hosted runner with none of these is left to the engine's own credential
check, which can also see a macOS keychain entry.

Only the `crysk-secrets` input carries credentials. A Claude variable set in the job's own `env:`
(`ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN`, `ANTHROPIC_AUTH_TOKEN`, `CRYSK_CLAUDE_OAUTH_TOKEN`,
`CRYSK_CLAUDE_API_KEY`) does not count and reaches nothing: every step of the action that runs a script
binds those five to empty, so no installer, `gh` or `git` call inherits them. A `CRYSK_OPENCODE_*` variable
in the job's `env:` gets a warning naming it, because every process the step starts could read it: pass it
only in `crysk-secrets`, and remove it from the workflow's env.

In this repository only, a comment run checks out the pull request's head and runs that engine
(`uses: ./`), so it refuses fork pull requests outright: there the fork would supply the engine and run
it with this repository's secrets. See [Re-review on demand](#re-review-on-demand).

### Action version pinning
The default workflow targets the floating major tag `uses: cryskai/crysk@v0`, which moves to every new 0.x release. While the major version is 0, a minor release may include breaking changes to the Action contract (see the pre-1.0 semantics in `docs/release-runbook.md`), so `@v0` is not a compatibility guarantee: read `CHANGELOG.md` before a new 0.x minor lands, or pin an exact tag or SHA. If your organization enforces strict immutable SHA pinning, you can pin the full commit SHA directly:
```yaml
- uses: cryskai/crysk@aff0324cd8c6a0c5fbf97ddbf3e6d234c9c612e4 # v0.1.0
```

`@v1` still exists and is frozen at the last 1.x release (versions were renumbered to 0.x because the
API is not yet stable — see `CHANGELOG.md`): existing workflows pinned to `@v1` keep working exactly as
they are today, but receive no further updates. New workflows should target `@v0`.

## Spend controls

Gates run **before** any agent is spawned, so an oversized or over-limit PR costs nothing:

| Gate | Where it is set | Default | Disable |
|---|---|---|---|
| Size | `max-changed-lines` / `max-changed-files` | route-derived (see below) | `0` |
| Dollar limits | the Crysk platform dashboard (Review > Limits) | set by the platform | set in the dashboard |

Both gates exit 0 and leave a courteous PR comment plus step-summary note when they trip — they are cost
gates, not quality gates, and never fail the job. The comment names the one-shot override: comment
`/crysk review` on the pull request (see [Re-review on demand](#re-review-on-demand)). That runs the review on
GitHub Actions. It does not change the limits for later pushes, and it does not review on the machine
of whoever comments.

**The dollar limits are the Crysk platform's, and the engine shows no dollar figure.** The `budget-usd` input,
the `--budget-usd` flag, the estimate band, the default ceiling on an API key and the confirm line that showed
a cost range are gone. The platform owns the per-review limit, the per-month limit and the month's spend (see
the platform's Review > Limits page), and prices every run from the usage facts the engine reports (see
[Run reports](#run-reports)). A standalone run (no platform) has no dollar limit.

**What the engine still does with them.** At the token exchange the first connect step declares the `limits`
capability (`X-Crysk-Capabilities: profile,limits`), and the platform answers with
`{ "limits": { "review_usd"?, "month_left_usd"?, "estimate_usd"?, "estimate_by_role_usd"? } }`: the per-review limit in effect, what is
left of this organization's month limit after this calendar month's API spend (UTC), and the platform's
estimate for this review. The field is absent when the dispatch was forced (`/crysk review`, a re-check) and
for a platform that does not send it, and the connect step hands the validated numbers to the run step. The
engine keeps one comparison, because only it knows whether the run bills an API key: a run that **does** is
skipped (status `skipped-budget`, the skip comment, and a `failure` commit status in gate mode, as before) when
the month's limit is used up (`month_left_usd <= 0`), or when the estimate is over the per-review limit or
over what is left of the month. The skip comment names the limit that was hit and points at the dashboard
setting; it prints no dollar figure. With no estimate and a month that still has money left the review runs:
a model the platform cannot price is not capped per review. A run on a subscription, or on a free route, is
never skipped for cost: only API spend counts toward the limits.

**A review whose roles bill differently.** When the hunters run on a Claude subscription and the refuter,
summary or consolidation on an API key, the whole estimate would count subscription roles against a dollar
limit. The platform therefore also sends `"estimate_by_role_usd"` inside `limits`: the same estimate split per
model role (`hunter.<specialty>`, `refuter`, `consolidate`, `summary`, `judge`; each value is a number of USD,
rounded to 6 decimals). It is present only when the platform priced every line of the setup. When it is
present and the run bills an API key on at least one role, the engine compares the **API share** with the
per-review limit and with what is left of the month: the sum of the values for the roles it bills on an API
key (a Claude role when the run's chosen Claude credential is an API key, an OpenCode role when its provider is
bound to an API key, a role with a fallback on an API key included), plus every key it cannot map to one of
its roles, which counts as API. Without the split the whole estimate is compared. The boundary is inclusive, a
month used up still skips any run that bills an API key, and a run with no API-billed role is never skipped.
The skip comment and the step summary say when the API share was compared; they print no dollar figure.

How a run bills is decided by the run itself. A run starts on one Claude credential, the first one in
`credentials.claude` that is set (default `["subscription", "api_key"]`, see
[Configuration, Credentials](configuration.md#credentials)), and moves to the next listed one only when it
runs out of quota ([When the credential runs out](configuration.md#when-the-credential-runs-out)). A run on the subscription
(`CRYSK_CLAUDE_OAUTH_TOKEN`) draws on quota rather than a per-token invoice. A metered run is one on the API
key (`CRYSK_CLAUDE_API_KEY`) or on a model of an OpenCode provider whose `CRYSK_OPENCODE_*` secret is an API
key, on any route the run resolves: any role or fallback of `models`, `--model`, a spec agent, a prompt's
frontmatter or an engine default. An OpenCode auth file alone (a ChatGPT login the platform manages,
`CRYSK_OPENCODE_OPENAI_OAUTH`, or a file left by an earlier run) does not make a run metered.

**Retired, and still accepted.** A workflow that sets `budget-usd`, a command line that passes `--budget-usd` or
`--billing`, keeps working: the value has no effect and one warning says so (`budget-usd input is ignored:
dollar limits moved to the Crysk platform (Review > Limits in the dashboard)`). Remove them to silence it. The
`cost-usd-est` output stays declared and is always empty. The engine has no budget config key.

**Leaving `max-changed-lines` / `max-changed-files` unset resolves them from how the run bills.** On a Claude
subscription route there is no size limit, so large pull requests are reviewed instead of skipped, and
the run emits a `::notice::` saying so. A metered route keeps `4000` lines / `50` files. A value set in
the workflow, or `max_changed_lines` / `max_changed_files` in `.crysk/config.json`, is honoured on
either route, and `0` disables that limit.

If **both** Claude credentials are set, the run starts on the one `credentials.claude` puts first, and the
other reaches the Claude CLI only if the first runs out of quota. With the default order that is the
subscription, so the review draws on quota and the platform's dollar limits do not skip it. When the
subscription runs out mid-review, the rest of the review runs on the key, billed per token, but only if the
pull request is within the size limits and the platform's dollar limits a run on the key would have had;
otherwise the review stops as before. A `::warning::` names the step that moved. **This is a billing change** for repositories that hold
both secrets: before `credentials.claude`, the Claude CLI preferred the key and the review billed per token.
Put `api_key` first to keep that (`credentials: ${{ vars.CRYSK_CREDENTIALS }}`, with
`CRYSK_CREDENTIALS` set to `{"claude": ["api_key", "subscription"]}`). The OpenCode auth file keeps the
conservative rule: when it is present, CI treats the run as able to invoice (metered) even if a
Claude subscription token is also set. That does **not** stamp Claude CLI usage as metered solely
because OpenCode auth is present — OpenCode API-token billing is beside Claude's subscription quota.

## CI review admission

On every `synchronize` push, Crysk decides whether another review is worth the spend **before**
fetching the worktree or spawning agents. The decision is deterministic, logged in the job summary,
and backed by a durable attempt ledger stored in GitHub Check Runs (`checks: write` permission).

### Review levels (what setup --ci asks)

`setup --ci` (and `ci init`) asks for a level and always writes its keys. An agent asks the human and passes `--level`, `--ci-mode` and `--max-changed-lines`; a terminal user gets the same questions from the CLI; with neither, `balanced` and `gate` apply and the summary says nobody chose them. The retired `--billing` and `--budget-usd` flags are still accepted, do nothing and warn once: the dollar limits are set in the Crysk dashboard (Review > Limits).

| Level | `ci_review_policy` | `ci_max_attempts` | `ci_rereview_min_score` | `max_verification_steps` |
|---|---|---|---|---|
| `minimal` | `once_per_pr` | 1 | (unset) | 8 |
| `balanced` (default) | `risk_aware` | 2 | 4 | 8 |
| `thorough` | `every_push` | 4 | (unset) | 8 |
| `manual` | `manual_only` | 1 | (unset) | 8 |

Re-runs: a group (the level's keys, or `max_changed_lines`) is overwritten only when someone chose it this run (a flag or a terminal answer); otherwise it fills the file only if absent, and setup prints `Changed` and `Kept existing` lines. A `--force` refresh keeps the old workflow's `mode` unless a flag names it, drops a `budget-usd` line it finds (the input is retired), and in a terminal every question defaults to the current value (a tuned level that matches no preset gets a "Keep current settings" option).

Size threshold: `max_changed_lines` is always written (default 4000, `--max-changed-lines`, `0` = no limit). It applies on any route: left unset, a subscription route reviews a PR of any size.

Posting floor: setup writes `post_min_severity: "warning"` only when the repo config has no value, so a re-run never replaces a chosen floor. `warning` hides advisory suggestions, `blocking` hides every advisory finding, `suggestion` (or unset) posts everything. Hidden findings are counted in the summary comment. The gate is unchanged, since a blocking finding always posts; admission scores only posted findings, so a hidden one never triggers a re-review.

### Policy configuration (`.crysk/config.json`)

These keys live in the **repository** config (not the PR branch worktree). A PR author cannot change
them to suppress review of their own PR. The same rule applies to `.cryskignore` (size-gate/diff
exclusions, see [Exclude files](https://crysk.dev/docs/reviews/exclude-files/)): under CI it is read from the PR's base ref, never the PR's own branch.

| Key | Default | Meaning |
|---|---|---|
| `ci_review_policy` | `risk_aware` | Admission mode — see table below. |
| `ci_max_attempts` | `2` | Automatic attempt budget per PR (same-head dedup is per head SHA). |
| `ci_rereview_min_score` | `4` | Prior findings score at or above this triggers re-review (`blocking×weight + advisory×weight`). |
| `ci_blocking_weight` | `2` | Score weight for blocking-tier findings. |
| `ci_advisory_weight` | `1` | Score weight for advisory-tier findings. |
| `ci_trusted_actors` | `[]` | GitHub logins, besides bots, whose Crysk marker comments (summary, findings) count as the review's. Read from the default branch, never from the pull request's checkout. |
| `materiality_gate` | `false` | When `true`, an extra judge checks each blocking finding and posts it as advisory if it is not material under normal use. A safety guard keeps findings about security, credentials, isolation or data loss away from the judge, so they are never demoted. One judge call per blocking finding the guard does not protect, on the profile's judge model (Claude Sonnet or Opus on `claude`, OpenAI Terra on `openai`); on any other route findings stay blocking. It is on only when no config layer turns it off: a repo file cannot switch it on over a global `false`. |
| `check_findings` | `false` | When `true`, one check of every finding replaces the refuter: minor and pre-existing findings go to the summary instead of a comment, and a severe finding the check cannot confirm posts as advisory. Claude profile only. See [The finding check](configuration.md#the-finding-check). |
| `check_suspicions` | `false` | With `check_findings`, also checks what the hunter suspected but could not settle, reading the public source of the libraries involved. Library names are sent to public registries. See [Suspicions](configuration.md#suspicions). |
| `check_libraries` | `false` | With `check_findings`, lets the check read the published source of a library a claim depends on, instead of leaving the claim in doubt. Library names are sent to public registries. See [Library source for the check](configuration.md#library-source-for-the-check). |
| `second_hunter` | `false` | When `true`, a second hunter on another model reads the change as a whole beside the general one, and large changes are not split. `claude` profile only. See [The second hunter](configuration.md#the-second-hunter). |
| `ci_admission_observe_only` | `false` | When `true`, admission still evaluates and emits a `::notice::` with the would-be decision but **always runs** the review. Use during rollout. A `/crysk stop` still skips: it is a maintainer's decision, not an automatic one. |

#### `ci_review_policy` modes

| Mode | Behavior |
|---|---|
| `once_per_pr` | One automatic review per PR; later pushes are reported as not reviewed. |
| `thresholded` | Re-review when the prior score reaches `ci_rereview_min_score`. |
| `risk_aware` | Re-review when the delta touches risky paths **or** the prior score reaches the threshold. Recommended default. |
| `every_push` | Review every push (still bounded by `ci_max_attempts`). |
| `manual_only` | No automatic re-review; a `/crysk review` comment is required. |

Example:

```json
{
  "ci_review_policy": "risk_aware",
  "ci_max_attempts": 2,
  "ci_rereview_min_score": 4,
  "ci_blocking_weight": 2,
  "ci_advisory_weight": 1,
  "ci_trusted_actors": ["my-org-bot"],
  "ci_admission_observe_only": false
}
```

### Re-review on demand

When CI skips a pull request — size gate, admission policy, or the platform's limits — comment on the pull
request:

```text
/crysk review
```

The review runs on the GitHub Actions runner, not on the machine of whoever comments. The comment's first line
must be exactly `/crysk review`: lines below it, such as an agent's signature, are ignored, and so is
whitespace at the end of the line. Leading whitespace means no job starts at all. Other words on that line,
as in `/crysk review please`, start a job that ends without reviewing. The commenter needs write access to
the repository; a comment from anyone else is refused. `gh run rerun` on a skipped run re-evaluates the gates
and does not force.

A local agent (Claude Code) posts the same comment:

```bash
gh pr comment <number> --body "/crysk review"
```

It must not run `crysk review --pr <n> --force` when the goal is a CI review.

The comment run passes `--force`. That bypasses the size gate, admission, and the platform's limits for
that run only. It does not reset the durable ledger. An empty effective diff (everything excluded)
still does not review.

`--force` never widens discovery. A re-review only hunts the commits since the last completed review,
and that review is identified by the summary marker it posted for its head commit. So when a prior
review of the **same head** was hollow or wrong (for example, its hunters returned nothing), every
later run on that head reports "No changes to discover" and runs no hunter. Recover with `--full`,
which re-discovers the whole pull request range:

```text
/crysk review --full
```

Prior findings are still verified and triaged as usual; only discovery widens.

**Fork pull requests** are reviewed only this way: their own pushes are skipped, and a maintainer's
comment runs the review in the base repository's context (see
[Fork pull requests](#fork-pull-requests)).

**Workflows scaffolded before the comment trigger** have no `issue_comment` listener, so a comment does
nothing there. They have a dispatch-only `.github/workflows/pr-hero-force.yml` instead, which still
works because the action keeps the `pr-number`, `force`, and `full` inputs it sets:

```bash
gh workflow run pr-hero-force.yml -f pr=<number>              # force
gh workflow run pr-hero-force.yml -f pr=<number> -f full=true # force and re-discover
```

Re-scaffold with `crysk ci init --force` to switch to the comment trigger. It rewrites
the review workflow only (`pr-hero.yml` or `crysk.yml`, whichever the repository has) and leaves
`pr-hero-force.yml` in place; delete that file yourself once the new workflow is on the default branch.

This repository is reviewed through the Crysk platform, which configures its review, so it commits no
`crysk.yml` or `.crysk/config.json` of its own. `OWN_CI_WORKFLOW_OPTIONS` still generates the workflow
it used before: on a comment a first step resolves the PR head commit and checkout pins that commit
before `uses: ./`, so a comment run reviews with the pull request's own engine rather than the default
branch's. Consumer workflows run the published `cryskai/crysk@v0`, where the checkout does not select
the engine.

- **When it takes effect.** GitHub reads a comment-triggered workflow from the default branch, so the
  comment trigger works only once the workflow (`crysk.yml`, or `pr-hero.yml` in a repository set up before
  the rename) with its `issue_comment` trigger is on the default
  branch (for example `main`, not an integration branch like `dev`). Until then a comment starts nothing. In a
  consumer repository, the comment handling also needs an action release that has it, reached through
  the `@v0` tag the workflow pins.
- **Minimum action version.** This workflow listens to comments, and only an action release that ships
  the comment handling checks the command and the commenter's write access. An older action reviews on
  ANY comment that starts with `/crysk review`, from anyone who can comment, with your secrets. Do
  not pair this workflow with an action older than the release that adds it: if you pin a tag or a
  commit sha instead of `@v0`, pin one at or after that release.
- **Older heads (this repository).** The comment run loads the PR head's own `action.yml`, so on a head
  from before the comment handling existed the run reviews without reading the comment: no `--force`
  and no `--full`. Merge or rebase the PR onto a base that has it first.
- **Trust (this repository).** A comment run here runs the PR head's code, including its
  `bun install`, with the workflow's secrets. So the commenter's write access is checked twice: by the
  workflow's own pre-checkout step, before any of the head's code runs, and again by the head's
  `action.yml`. The first check fails closed, so an old branch whose `action.yml` predates the check
  still refuses a commenter without write access.

### Check Runs ledger

Admission attempts are persisted as Check Runs named `crysk/ci-admission` on the reviewed commit (a commit
first reviewed by an older release holds them under `pr-hero/ci-admission`, which Crysk still reads, so the
attempt count carries over).
The workflow needs **`checks: write`** (listed under [Token permissions](#token-permissions)) so Crysk can
reserve attempts before provider spend and record outcomes. PR comments remain presentation only; the
Check Run ledger is authoritative.

An attempt counts toward `ci_max_attempts` when its run reached the provider (completed, failed, or
still in progress) or when admission itself skipped it. Two outcomes spend nothing and do not count: a
run that stood down for a review already in flight on the same head, and a run the size gate or the
platform's limits skipped before any agent started. A run where every hunter stopped on the same rejected credential or spent usage limit does not count either: it reviewed nothing, and nothing in the pull request caused it. A run that stopped on a configuration error (a bad gotchas file or prompt set) before it reviewed anything spends nothing either, and so do forced comment runs (`/crysk review`, `/crysk recheck`): the budget bounds automatic reviews, and a deliberate comment is a spend outside it. A cancelled row does not count either, but it is not
proof that nothing was spent: a cancel signal can arrive after the provider started, so a run that
GitHub concludes as `failure` (for example one killed by `timeout-minutes`) still counts. A skipped run
still shows as a skipped check on the commit.

Skipped and manual-required outcomes include admission metadata in the step summary: decision, reason,
current head, reviewed head, risk class, score, attempt count, remaining budget, policy mode, and a
short policy hash.

## Gate mode: the status is the check

The `crysk` commit status is the check you require in branch protection. The legacy `pr-hero` context is
no longer written, so a repository that still requires `pr-hero` is blocked until the rule moves to `crysk`.
Readers (the admission gate, `crysk status`, the override check) still treat the two as one gate and take the
newest row across both, so a head reviewed earlier keeps its verdict, and an override posted by an older action
only on `pr-hero` still wins. Descriptions are written `crysk: …`
and read in both spellings. The job's exit code does not
carry the review's findings: a finished review exits `0` even when it finds blocking-tier issues. Findings
are published as comments and a summary, and the commit status decides the gate. The exit code does carry
whether the review finished: an incomplete one (a hunter, the refuter, verify, adjudicate or the time ceiling
failed) exits `3` and the job goes red, in gate and advisory mode alike; `/crysk review` runs it again. The
full table is in the README's "Exit codes" section.

The action's `mode` input picks what the status says. It defaults to `gate`:

- **`gate`** (the default): a finished review with blocking findings sets `failure`. A size or limits
  skip also sets `failure`, so an unreviewed head cannot read as a clean one. A clean review, or one with
  only advisory findings, sets `success`.
- **`advisory`**: the status is `success` for every finished review, whatever it finds. This is the
  posture Crysk had before the gate. Skipped reviews post no status, as before.

Either way, a crash, a failed session and a missing findings count set `error`, which is a red check too.
The table shows the status and the job exit for each case:

| Cause | `gate` status | `advisory` status | Exit |
|---|---|---|---|
| Finished review with unresolved blocking findings (see below) | `failure`: `crysk: N blocking finding(s) — fix and push, or /crysk override` | `success` | `0`, or `3` when a step also failed (the blocking count wins the status, not the exit) |
| Finished review where some hunters failed, none blocking (a blocking count still wins; when the same hunters fail every run, fix their route or `/crysk override`) | `failure`: `crysk: review partial (N of M hunters failed, set abc123) — /crysk review retries it`, where `set abc123` is six hex of the failed hunters' names | `success` | `3` |
| Finished review where the same hunters failed as on the head's previous finished partial review (the same N of M counts and the same set key), none blocking | `failure`: `crysk: review partial again (N of M hunters failed, set abc123) — fix the failing route or /crysk override` | `success` | `3` |
| Finished pipeline in which no hunter ran on a review meant to run them (the limits skip or an unusable gotchas file stopped it first; a re-review that skipped discovery on purpose is not this case and stays green) | `error`: `review did not finish` | `success` | `1` |
| Finished review, clean or advisory-only | `success` | `success` | `0` |
| Size or limits skip (`/crysk review` reviews it anyway) | `failure`: `crysk skipped the review: … /crysk review reviews it anyway` | none | `0` |
| Admission skip by any review rule: a low-risk or below-threshold delta, once per PR, a `/crysk stop`, the attempt budget used up (`ci_max_attempts`), or `manual_only` | inherits the verdict of the pull request's last reviewed commit (see below): `success` `crysk: no review needed (<reason>); carried from <sha>`, or `failure` `crysk: N blocking finding(s) carried from <sha> — fix and push, or /crysk override`, or `failure` `crysk: review partial (N of M hunters failed, set abc123) carried from <sha> — /crysk review retries it`; a carried blocking failure whose blocking findings are all answered becomes `success` `crysk: N answered finding(s), fixes unverified (<reason>); carried from <sha>` (see below); with no readable verdict, `failure` `crysk skipped the review (<reason>) and found no earlier verdict — /crysk review reviews it`. Under the attempt budget used up or `manual_only`, either green is held instead: `pending` `crysk: waiting for a manual review (<reason>); carried from <sha> — /crysk review or /crysk override` (see below) | none | `0` |
| Same head, already reviewed | none (that head's own status already exists) | none | `0` |
| Final status write failed (after its two attempts) | not written: the job fails with an `::error::` annotation | logged as a warning | `1` (gate only) |

A review where an agent (a hunter, the refuter or the summarizer) failed also prints a `::warning title=crysk::`
annotation, and the posted review comment's incompleteness notice lists the agents that did not finish. Each
failed agent is followed by the provider's own one-line reason when the Claude CLI reported one, for example
`refuter (failed — Anthropic API: Credit balance is too low (HTTP 400))`. The commit status text above is a
fixed, machine-read contract (the repeat check rebuilds it), so it carries the counts and the set key only.

Fatal failures (missing or invalid credentials, a crashed process, a malformed argument) and the two cases
below keep their own status and exit, as they did before the gate.

**A skipped head inherits the verdict of the last reviewed commit of its pull request.** Every review rule is respected
the same way: when the admission gate skips a new head as a low-risk or below-threshold delta, once per PR, after a
`/crysk stop`, with the attempt budget used up, or under `manual_only`, no review runs and the head takes the newest review verdict from
this pull request's own commit statuses: a `crysk` success or failure that a finished review wrote, or a verdict
carried from this pull request. The gate walks the pull request's commits newest-first from the head, skips each commit
that carries no verdict, and stops at the first one that does, within the last 20 commits before the head. A skip's
failure, a fail-closed, a budget or manual-only failure written before 2026-10-30, an error, a pending status, and an override are not verdicts, so
the walk passes over them. The verdict never comes from comment content: a comment, a summary marker included, can name a head,
but only a write-access actor can set a commit's status, so a comment naming a green head carries nothing. A verdict
carried onto a skipped head may be carried again onto a later one, because it came from a real review. A red verdict
stays red, with its count, until the head is reviewed (`/crysk review`), its blocking findings are all answered (below),
or it is overridden.

**Answered findings unlock a carried red, unverified.** With no review left to run, a fix cannot be verified, so the
gate accepts the most it can know. When the carried verdict is a blocking failure, the gate reads the reviewed head's
live blocking findings and their newest triage replies. If every one is answered `applied` at the head it was posted
on, or `dismissed` with an upheld CI ruling, the head turns `success`
`crysk: N answered finding(s), fixes unverified (<reason>); carried from <sha>`. The text says no review verified it,
and a later skip carries it with the same wording, never as a green a review earned. Only a reply from a login with
write or admin access counts (looked up once per author, with one retry); a reply from anyone else is ignored, and a
lookup that fails keeps the red. A truncated comment read, an unanswered, `deferred` or `misclassified` finding, a
dismissal with no upheld ruling, a summary-only finding with no reply that names its row, or fewer blocking findings visible than the red
counts keeps the red too, and so does a finding whose tier cannot be read. A reply to a finding posted on an older
head (still live through the summary) counts only when it is newer than the carried verdict: the review behind that
verdict already saw any older reply and kept the finding. A partial review's red is never unlocked this way: answers
cannot cover hunters that failed.
The gate reads the replies when the push arrives, so reply before you push. A green one reads as no review
needed. An override is never carried: it is a human's decision for the code at the head it names, and the skipped head
was never reviewed, so carrying it would turn a new head green with no review behind it. With no readable verdict (no
reviewed head, a failed read, a head missing from the pull request's commits, or no verdict within the last 20 commits),
the head is `failure` and says so: a trivial push must not pass the gate without a verdict behind it. A head whose
newest `crysk` status is an override keeps it: a re-run of the gate
on that head writes no skip status over the override, when the head's statuses can be read. When they cannot, the skip's
status is written as planned and the run logs a warning, because a head that reads as nothing decided is the original
bug; that write can replace an override the run could not see. Advisory mode writes no status on a skipped head, as before.

**The attempt budget and `manual_only` hold a green for a manual review.** Under these two rules no later push gets
an automatic review, so a carried green would let code no review read merge: one measured pull request merged green
over 11 commits no review saw. Where any other rule would write a green (a carried one, or answered findings
unlocking a red), these two write `pending` `crysk: waiting for a manual review (<reason>); carried from <sha> —
/crysk review or /crysk override`. A red still carries as a red. The hold is not a review in flight: no run
waits on it, the next skip follows it to the commit it names (so the walk's 20-commit cap restarts there instead of
failing closed on a long held run), and `crysk status` answers `override-or-fix` on it, not
`wait`. A `/crysk review` reviews the head (comment runs are outside the budget), and `/crysk override` merges it
unverified. A `/crysk stop` is a maintainer's decision and keeps carrying the green.

**What counts as unresolved.** The count behind a blocking `failure` is every blocking finding that is still
open: this run's blocking findings, plus each blocking finding from an earlier review of the PR that has not
been cleared (subject to the known gap at the end of this paragraph). A finding is still open when it is carried forward unchanged, when the verifier could not
decide, when a triage reply deferred it, or when a triage reply dismissed it. A dismissal the adjudicator
upheld counts too, until the next review of the same head: an upheld verdict takes effect in two steps, the recheck posts the ruling and the following same-head `/crysk review` stops counting the finding. A finding whose dismissal the adjudicator rejected, or that a triage reply marked `misclassified`, stays open across later pushes too. A finding leaves the count only when the re-review verifies it gone, or when every file it
names was deleted. A dismissed, deferred or misclassified finding is re-verified when a push touches its code, and leaves the count when verified gone. Triage replies (`applied`, `dismissed`,
`deferred`, `misclassified`) do not turn the gate green on their own, because the CI-side adjudicator checks them only when someone comments `/crysk recheck` (see [Rechecking a dismissal](#rechecking-a-dismissal)). The `crysk` status counts unresolved blocking findings across re-reviews, as above, while the step summary and the `blocking-count` output count only this run's own blocking findings. On a re-review the two numbers can differ: an earlier blocking finding can still be open while this run finds none. **State block.** From the first review on, the summary carries a `crysk-state` block: the merged live set of the pull request's open findings. It holds every surviving earlier finding and this run's findings, so a blocking finding first raised by a re-review still counts on the next review, including a same-head `/crysk review` that runs no hunters. An outside-diff finding has no comment of its own, so the block is its only machine-readable copy: `crysk status` reads it from there. A finding that a re-review verified gone leaves the block. Each row keeps its `R###` id. The block's `hw` field is the highest id ever assigned on the pull request, so a retired id is never reused. When the summary would exceed GitHub's comment size limit, the cap drops prior advisory findings first (unconfirmed, then carried), never a blocking finding, and the summary states how many finding identities it dropped from the block. Two posts write no block. A re-review whose earlier summary was deleted mid-run writes none, because its framing names threads that no longer exist. A post with no re-review framing over another head's summary (one whose `head=` did not parse, or one a concurrent run wrote) writes none either, so the next review keeps recovering older heads' findings from their markers; that post's own outside-diff findings are then not in any block (known gap, PR #475).


**Unlocking a gate.** A `failure` for blocking findings clears in one of two ways. A fix pushed to a new head
clears its own finding once the re-review verifies it gone. `/crysk override` from a user with write access
turns the status green for that head with no new review. The re-review does not clear it by itself: a same-head
`/crysk review` runs the same count, so the `failure` stays. The size and limits `failure` is the one that
`/crysk review` clears, because that run passes both gates. `/crysk override` is described next.

**Stopping automatic reviews.** Comment exactly `/crysk stop` on the pull request **before** the push that
should not be reviewed. On every later push, admission skips the automatic review with the reason
`automatic reviews stopped by a maintainer`, and the head inherits the last reviewed commit's verdict like any
other admission skip: a red gate stays red until `/crysk override`. The newest `/crysk stop`, `/crysk review` or `/crysk recheck` comment from a user with write or admin
access decides: a stop is in force until such a user comments a review or recheck. Commands from anyone else
are passed over, so they can neither set a stop nor lift one (a fork author usually has only read access).
Admission looks the permission up when it reads the comments, retrying once. When the permission cannot be
read, a stop from that user does not count and a lift does, so the review runs. A stopped push spends no
automatic attempt (`ci_max_attempts`), so the budget is intact when the stop is lifted. The stop starts no
workflow run, so it gets no reaction and costs nothing. It does not cancel a review that is already running.

<a id="rechecking-a-dismissal"></a>

**Rechecking a dismissal.** Comment exactly `/crysk recheck` on the pull request. It is `/crysk review` plus the CI
adjudicator: the same write-access check and the same forced review of the head, and then the adjudicator rules on each
pending `dismissed` reply to a blocking finding, at most 5 per run. Only a reply from a login with write access is read:
a reply from anyone else is not ruled on and changes nothing in a review. Only a dismissal the adjudicator upholds
leaves the gate count. A `deferred` or `misclassified` reply never does, and a rejected or inconclusive verdict keeps
the finding counted. The verdict is posted by `github-actions[bot]` as a reply on the finding's thread, or, for a
finding with no comment of its own (one listed only in the summary), as a top-level comment that names the reply it
rules on. Only verdicts from that login count, so a run with a custom token fails closed. In [platform
mode](#pr-comment-commands) the run posts as the Crysk App's bot, and its ruling counts when that same bot posted the
finding (the review summary, for a finding with no comment); a person's login never does, nor another App's bot. A new
dismissal reply is pending again. A verdict counts only on the head it was given, so a push needs a new recheck. An
adjudicator step that fails posts nothing for that dismissal: it prints a notice and stays pending for the next recheck.
The recheck run itself never changes the count: an upheld verdict leaves it from the next review of the same head
(`/crysk review`), which reads the reply back, and only when GitHub recorded the reply under `github-actions[bot]` (or
the platform's bot in platform mode). If the reply did not land under that login, the recheck warns and the finding
keeps counting. Dismissals never ruled on are adjudicated before retries of an inconclusive one. Not on fork pull
requests: the adjudicator needs this repository's checkout of the head, so the comment is refused with a notice and a 👎
reaction.

<a id="overriding-a-red-gate"></a>

**Overriding a red gate.** Comment exactly `/crysk override` on the pull request. The same rule as
`/crysk review` applies: a user with write or admin access may do it, and the pull request's author may too
when they have that access. Anyone else is refused with a notice and a 👎 reaction on the comment, and nothing is posted. The override turns the `crysk` status on the head it names
into `success`, with the description `crysk: overridden by @<login> — no new review run` (an older action wrote `— no review on this head`). It runs no
review and spends nothing, and it needs no credential, so a repository without one can still unlock its gate.

Every override is recorded. The status names who acted, and a Crysk comment on the pull request names who,
on which head, and when (UTC). It starts with `<!-- crysk-override`, and no later cleanup removes it, so the
history of overrides stays on the pull request. The override also removes earlier outcome comments from the pull request, as a completed review does, and keeps every override record.

An override is valid only for the head it names. The newest status on a head wins, so the override stands
until one of two things happens: a new push creates a new head, which is reviewed on its own, or a later
`/crysk review` on that same head posts a newer status. A `failure` from that review then replaces the
override.

**An override stands against a review that was already running when it was posted; a review started after it replaces it.**
The rule holds for every verdict write (`success` or `failure`) of the review, including the publisher step's repost of a
status the CLI could not write. Each verdict write checks the head's newest `crysk` status first. When that status is an
override created after the review started, allowing 5 seconds of clock skew between the runner and GitHub, the write is
skipped and the run logs one line that the override stands. When the review's own pending status did not land, the allowance
is zero, because nothing else on the head shows when the review started. When the head's statuses cannot be read, the review's verdict is written and a warning is logged, since the override cannot be checked. A status row that does not parse is ignored and the valid rows decide, so a fresh override beside a malformed row still stands; only a failed read (GitHub's answer is an error or the lookup times out) counts as unreadable. The review's findings and comments are unchanged.
A review that fails (for example, every hunter failed), is cancelled, or crashes can replace the override with its own
`error` status; comment `/crysk override` again.

Two limits. First, a fork pull request cannot be overridden: `/crysk override` is refused there with a notice and a 👎 reaction,
because a fork's head can change after the comment, so the override would not be bound to the code you saw. Second, GitHub keeps one pending run per
concurrency group, and that applies to an override from an `OWNER`, `MEMBER` or `COLLABORATOR`: such an
override that is queued behind a running review is replaced if another comment on the same pull request
arrives before it starts, and then no override comment appears. Comment `/crysk override` again when that
happens. If the pull request lookup fails twice, the override is refused, since it cannot tell whether the
pull request comes from a fork; comment again. A
re-run of the comment's job (run attempt 2 or later) is refused with a notice and no reaction, because it would apply the
override to the head as it is at the re-run; comment `/crysk override` again.

**A failed final write.** In gate mode, when the review itself finished, the job fails with an `::error::`
annotation if the final status cannot be written. When the review was also delivered, the CLI records the status
it could not write, even if a step after delivery then failed, and the publisher step later in the same job posts that status once more, so the required
check can settle without a new run. The job still fails with its `::error::` annotation. If that second write
fails too, the publisher adds its own `::error::` annotation, and the head stays `pending` until a
`/crysk review` comment forces a review. If the review had already failed before delivery, the job exits with that failure,
and the failed status write is only logged, so it never replaces the review's own error. Either way the
commit-status lock is still released. On an already-reviewed head, the same-head admission skip runs first and
posts no status, so the head stays `pending` until a `/crysk review` comment forces a review, which writes the
status again. The pending status, written when a review starts, is best-effort in both modes.

**Local runs and the watcher post on `crysk/local`.** Only an explicit `--ci` run writes the `crysk`
status, which is the required check. A `crysk review --pr` you run locally, and each review that
`crysk watch` starts, post advisory statuses on `crysk/local` instead, so they cannot overwrite a red gate
on the same head. Only the `--ci` flag makes a run post to the gate; `CI=1` in your shell does not. The watcher yields
to a review in flight on either context, and it settles only its own leftover pending, on `crysk/local`. A `--ci`
run stands down only for a pending on `crysk` (or `pr-hero`), because only it writes those contexts, so a local pending never
leaves the required check unsettled.

Local statuses used to share the `pr-hero` name. A status a local run wrote there before this change stays in
that head's history, and the next `--ci` run on the head is what settles the gate.

Three things can make the job fail. Only the first sets `status=error`:

| Cause | Exit | `status` |
|---|---|---|
| A genuinely fatal failure — missing/invalid credentials, a crashed process, a malformed argument | `2` for a bad argument, `1` otherwise | `error`, plus an `::error::` annotation naming it |
| Every hunter died, so nothing was reviewed | `1` | **unset** — see the known gaps below |
| The review ran, but some findings could not be posted to the PR | `1` | `reviewed`, describing the findings that did land |

The middle case publishes no outputs and no step summary on purpose: a run where nothing was hunted has
no result to report, and emitting `reviewed` with `findings-count=0` for it would read to a human as a
PR that came back clean.

## Outputs

| Output | Meaning |
|---|---|
| `status` | `reviewed`, `skipped-size`, `skipped-budget`, `skipped-excluded`, or `error` — see the caveat below. `skipped-budget` is the name kept for a run the Crysk platform's cost limits skipped (see [Spend controls](#spend-controls)); the engine itself has no budget. `skipped-excluded` means every changed file is excluded by the ignore rules, so there was nothing to review: exit 0, a green `crysk` status in gate mode, no PR comment, nothing spent. |
| `findings-count` | Total verified findings. |
| `blocking-count` | Blocking-tier findings. |
| `advisory-count` | Advisory-tier findings. |
| `cost-usd-est` | Retired: always empty. The engine reports no dollar figure; the Crysk platform shows what a review cost. |
| `run-dir` | Path to the run directory containing `findings.json` and `report.md`. |

A **clean** review (nothing found) still reports `status=reviewed`, just with `findings-count=0` — there
is no separate "clean" status. If you need `if:` logic that reacts to a clean PR, branch on
`findings-count == 0`, not on `status`.

### Known gaps: two cases leave `status` empty

**A concurrent review.** If two runs land on the exact same commit in quick succession (e.g. two rapid
pushes), the second one detects the first is still in-flight and exits `0` **without setting any output
at all**. This is a pre-existing behavior, not new in this release, and is tracked as an open follow-up
rather than silently absorbed into the enum (see
`openspec/changes/pillar3-github-actions-ci/spec.md` §1.1's Phase 5 amendment for the full reasoning).

**A review where every hunter died.** The job exits `1` and writes nothing, for the reason given under
"Gate mode" above: there is no outcome to report, and the alternative — a step summary reading
"No findings detected" over a review that never ran — is worse than silence. Giving this case a status
of its own is an open follow-up.

The two are told apart by the exit code: green with an empty `status` is the concurrent run, red with an
empty `status` is the dead one. A red job whose `status` is `reviewed` has two causes, told apart by the exit
code: `3` is an incomplete review whose findings and status were published, and a retry finishes it; `1`
means the review finished but some comments could not be posted, or no reviewer ran. If your workflow branches on `steps.<id>.outputs.status`, treat an
**empty** value on a green job as "no review outcome yet — a concurrent run owns this head", not as a
failure.

## Triaging a CI review

Answering a posted finding goes through the driver. With no run directory on your machine (the
usual case for a CI review, and for an agent running in the cloud), name the finding by its stable
`R###` id, the `id` that `crysk status --pr <n> --json` lists and the summary comment shows. The
driver reads the finding off the pull request:

```bash
crysk triage reply --pr <n> --finding R001 --tag applied --body-file reasoning.md
```

An `applied` reply must contain a sweep line naming the defect class and how far the fix checked for it,
for example `Class: a config value used before validation. Swept 4 reads, fixed 2.` When the pull
request's diff could not be read, write `Class: <the rule>. Not swept: <why>.` instead of claiming a sweep.
The driver refuses a reply with neither and posts nothing.

A reply's marker carries the head of the review it answers (the summary's head), so a finding
carried from an earlier review is answered with the same command after each review.

A finding GitHub could not anchor has no comment: it is listed under `Comments Outside Diff` in the summary, with its row id beside its location. The same command answers it. The driver posts a top-level comment whose marker names the row (`row=R###`) and that links the summary; the gate counts an `applied` one from an account with write access, a `dismissed` one is ruled on by `/crysk recheck` like any other, and the next review reads it.

A plain reply in the finding's thread that starts with `applied`, from someone with write access,
also counts as `applied` for the gate. `dismissed`, `deferred` and `misclassified` need the driver.

The driver refuses two replies, exits non-zero and posts nothing, in a dry run too:

- A different `--tag` on a finding already answered at this head. A finding keeps one answer per review, so it can be answered again after the next review. Running the
  same command again with the same tag stays safe: it skips the post and retries resolving the thread.
- `--tag dismissed --verdict rejected`. A rejected dismissal means the finding stands, so fix it or answer it with
  another tag.

With the run directory at hand, `--from` names it and `--finding` takes the run's own `F###` id:

```bash
crysk triage reply --pr <n> --from <run-dir> --finding F001 \
  --tag applied --body-file reasoning.md
```

`--from` needs the **run directory that produced those findings** — the driver opens
`comparison.json` there and reads `findings.json` to map `F001` onto the posted
`<!-- crysk-finding` marker. Locally that directory is still on your disk. In Actions it lives on the
runner at `~/.crysk/repos/<host>/<owner>/<repo>/runs/pr-<n>-<sha>-1` and **dies with the job**, so the
action uploads it as an artifact in its last step.

### Downloading the run directory

```bash
# Find the review run for the PR (or read the run id off the checks tab)
gh run list --workflow "Crysk Review" --branch <head-branch> --limit 5
# A `/crysk review` comment run is listed under the default branch instead
gh run list --workflow "Crysk Review" --event issue_comment --limit 5
# A workflow set up before the rename is still named "pr-hero Review": use that name for it

# Download the artifact into ./crysk-run/
gh run download <run-id> \
  -n crysk-run-<pr-number>-<head-sha> \
  -D crysk-run

# Then triage against it
crysk triage reply --pr <n> --from crysk-run --finding F001 \
  --tag applied --body-file reasoning.md
```

The artifact name carries **both** the PR number and the full head sha (`<head-sha>` is the pull
request head the action resolved for the run, on a comment run too, not the 8-character prefix in the
directory name), so a PR reviewed across several pushes has one unambiguous artifact per reviewed head. `gh run download` unpacks the run
directory's *contents*, not the directory itself — point `--from` at whatever directory you downloaded
into (`-D`), not at a `pr-<n>-<sha>-1` path inside it.

### What is in it, and how long it lives

The run directory holds the reviewed diff (`diff.patch`), the full PR diff that inline comments anchor against (`anchor.patch`; on an incremental re-review it is wider than `diff.patch`, which covers only the push delta, without the hunks a merge of the base branch brought in), the rendered agent prompts, every hunter draft,
`findings.json`, `pipeline.json`, `report.md`, and the per-attempt step logs. **On a public repository,
workflow artifacts are downloadable by anyone** — which is why `retention-days: 7` is deliberately short:
long enough to triage, short enough to bound exposure. Lengthen it only if you have weighed that.

Three properties of the action's upload step are load-bearing:

- **`if: always()`** — a *failed* review is when this directory matters most. When every hunter dies
  (e.g. bad credentials), the per-attempt logs under `steps/logs/` are the only record naming the cause.
- **`if-no-files-found: warn`** — a size-gated, limits-gated, or concurrent review writes no run
  directory. That is correct behavior and must never turn the job red.
- **`overwrite: true`** — artifact names are unique per workflow *run*, and `gh run rerun` reuses the run
  id, so a re-run's upload would otherwise conflict.

> **Known gap.** Four outcomes publish no usable `run-dir`, so the upload's empty-`run-dir` condition
> suppresses it for all of them:
>
> - a **concurrent review** and a run where **every hunter died** — the two cases that leave `status`
>   empty (see above), because no output is written at all;
> - a **fatal error**, which reports `status=error` but writes `run_dir=""` explicitly;
> - a **cancelled job**, where the signal handlers kill the child processes and exit without ever
>   reaching the code that writes the job's output file.
>
> The every-hunter-died and cancelled cases are exactly the failures `always()` exists to cover, so the
> gap bites hardest where the directory would help most. Closing it requires the action to publish
> `run-dir` on those paths — an open follow-up in the CLI, not something to work around in the workflow.
> `always()` still earns its place for a review that ran but could not post, and for a later step in the
> job failing.

## Reading a PR with `crysk status`

`crysk status --pr <n> [--json]` reads one PR's state through `gh`. It is read-only and writes nothing to
GitHub, so a skill can drive review, reply, fix and wait from it instead of reading comments by hand. Without
`--json` it prints a few lines on stderr. With `--json` it prints one object on stdout, and nothing else:

```json
{
  "schema": "pr-hero.status/v1",
  "pr": 12,
  "head": "<40-hex headRefOid>",
  "gate": { "state": "failure", "description": "crysk: 1 blocking finding(s) — fix and push, or /crysk override", "target_url": "<run url>", "created_at": "<ISO time>", "pending_in_flight": false, "override": { "active": false, "by": null } },
  "report": { "head": "<40-hex>", "complete": true, "reviews": 2, "outcome_code": null, "engine_version": "0.10.0" },
  "findings": [
    { "id": "R001", "path": "src/a.ts", "line": 10, "head": "<40-hex>", "comment_id": 41, "channel": "inline",
      "severity": "CRITICAL", "tier": "blocking", "blocking": true, "live_on_head": true,
      "triage": { "tag": "dismissed", "verdict": "upheld", "actor": "agent", "head": "<40-hex>" },
      "ci_verdict": null, "needs_reply": true, "inconclusive_heads": 0,
      "claim": "<what the latest review found>", "locs": ["src/a.ts:10"], "claim_matches_comment": true,
      "claim_head": "<40-hex>" }
  ],
  "unresolved_blocking": 1,
  "next_action": "triage",
  "reason": "1 live blocking finding(s) on this head have no triage reply that answers this review; triage them first.",
  "reason_code": "blocking_replies_owed",
  "forced_runs_on_head": 0,
  "skills_reload": null
}
```

- `gate` is Crysk's own commit status on the head. `state: "none"` means no `crysk` status is on it.
- Finding and summary comments are read only from a bot login (`github-actions[bot]` or a GitHub App) or a login in
  `ci_trusted_actors`, because anyone who can comment can type those markers. `ci_trusted_actors` is read from the
  default branch, never from the checkout, which may be the pull request itself. The branch is `origin/HEAD`,
  else the one the Actions event names, else the one `gh repo view` reports. The file is read with git plumbing
  when the clone has that branch's ref, and through the GitHub contents API when it does not; the clone itself is
  never fetched into. Through the API, "no config file" counts only when the branch itself can be read. When it
  cannot be read, only bots count and one line says so. A review posted
  under a person's account that is not listed there is not read. A local `crysk review --pr` or `crysk post`
  also reads the comments of the gh account it posts under, so its own re-review finds its summary.
- `findings` covers every posted `<!-- crysk-finding` comment, on every head. `channel` is `inline` for a review
  thread and `outside` for a top-level comment. `triage` is the newest triage reply in its thread that the gate
  counts: from a login with write access, and not older than the review's verdict unless it names the reviewed head;
  for a finding with no comment (`comment_id: null`, a row of the summary) it is the newest top-level reply that
  names the row.
- A finding joins its state-block row the way the engine binds a prior to its comment: the comment's anchor must land
  within the row's locations, and the claim fingerprint breaks only a tie. The anchor is the marker's path and line,
  and the review comment's live path and line when GitHub has moved them (a rename, or a re-anchored line), so a row
  the re-review rewrote to a new path still joins. A finding with no such row has `id: null`, and `live_on_head` is
  true only when it was posted on the current head. A row that is found keeps the finding live, so a carried finding
  from an older head stays live.
- `tier` is the tier the comment's header badge or the state row reports: `blocking` or `advisory`, or `unrecoverable`
  when neither can give one (the engine's own sentinel). It is never `null`. `blocking` is true for every tier but
  `advisory`, because the gate counts an unrecoverable row as blocking too: a finding that cannot be read as advisory
  is never read as clear. `unresolved_blocking` and `next_action` read `blocking`, never `tier`.
- `needs_reply` is true for the findings the `triage` decision is waiting on, so `next_action` is `triage` exactly
  when some finding has it. `inconclusive_heads` counts the heads in a row, newest first, whose newest reply to this
  finding carries the verdict `inconclusive`. It reads replies from earlier reviews too, and counts only logins with
  write access: a reply whose author's permission cannot be read is left out.
- `claim` and `locs` are what the latest review found, from the finding's state-block row. A re-review can keep an
  existing thread for a finding whose claim changed, so these, not the thread's first comment, say what to judge.
  The review then replies in the thread with a `claim-update` comment carrying the new claim.
  `claim_matches_comment` is `true` when the thread shows this claim (its first comment, or the newest `claim-update`
  reply from the same author), `false` when it does not, and `null` when there is no row or its claim could not be
  read (then `claim` is `null`, `locs` is empty and the comment is the only text) or no comment. `claim_head` is the
  head of the review that wrote the claim the thread shows (its newest `claim-update` reply, else its first comment)
  when that is this claim, and `null` otherwise; `head` stays the head the thread was first posted on. `locs` are
  where the review that last saw the finding placed it, not positions as of `claim_head`: a re-found finding's
  lines move with the code, a carried one keeps its older lines. A thread that
  gets a `claim-update` reply while resolved is reopened, so GitHub does not fold the new claim away (best effort: a
  token that cannot reopen threads only logs it).
- `unresolved_blocking` is the count in a red gate's description when it has one. Otherwise it is the number of
  live blocking findings in `findings`.
- `report.outcome_code` is the `CRYSK-*` code of the newest outcome comment, when that comment has one. A comment
  posted before the codes were renamed names a `PRH-*` code, reported as the `CRYSK-*` code it became.
- `report.engine_version` is the Crysk version that wrote the summary, from the summary's admission block. It is
  read only from a summary a bot posted (`github-actions[bot]` or a GitHub App), and is `null` for a summary from an
  engine older than the field, or one a person posted.
- `reason_code` names the decision behind `next_action`, one code per decision, so a tool branches on it instead of
  on gate text. `reason` stays the sentence for a person. The codes are listed below.
- `forced_runs_on_head` counts the `/crysk review`, `/crysk review --full` and `/crysk recheck` comments that apply to
  this head: those from the head's first `crysk` status on, plus those up to 3 minutes before it, the time a command
  takes to start the run that writes that status. With no status yet it counts the last 3 minutes. No field links a
  status to its comment, so the window can miss both ways: a command left on the previous head just before a push is
  counted, and one whose run sat queued for longer than 3 minutes is not. It reads the head's status history. If
  that read fails, it counts from the head's latest `crysk` status instead, which can undercount.
- `skills_reload` is `npx -y crysk@<running CLI version> skills load crysk-loop` when the version recorded for this
  repository in `~/.crysk/skills/engines.json` differs from the CLI running status, and `null` otherwise. Status
  records `engine_version` there first, and an older pull request does not replace a newer entry. The loader checks
  that the recorded version exists as a GitHub tag before it runs it, from an empty directory and with no `node_modules/.bin`
  on `PATH`, so the checkout cannot supply the output. An `npx` command an agent runs inside a checkout, this one included, can still resolve that
  checkout's `node_modules`.

`next_action` is decided in this order, and the first match wins:

| `next_action` | When |
| --- | --- |
| `wait` | The gate is pending and in flight (less than 90 minutes old). |
| `review` | No `crysk` (or `pr-hero`) status is on the head and no size or cost skip notice applies, the gate errored, a pending gate is older than 90 minutes and no run holds it, the gate is red over a partial review (`crysk: review partial (N of M hunters failed, set abc123)` or its carried form), or the gate passed over a partial review of this head (some reviewers failed), which the engine itself runs again. |
| `done` | The gate passed over a complete review of this head, and every finding posted on this head has a reply at that head. A green over answered findings no review verified (`crysk: N answered finding(s), fixes unverified`) is `done` too, and its reason says so. An override that turned the gate green is `done` even when a finding is still unanswered, because a human unlocked the head. A partial review of an older head is not this head's to act on. A finding that lives only in the summary comment (outside the diff, `comment_id: null`) has no thread a reply could land in, so it is never owed, but the reason counts it ("N finding(s) live only in the summary comment … read them there before merging"). |
| `triage` | The gate is red and a live blocking finding on this head has no triage reply that answers this review: the newest reply the gate counts must name it (a reply from an earlier review of a carried finding does not, and a reply from a login without write access is not counted; the reason names such logins). A finding with no comment counts too: it is answered by a top-level reply that names its row. Or the gate passed without an override and a finding posted on this head has no reply at that head: the triage skill answers advisory findings too. |
| `fix` | The gate is red, every live blocking finding has a reply to this review, and one of them is tagged `applied`, so there is a fix to push. Push it; the next review verifies it. A head no review read (a carried red, or `report.head` differs from `head`) is never `fix`: those fixes were already pushed. |
| `recheck` | The gate is red and a live blocking finding with a review thread, or one listed only in the summary, is answered `dismissed` with no CI ruling on this head, or an `inconclusive` one. A finding listed only in the summary counts here only under a gate that states a blocking count. Comment `/crysk recheck`; the CI adjudicator rules on it. |
| `review` | The gate is red, and the CI adjudicator upheld every dismissal of a live blocking finding on this head. The recheck only posted the rulings; run `/crysk review`, and that review no longer counts them. |
| `override-or-fix` | A carried red (a blocking red, or a partial review), or a red on a head `report.head` does not name, with an `applied` reply: the replies leave nothing to push, so comment `/crysk review` or ask for `/crysk override`. An unruled dismissal there goes to `recheck` first. A fix that is still local is pushed first: on a skipped push the gate reads the replies and can turn green, marked unverified, or, under a used-up budget or `manual_only`, hold the head for a manual review. Or the gate is red, every live blocking finding is answered, and none can clear without a fix: none is `applied` or pending a CI ruling (a rejected dismissal, a `deferred` or `misclassified` tag, or a dismissed legacy top-level finding comment, which nothing can rule on). A size- or spend-ceiling-skipped review also lands here, including in advisory mode, which writes no status: there a size or cost skip notice from a bot or a `ci_trusted_actors` login, on a head with no summary, is the signal. The notice names no head, so it can come from an earlier push. The gate is red over a partial review's repeat form (`crysk: review partial again (N of M hunters failed, set abc123)`): the same hunters failed on the previous partial review, so a retry already failed the same way and the unlock is a route fix or `/crysk override`. Fix and push, or run `/crysk override`. The gate is also `pending` on a manual-review hold (`crysk: waiting for a manual review (<reason>)`, checked before `wait`): no review read the head and none will on its own, so comment `/crysk review` to verify it or `/crysk override` to merge it unverified. |

`reason_code` is one of:

| `next_action` | `reason_code` |
| --- | --- |
| `wait` | `review_in_flight` |
| `review` | `pending_status_stale`, `no_gate_status`, `review_did_not_finish`, `partial_review_on_green`, `review_needs_trigger`, `dismissals_upheld`, `partial_review` |
| `done` | `override_active`, `green_fixes_unverified`, `nothing_to_review`, `review_passed` |
| `triage` | `green_replies_owed`, `blocking_replies_owed` |
| `fix` | `applied_fix_to_push` |
| `recheck` | `dismissal_ruling_pending` |
| `override-or-fix` | `manual_review_hold`, `carried_red_findings_open`, `carried_red_all_answered`, `carried_partial_all_answered`, `review_skipped`, `partial_review_repeated`, `blocking_answered_still_open`, `red_without_live_finding` |

The command fails closed, except for the status history above. A failed `gh` read, a read that never answers within its bound, a truncated comment list,
a reply author's permission that does not read, or a gate status it cannot read exits 1 with nothing on stdout, so a
partial answer never looks like a clean PR.

`crysk status` reads triage replies exactly as the gate does: it asks GitHub whether each reply's author has write
access (once per login, also across a `--wait`), drops the replies the gate would drop, and lets the newest remaining
one decide. Under a green gate the rule is looser on purpose: every finding posted on the head is owed a reply, and a
reply from anyone satisfies it, because the gate reads no reply there.

## Optional inputs

| Input | Default | Purpose |
|---|---|---|
| `pr-number` | resolved from the triggering event | Override when triggering from an event that carries no pull request. Only a legacy `pr-hero-force.yml` sets it, from its dispatch input; the current workflow passes nothing. |
| `force` | `false` | Bypass the size gate, CI admission, and the platform's limits for this run. A `/crysk review` comment from a user with write access sets it on its own; a legacy `pr-hero-force.yml` sets it to `true`. A forced run that reviews a head clears a size or limits skip's `failure` status. |
| `mode` | `gate` | The commit status the review sets: `gate` turns it `failure` on blocking findings and on a size or limits skip, `advisory` keeps it `success` for a finished review. See [Gate mode](#gate-mode-the-status-is-the-check). |
| `full` | `false` | On a re-review, widen discovery to the full pull request range (`--full`). A `/crysk review --full` comment sets it on its own; a legacy `pr-hero-force.yml` passes its `full` dispatch input. Use it when a prior review of the same head was hollow or wrong. |
| `model` | empty | One model for every step but the materiality judge's (`claude:opus-latest`, `opencode:<provider>/<model>`; a bare `sonnet`, `opus`, `haiku` or `fable` means its `-latest` model), outranking `models`. No effort and no fallbacks. It builds no OpenCode auth file: name an OpenCode model in `models`. |
| `scout` | empty | Removed: the scout stage no longer exists. The input is still declared and is ignored, with a warning (`the scout input is ignored: the scout stage was removed`). |
| `post` | `true` | Set `false` to run the review and write outputs/summary without posting to the PR. |
| `step-summary` | `true` | Set `false` to skip the `$GITHUB_STEP_SUMMARY` write. |
| `anthropic-api-key`, `claude-token`, `opencode-auth`, `routing` | empty | Removed. A value in any of them stops the run with [`CRYSK-INPUT-REMOVED`](#crysk-input-removed): pass the `CRYSK_*` secrets in `crysk-secrets`, and the models per role in `models`. |
| `crysk-secrets` | empty | The credentials: `NAME=value` lines naming each `CRYSK_*` secret. See [`CRYSK_*` secrets](#crysk_-secrets). |
| `models` | empty | The models per role, as JSON (the `models` object of a person config), from `vars.CRYSK_MODELS`. See [OpenCode in CI](#opencode-in-ci) and [Configuration, Models](configuration.md#models). Empty: every step runs its prompt's model. Ignored, with a warning, on a repository whose platform settings apply. |
| `operation` | `review` | `review` reviews a pull request; `refresh-credential` renews a subscription login, and only the Crysk platform dispatches it. See [Subscription logins](#subscription-logins). Empty is a review. |
| `refresh-provider` | empty | With `operation: refresh-credential`, the OpenCode provider id whose login is renewed (`openai`). |
| `credentials` | empty | The Claude credential order, as JSON (`{"claude": ["subscription", "api_key"]}`), from `vars.CRYSK_CREDENTIALS`. Empty: the subscription first. Ignored like `models`. |
| `profile` | empty | The model profile, `claude` or `openai`, from `vars.CRYSK_PROFILE`. `models` still wins role by role. An unknown profile fails the run (`CRYSK-CONFIG-INVALID`). Empty: `claude`. Ignored like `models`. |

## Error codes

When the action stops with an error, the annotation and the job summary start with the owner, then say what is wrong, why, and the command that fixes it. The owner tells you whose fix it is: **Your configuration:** means a secret, a variable, a workflow permission or a repository file needs a change; **Provider `<name>`:** means the provider rejected, limited or failed the request; **Crysk defect:** means Crysk itself failed, and the fix reports it with the run URL; **Unclassified:** means Crysk could not attribute the failure and says so instead of guessing. **Not reviewed:** is a notice for a run that a newer push superseded, not an error.

<a id="prh-cred-missing"></a>

### CRYSK-CRED-MISSING

**Owner:** your configuration

**What:** No credential for the {backend} route reached the action

**Why:** Crysk cannot authenticate, so it cannot review this PR

**Fix**, on a Claude route:

Set one credential for the route you use:

```bash
claude setup-token && gh secret set CRYSK_CLAUDE_OAUTH_TOKEN
gh secret set CRYSK_CLAUDE_API_KEY
```

If the secret is already set, check that the workflow passes it to the action in the `crysk-secrets` input, one NAME=value line per secret, for example `CRYSK_CLAUDE_OAUTH_TOKEN=${{ secrets.CRYSK_CLAUDE_OAUTH_TOKEN }}`: a secret the workflow does not pass never reaches Crysk.

Dependabot PRs read Dependabot secrets, so set this one too:

```bash
gh secret set --app dependabot CRYSK_CLAUDE_OAUTH_TOKEN
```

Then re-run the workflow:

```bash
gh run rerun {runId}
```

**Fix**, on an OpenCode route:

Set the OpenCode credential of each provider your models use:

```bash
gh secret set CRYSK_OPENCODE_<PROVIDER>_API_KEY
```

<PROVIDER> is the provider id uppercased with `-` and `.` as `_` (`deepseek` is DEEPSEEK).

Then add <PROVIDER> to the workflow's provider variable. This command replaces the list, so include every provider you use:

```bash
gh variable set CRYSK_OPENCODE_PROVIDERS --body '["<PROVIDER>"]'
```

For OpenAI, set an OpenAI API key. A ChatGPT plan is not supported in this Action: it needs the Crysk GitHub App (https://crysk.dev/docs/github-actions/openai/).

```bash
gh secret set CRYSK_OPENCODE_OPENAI_API_KEY
```

Then add OPENAI to the workflow's provider variable. This command replaces the list, so include every provider you use:

```bash
gh variable set CRYSK_OPENCODE_PROVIDERS --body '["OPENAI"]'
```

If the secret is already set, check that the workflow passes it to the action in the `crysk-secrets` input, one NAME=value line per secret, for example `CRYSK_OPENCODE_DEEPSEEK_API_KEY=${{ secrets.CRYSK_OPENCODE_DEEPSEEK_API_KEY }}`: a secret the workflow does not pass never reaches Crysk.

Dependabot PRs read Dependabot secrets, so set this one too:

```bash
gh secret set --app dependabot CRYSK_OPENCODE_<PROVIDER>_API_KEY
```

A Claude route uses `CRYSK_CLAUDE_OAUTH_TOKEN` instead, from `claude setup-token`.

Then re-run the workflow:

```bash
gh run rerun {runId}
```

<a id="prh-input-removed"></a>

### CRYSK-INPUT-REMOVED

**Owner:** your configuration

**What:** The workflow passes inputs Crysk no longer reads: {detail}

**Why:** Crysk now takes its credentials only from the CRYSK_* secrets in the crysk-secrets input, and its models only from `models`, so a review would run without the credential or models the workflow names

The trigger stops the run before anything is installed when the workflow passes a value in `anthropic-api-key`, `claude-token`, `opencode-auth` or `routing`, whatever else it passes. The inputs stay declared only so this message can name them; an old input left empty (an unset secret) is not refused. `{detail}` lists the inputs that had a value.

**Fix:**

Set the CRYSK_* secret that replaces each old credential input:

```bash
claude setup-token && gh secret set CRYSK_CLAUDE_OAUTH_TOKEN
gh secret set CRYSK_CLAUDE_API_KEY
gh secret set CRYSK_OPENCODE_<PROVIDER>_API_KEY
```

claude-token becomes CRYSK_CLAUDE_OAUTH_TOKEN and anthropic-api-key becomes CRYSK_CLAUDE_API_KEY. opencode-auth becomes one CRYSK_OPENCODE_<PROVIDER>_API_KEY per provider your models use, <PROVIDER> being the provider id uppercased with `-` and `.` as `_`. For OpenAI that is CRYSK_OPENCODE_OPENAI_API_KEY. A ChatGPT plan is not supported in this Action: it needs the Crysk GitHub App (https://crysk.dev/docs/github-actions/openai/).

In the workflow, delete the old lines under `with:` and pass the secrets in one `crysk-secrets: |` block, one NAME=value line per secret, for example `CRYSK_CLAUDE_OAUTH_TOKEN=${{ secrets.CRYSK_CLAUDE_OAUTH_TOKEN }}`.

The routing input becomes the `models` input: set your models per role in the CRYSK_MODELS variable, and pass it as `models: ${{ vars.CRYSK_MODELS }}` (a repository connected to the Crysk platform takes them from its model settings instead).

```bash
gh variable set CRYSK_MODELS --body '{"default": ["claude:sonnet-latest"]}'
```

Then re-run the workflow:

```bash
gh run rerun {runId}
```

<a id="prh-cred-unusable"></a>

### CRYSK-CRED-UNUSABLE

**Owner:** your configuration

**What:** The {backend}/{provider} route for {step} has no usable credential ({detail})

**Why:** the credential store does not hold what this route needs

**Fix**, by failure class:

#### `missing_provider_record`

**What:** The route {provider}/{model} has no usable credential record

Every hunter of the run failed on the missing record, so the lead names the route. When the route is not known, the sentence reads "The {backend}/{provider} route for {step} has no usable credential ({detail})".

Set {provider}'s secret and pass it in the crysk-secrets input:

```bash
gh secret set CRYSK_OPENCODE_<PROVIDER>_API_KEY
```

<PROVIDER> is the provider id uppercased with `-` and `.` as `_` (`deepseek` is DEEPSEEK).

Then add <PROVIDER> to the workflow's provider variable. This command replaces the list, so include every provider you use:

```bash
gh variable set CRYSK_OPENCODE_PROVIDERS --body '["<PROVIDER>"]'
```

#### `missing_subscription_record`

On the Claude route (`backend` is `claude-code`, or no OpenCode backend):

Log in again with `claude setup-token`, then set `CRYSK_CLAUDE_OAUTH_TOKEN`:

```bash
claude setup-token && gh secret set CRYSK_CLAUDE_OAUTH_TOKEN
```

On the OpenCode route (`backend` is `opencode`):

Provider `openai` has no usable ChatGPT login. In GitHub Actions, bill per token with an OpenAI API key:

```bash
gh secret set CRYSK_OPENCODE_OPENAI_API_KEY
```

Then add OPENAI to the workflow's provider variable. This command replaces the list, so include every provider you use:

```bash
gh variable set CRYSK_OPENCODE_PROVIDERS --body '["OPENAI"]'
```

Stop passing CRYSK_OPENCODE_OPENAI_OAUTH in the crysk-secrets input: the login is used while it is passed. A ChatGPT plan is not supported in this Action: it needs the Crysk GitHub App (https://crysk.dev/docs/github-actions/openai/).

On a repository connected to Crysk, reconnect the provider in the Crysk dashboard.

Locally, run `opencode auth login` and choose ChatGPT.

#### `subscription_expiring`

**What:** The {provider} subscription login for {step} expires before the review would finish

**Why:** A review never renews a subscription login whose provider rotates its refresh token: renewing it inside the run would spend the stored login and lose the new one with the run's copy

On a repository connected to Crysk, the platform renews the login before it expires. If it did not, reconnect the provider in the Crysk dashboard.

On a workflow you manage yourself, nothing renews the secret, so a ChatGPT login does not last. Set an OpenAI API key and stop passing the `_OAUTH` secret in the crysk-secrets input:

```bash
gh secret set CRYSK_OPENCODE_OPENAI_API_KEY
```

Then add OPENAI to the workflow's provider variable. This command replaces the list, so include every provider you use:

```bash
gh variable set CRYSK_OPENCODE_PROVIDERS --body '["OPENAI"]'
```

A ChatGPT plan is not supported in this Action: it needs the Crysk GitHub App (https://crysk.dev/docs/github-actions/openai/).

Locally, run any `opencode` request once (it renews your login in place), or `opencode auth login` again.

A review refuses to start when the login's access token expires within two hours, and a review step refuses a
login that has already expired. The review's copy of the login never carries the refresh token of a provider
that rotates it (`openai`), so the review cannot renew it.

#### `malformed_payload`

**What:** The credential store is not usable: {detail}

Check that the store is a JSON object:

```bash
jq -e 'type=="object"' ~/.local/share/opencode/auth.json
```

In CI the action builds this file from the CRYSK_OPENCODE_* secrets: re-set the one for this provider.

```bash
gh secret set CRYSK_OPENCODE_<PROVIDER>_API_KEY
```

When `{detail}` names a `CRYSK_*` secret, the `crysk-secrets` input was refused. See
[`CRYSK_*` secrets](#crysk_-secrets). Re-set the CRYSK_* secret the message names. For OpenAI, set an API key and stop passing the _OAUTH secret in the crysk-secrets input:

```bash
gh secret set CRYSK_OPENCODE_OPENAI_API_KEY
```

Then add OPENAI to the workflow's provider variable. This command replaces the list, so include every provider you use:

```bash
gh variable set CRYSK_OPENCODE_PROVIDERS --body '["OPENAI"]'
```

A ChatGPT plan is not supported in this Action: it needs the Crysk GitHub App (https://crysk.dev/docs/github-actions/openai/).

When `{detail}` is `CRYSK_OPENCODE__API_KEY has a value but no provider: an unused OpenCode slot must be empty`,
the Crysk platform passed an OpenCode key through a provider slot with no provider name, so Crysk cannot tell
whose key it is: the platform's provider slots for this run are empty while a key was forwarded. Re-setting the
secret does not help. Open the repository's model settings on the Crysk platform, save the OpenCode provider
whose key this is again so its slot names the provider, then re-run the workflow. In a workflow you wrote
yourself, name the provider in the line (`CRYSK_OPENCODE_<PROVIDER>_API_KEY`) and leave an unused slot as
`CRYSK_OPENCODE__API_KEY=` with nothing after it.

#### `source_read_failed`

Set the secret again:

```bash
gh secret set {secret}
```

#### `env-absent`

Set the secret again:

```bash
gh secret set {secret}
```

<a id="prh-cred-rejected"></a>

### CRYSK-CRED-REJECTED

**Owner:** your configuration

**What:** provider {provider} rejected the credential in {secret}

**Why:** it is expired, revoked, or a short-lived /login session token

**Fix:**

```bash
claude setup-token && gh secret set CRYSK_CLAUDE_OAUTH_TOKEN
```

Or, for an API key, create a new key in the Claude Console and set it:

```bash
gh secret set CRYSK_CLAUDE_API_KEY
```

Or, for OpenCode, set the provider's key again:

```bash
gh secret set CRYSK_OPENCODE_<PROVIDER>_API_KEY
```

Then ask for a new review:

```bash
gh pr comment {pr} --body "/crysk review"
```

On a workflow set up before the rename, comment `/crysk review` instead. Its workflow is still named
`pr-hero Review`. The artifact name comes from the action, so a run of this release uploads
`crysk-run-<pr-number>-<head-sha>` and a run of an older action release `pr-hero-run-<pr-number>-<head-sha>`.

When every failed hunter reports the secret it ran on, the fix starts with the one for that secret. In the
action, `{secret}` is the `CRYSK_*` secret the workflow passes (`CRYSK_CLAUDE_API_KEY` or
`CRYSK_CLAUDE_OAUTH_TOKEN`); a local run names the Claude CLI's own variable (`ANTHROPIC_API_KEY` or
`CLAUDE_CODE_OAUTH_TOKEN`), which it exports itself. An OpenCode route names its own secret,
`CRYSK_OPENCODE_<PROVIDER>_API_KEY` or `CRYSK_OPENCODE_OPENAI_OAUTH`, and gets the OpenCode variants below. A provider
that answers HTTP 401 is a rejected credential whatever its words.

#### `api_key`

**Why:** the key is invalid, expired or revoked, and it is the Claude credential this run chose from credentials.claude

The rejected secret is a per-token credential, `CRYSK_CLAUDE_API_KEY` in the action, `ANTHROPIC_API_KEY` locally (or `ANTHROPIC_AUTH_TOKEN` from an engine before `credentials.claude`). A run starts on the first credential in `credentials.claude` that is set (see [Configuration, Credentials](configuration.md#credentials)), so the key ran because it came first or because the subscription was not set. A rejected key never moves the run to another credential. Deleting the key is not needed to move the run to the subscription: the order decides.

**Fix:**

Create a new key in the Claude Console and set it:

```bash
gh secret set {secret}
```

Or run on the subscription: set CRYSK_CLAUDE_OAUTH_TOKEN and put subscription first in `credentials.claude` (the default order).

Then ask for a new review:

```bash
gh pr comment {pr} --body "/crysk review"
```

On a workflow set up before the rename, comment `/crysk review` instead.

#### `oauth`

**Why:** it is expired, revoked, or a short-lived /login session token

The rejected secret is the subscription token, `CRYSK_CLAUDE_OAUTH_TOKEN` in the action, `CLAUDE_CODE_OAUTH_TOKEN` locally.

**Fix:**

```bash
claude setup-token && gh secret set {secret}
```

Then ask for a new review:

```bash
gh pr comment {pr} --body "/crysk review"
```

On a workflow set up before the rename, comment `/crysk review` instead.

#### `opencode_api_key`

**Why:** the provider refused the API key in that secret: it is invalid, expired or revoked

The rejected secret is an OpenCode provider's key, `CRYSK_OPENCODE_<PROVIDER>_API_KEY`.

**Fix:**

Create a new key with the provider and set it:

```bash
gh secret set {secret}
```

Then ask for a new review:

```bash
gh pr comment {pr} --body "/crysk review"
```

On a workflow set up before the rename, comment `/crysk review` instead.

#### `opencode_oauth`

**Why:** the ChatGPT login recorded in that secret is expired or revoked

The rejected secret is the OpenAI subscription record, `CRYSK_OPENCODE_OPENAI_OAUTH`.

**Fix:**

This Action cannot renew a ChatGPT login. Bill per token instead: set an OpenAI API key and stop passing {secret} in the crysk-secrets input (the login is used while it is passed):

```bash
gh secret set CRYSK_OPENCODE_OPENAI_API_KEY
```

Then add OPENAI to the workflow's provider variable. This command replaces the list, so include every provider you use:

```bash
gh variable set CRYSK_OPENCODE_PROVIDERS --body '["OPENAI"]'
```

A ChatGPT plan is not supported in this Action: it needs the Crysk GitHub App (https://crysk.dev/docs/github-actions/openai/).

On a repository connected to Crysk, reconnect the provider in the Crysk dashboard.

Then ask for a new review:

```bash
gh pr comment {pr} --body "/crysk review"
```

On a workflow set up before the rename, comment `/crysk review` instead.

<a id="prh-model-unavailable"></a>

### CRYSK-MODEL-UNAVAILABLE

**Owner:** provider

**What:** Provider {provider} does not serve the model configured for {step}

**Why:** the configured models name a model this provider does not offer

**Fix:**

Set a model this provider serves for this step's role in `models` (on the Crysk platform, the model settings).

List the models this provider serves:

```bash
opencode models {provider}
```

#### `every_hunter`

**What:** the configured model {model} is not served by this provider

Every hunter of the run was refused for the same model, so the lead names the provider and the sentence names the model. When the model is not known, the sentence says "the configured model" and nothing else. A run where any hunter failed another way keeps `CRYSK-HUNTERS-FAILED`.

#### `provider_configuration_invalid`

**Owner:** your configuration

The `provider_configuration_invalid` cause shares this code. Its lead stays `Your configuration:`, and the fix is the one above.

<a id="prh-promptset-invalid"></a>

### CRYSK-PROMPTSET-INVALID

**Owner:** your configuration

**What:** The prompt set is invalid: {detail}

**Why:** an agent file or PRHERO_EXTRA_HUNTERS entry cannot be loaded

**Fix:**

Fix the file or `agents_dir`, then check for free:

```bash
crysk review --pr {pr} --dry-run
```

<a id="prh-gotchas-missing"></a>

### CRYSK-GOTCHAS-MISSING

**Owner:** your configuration

**What:** the review instructions file (REVIEW.md or .crysk/gotchas.md) is empty or still the scaffold

**Why:** a file that exists must hold real repository rules; with no file at all the review runs on the default guidance

**Fix:**

Write real rules and facts about this repository into the file (REVIEW.md at the repository root, or .crysk/gotchas.md), delete the scaffold marker line if it is there, and commit it to the base branch (comment-triggered runs read the base branch). Or delete the file to review with the default guidance only.

<a id="prh-config-invalid"></a>

### CRYSK-CONFIG-INVALID

**Owner:** your configuration

**What:** .crysk/config.json is invalid: {detail}

**Why:** Crysk refuses to guess repository settings

**Fix:**

Fix the file, then check it:

```bash
crysk review --pr {pr} --dry-run
```

#### `models-input`

The workflow's `models` input, filled from the `CRYSK_MODELS` variable, is not a valid models object. Crysk names the input and never echoes its value.

**What:** The models input is invalid: {detail}

**Why:** Crysk refuses to guess which model each role should use

**Fix:**

Fix the models per role, a JSON object from role to model list, and set the variable again:

```bash
gh variable set CRYSK_MODELS --body "$(jq -c . models.json)"
```

The workflow passes it as `models: ${{ vars.CRYSK_MODELS }}`.

Then re-run the workflow:

```bash
gh run rerun {runId}
```

#### `credentials-input`

The workflow's `credentials` input, filled from the `CRYSK_CREDENTIALS` variable, is not a valid Claude credential order. Crysk names the input and never echoes its value.

**What:** The credentials input is invalid: {detail}

**Why:** Crysk refuses to guess which Claude credential to use

**Fix:**

Fix the Claude credential order, a JSON object such as {"claude": ["subscription", "api_key"]}, and set the variable again:

```bash
gh variable set CRYSK_CREDENTIALS --body "$(jq -c . credentials.json)"
```

The workflow passes it as `credentials: ${{ vars.CRYSK_CREDENTIALS }}`.

Then re-run the workflow:

```bash
gh run rerun {runId}
```

#### `profile-input`

The workflow's `profile` input, filled from the `CRYSK_PROFILE` variable, is not a known profile. Crysk names the input and never echoes its value.

**What:** The profile input is invalid: {detail}

**Why:** Crysk refuses to guess which models the review should run

**Fix:**

Set the variable to a known profile, for example:

```bash
gh variable set CRYSK_PROFILE --body openai
```

The workflow passes it as `profile: ${{ vars.CRYSK_PROFILE }}`.

Then re-run the workflow:

```bash
gh run rerun {runId}
```

<a id="prh-token-permission"></a>

### CRYSK-TOKEN-PERMISSION

**Owner:** your configuration

**What:** The workflow token lacks `{scope}: write`

**Why:** Crysk cannot post its result on the PR

**Fix:**

Add `{scope}: write` to the job's `permissions:`, or re-scaffold the workflow:

```bash
crysk ci init --force
```

#### `no-scope`

When the scope is not known, Crysk names the refusal and not a scope it cannot know.

**What:** GitHub refused the workflow token (HTTP 403) during {step}

**Why:** Crysk cannot post its result on the PR

**Fix:**

Check that the workflow passes `github-token: ${{ secrets.GITHUB_TOKEN }}` on the action step, and keeps the `permissions:` block that `crysk ci init` scaffolds:

```bash
crysk ci init --force
```

<a id="prh-github-token-invalid"></a>

### CRYSK-GITHUB-TOKEN-INVALID

**Owner:** your configuration

**What:** The github-token input is invalid

**Why:** every GitHub API call is rejected

**Fix:**

Set `github-token: ${{ secrets.GITHUB_TOKEN }}` on the action step.

<a id="prh-github-unavailable"></a>

### CRYSK-GITHUB-UNAVAILABLE

**Owner:** provider

**What:** the GitHub API failed (HTTP {detail})

**Why** and **Fix**, by cause:

#### `rate_limit`

**What:** the GitHub API rate limit was reached

**Why:** GitHub has throttled this token, so an immediate retry would fail the same way

**Fix:**

Wait for the limit to reset, then re-run the workflow:

```bash
gh run rerun {runId}
```

#### `server`

**Why:** the failure happened on GitHub's side, and a retry may succeed

**Fix:**

Re-run the workflow:

```bash
gh run rerun {runId}
```

<a id="prh-pr-unresolved"></a>

### CRYSK-PR-UNRESOLVED

**Owner:** your configuration

**What:** Crysk could not determine the pull request number or head

**Why:** nothing can be posted on a PR it cannot identify

**Fix:**

Run from a pull_request or issue_comment event, or pass the `pr-number` input.

#### `malformed-input`

The `pr-number` input was given but is not a positive integer. Crysk names the input and never echoes its value.

**What:** Crysk could not determine the pull request number or head ({detail})

**Why:** nothing can be posted on a PR it cannot identify

**Fix:**

Pass a positive integer as the `pr-number` input.

<a id="prh-status-write-failed"></a>

### CRYSK-STATUS-WRITE-FAILED

**Owner:** unclassified

**What:** Crysk could not write its commit status ({detail})

**Why:** the required check has no result for this head without it

**Fix:**

Re-run the failed jobs:

```bash
gh run rerun {runId} --failed
```

If it repeats, report it.

#### `permission`

**Owner:** your configuration

**Why:** the required check has no result for this head without it

**Fix:**

Add `statuses: write` to the job's `permissions:`, or re-scaffold the workflow:

```bash
crysk ci init --force
```

#### `server`

**Owner:** provider

**Why:** the required check has no result for this head without it

**Fix:**

Re-run the workflow:

```bash
gh run rerun {runId}
```

<a id="prh-runtime-unavailable"></a>

### CRYSK-RUNTIME-UNAVAILABLE

**Owner:** Crysk in the action, your configuration locally

**What:** a runtime Crysk depends on is unusable: {detail}

#### `action`

**Why:** the action installs this runtime itself, so this is a Crysk defect

**Fix:**

Report it with this run:

```bash
gh issue create -R cryskai/crysk --title "CRYSK-RUNTIME-UNAVAILABLE" --body "{runUrl}"
```

#### `local`

**Why:** a required tool is missing from your environment

**Fix:**

Reconcile the crysk install:

```bash
crysk upgrade --reconcile
```

<a id="prh-install-failed"></a>

### CRYSK-INSTALL-FAILED

**Owner:** unclassified

**What:** The {step} step failed

**Why:** a download or install step failed, and Crysk cannot tell which external cause it was

**Fix:**

Re-run only the failed jobs:

```bash
gh run rerun {runId} --failed
```

If it repeats, report it.

<a id="prh-provider-limited"></a>

### CRYSK-PROVIDER-LIMITED

**Owner:** provider

**What:** rate limit or quota reached

**Why:** the provider has throttled this account or key, so an immediate retry would fail the same way

**Fix:**

Wait, or raise the quota, then ask for a new review:

```bash
gh pr comment {pr} --body "/crysk review"
```

On a workflow set up before the rename, comment `/crysk review` instead.

When every failed hunter ran out of quota (the Claude CLI reports an empty Anthropic credit balance, a spend limit and a subscription usage window this way), the run renders this code with the provider's own words in the sentence, so the commit status says which limit it was. These causes are not retried: a retry within minutes cannot succeed. The variants below pick the fix from the secret the hunters ran on. The provider's words come first in the sentence of every variant that quotes them, so the 140-character commit status keeps them (the reset time of a usage limit included) and the explanation after them is what gets clipped.

#### `every_hunter`

**What:** {detail} (rate limit or quota reached)

Every hunter of the run failed on the same limit, and all of them reported the same words from the provider, which fill `{detail}`. The secret they ran on is not known, so the fix is the default one. Hunters that reported different words, or none, render this code without the quote.

#### `api_key`

**What:** {detail}: the Anthropic account behind the API key has no credit left or reached its spend limit

**Why:** the provider refuses every request until the account has credit again, so a retry would fail the same way

**Fix:**

Add credit to the Anthropic account behind the API key (Claude Console → Plans & Billing), or set CRYSK_CLAUDE_OAUTH_TOKEN and list subscription in `credentials.claude`: a run then moves to the subscription when the key runs out.

Then ask for a new review:

```bash
gh pr comment {pr} --body "/crysk review"
```

On a workflow set up before the rename, comment `/crysk review` instead.

#### `subscription`

**What:** {detail}: the Claude subscription reached its usage limit

**Why:** the subscription refuses requests until its usage window resets, so an immediate retry would fail the same way

**Fix:**

Re-run after the limit resets (the reset time is in the sentence above):

```bash
gh pr comment {pr} --body "/crysk review"
```

On a workflow set up before the rename, comment `/crysk review` instead.

Or set an API key: with api_key listed in `credentials.claude` (the default order lists it), a run moves to the key when the subscription runs out, billed per token and only within the size and dollar limits of a review billed per token:

```bash
gh secret set CRYSK_CLAUDE_API_KEY
```

#### `opencode_api_key`

**What:** the account behind {secret} reached a rate limit or quota

**Why:** the provider refuses requests on this key until the limit resets or the account has credit again, so an immediate retry would fail the same way

Every failed hunter ran on the same OpenCode provider key, `CRYSK_OPENCODE_<PROVIDER>_API_KEY`. The OpenCode transport does not report the provider's words, so the sentence names the secret instead.

**Fix:**

Wait for the limit to reset, or add credit or raise the quota on the provider account behind the key, then ask for a new review:

```bash
gh pr comment {pr} --body "/crysk review"
```

On a workflow set up before the rename, comment `/crysk review` instead.

Or set a key from an account that has quota:

```bash
gh secret set {secret}
```

#### `opencode_oauth`

**What:** the ChatGPT subscription behind {secret} reached its usage limit

**Why:** the subscription refuses requests until its usage window resets, so an immediate retry would fail the same way

Every failed hunter ran on the OpenAI subscription record, `CRYSK_OPENCODE_OPENAI_OAUTH`.

**Fix:**

Re-run after the limit resets:

```bash
gh pr comment {pr} --body "/crysk review"
```

On a workflow set up before the rename, comment `/crysk review` instead.

Or bill per token: set CRYSK_OPENCODE_OPENAI_API_KEY and stop passing {secret} in the crysk-secrets input (the subscription is used while it is passed):

```bash
gh secret set CRYSK_OPENCODE_OPENAI_API_KEY
```

Then add OPENAI to the workflow's provider variable. This command replaces the list, so include every provider you use:

```bash
gh variable set CRYSK_OPENCODE_PROVIDERS --body '["OPENAI"]'
```

<a id="prh-provider-unavailable"></a>

### CRYSK-PROVIDER-UNAVAILABLE

**Owner:** provider

**What:** unreachable

**Why:** the request did not complete, and the provider's outcome cannot be confirmed from here

**Fix:**

Re-run the workflow:

```bash
gh run rerun {runId}
```

<a id="prh-provider-refused"></a>

### CRYSK-PROVIDER-REFUSED

**Owner:** provider

**What:** the request was refused

**Why:** the provider's safety system declined this input

**Fix:**

Ask for a new review once:

```bash
gh pr comment {pr} --body "/crysk review"
```

On a workflow set up before the rename, comment `/crysk review` instead.

If it repeats, report it.

<a id="prh-engine-defect"></a>

### CRYSK-ENGINE-DEFECT

**Owner:** Crysk

**What:** Crysk hit an internal error ({detail}) in {step}

**Why:** this is a defect in Crysk, not in your configuration

**Fix:**

Report it, with this run:

```bash
gh issue create -R cryskai/crysk --title "CRYSK-ENGINE-DEFECT {detail}" --body "{runUrl}"
```

<a id="prh-hunters-failed"></a>

### CRYSK-HUNTERS-FAILED

**Owner:** unclassified

**What:** Every hunter failed in {step}: {detail}

**Why:** no hunter returned a result, so there is no finding to report

When every failed hunter reports the same one-line reason from the provider (a transient overload, say: `Anthropic API: Overloaded (HTTP 529)`), it replaces the generic reason after the colon, cut to fit the 140-character status description. A shared `quota_exhausted` cause renders `CRYSK-PROVIDER-LIMITED` instead, with the same words. A shared `auth_invalid` cause renders `CRYSK-CRED-REJECTED` when the record names the secret the hunters ran on and the provider; without them it keeps this code.

When every failed hunter shares a `model_unavailable` cause with its provider known, the run renders `CRYSK-MODEL-UNAVAILABLE` instead; when every failed hunter shares a `missing_provider_record` cause with its provider and model known, it renders `CRYSK-CRED-UNUSABLE`. Any other cause, a missing provider or model, a mix of causes, a hunter with no cause, or a `runtime_unavailable` cause keeps this code.

When every failed hunter ran on OpenCode and ended on the same OpenCode cause (`server_unresponsive`, `server_exited`, `provider_retrying` or `provider_quiet`), this code keeps its sentence, whose detail names the cause, and the fix is that cause's, in the four variants below. The cause is the `opencode_cause` field of each `hunter_failures` entry in the CLI record. The OpenCode transport sets it from what it observed, and it is never read back from the detail's words. A mix of causes, a hunter with no cause (every Claude hunter, and any OpenCode failure the transport could not explain), or a record written before the field keeps the generic fix. A shared `context_window_exceeded` cause keeps its own fix, and a shared transport cause with a code of its own keeps that code.

**Fix:**

Re-run the failed jobs:

```bash
gh run rerun {runId} --failed
```

If it repeats, report it.

#### `context_window_exceeded`

**Why:** the review input is too large for the model, so every hunter was refused and a re-run would send the same request

Every failed hunter shares the `context_window_exceeded` cause (the Claude CLI reports a prompt that is too long, or a request over the size limit, this way).

**Fix:**

Lower `max-changed-lines` in the workflow's `with:` block (or `max_changed_lines` in the repo config), or exclude paths in `.cryskignore` (`.prheroignore` in a repo set up before the rename), then ask for a new review:

```bash
gh pr comment {pr} --body "/crysk review"
```

On a workflow set up before the rename, comment `/crysk review` instead.

#### `server_unresponsive`

**Why:** the OpenCode server that runs the hunters stopped responding, so no hunter got an answer from the provider

The server's HTTP endpoints stopped answering (its status polls hung, or a session could not be created because its health check never answered).

**Fix:**

Re-run the failed jobs once:

```bash
gh run rerun {runId} --failed
```

If it repeats, update the Crysk action to its latest release and open an issue at github.com/cryskai/crysk with this run's URL. Do not attach the run's artifact to a public issue: it holds your diff and prompts.

#### `server_exited`

**Why:** the OpenCode server process exited while the hunters were running, so their sessions ended without an answer

The process Crysk launched exited on its own during the review.

**Fix:**

Re-run the failed jobs once:

```bash
gh run rerun {runId} --failed
```

If it repeats, update the Crysk action to its latest release and open an issue at github.com/cryskai/crysk with this run's URL. Do not attach the run's artifact to a public issue: it holds your diff and prompts.

#### `provider_retrying`

**Why:** the provider kept retrying until each hunter's time budget ran out, so no hunter got an answer

The last status the server reported for each hunter's session was a provider retry. When every hunter quotes the same message, the sentence above carries it.

**Fix:**

Check the provider's status and your plan's usage limits, then re-run later:

```bash
gh run rerun {runId} --failed
```

#### `provider_quiet`

**Why:** the provider answered but sent no content before each hunter's time budget ran out, so no hunter got an answer

The server kept answering, nothing was retrying, and no content arrived within the step's silence budget.

**Fix:**

Re-run the failed jobs:

```bash
gh run rerun {runId} --failed
```

If it repeats, route the hunters to another model with `models.hunter.general` in the `CRYSK_MODELS` variable.

<a id="prh-unclassified"></a>

### CRYSK-UNCLASSIFIED

**Owner:** unclassified

**What:** Crysk stopped at {step} and could not tell why

**Why:** rather than guess, it reports this honestly

**Fix:**

Re-run the failed jobs:

```bash
gh run rerun {runId} --failed
```

If it repeats, read the log and report it:

```bash
gh run view {runId} --log-failed
```

#### `github`

**What:** GitHub returned {detail} at {step}, and Crysk cannot tell whose fix it is

**Why:** Crysk does not map this GitHub status to an owner, so it does not guess

**Fix:**

Re-run the failed jobs:

```bash
gh run rerun {runId} --failed
```

If it repeats, read the log and report it:

```bash
gh run view {runId} --log-failed
```

<a id="prh-cancelled"></a>

### CRYSK-CANCELLED

**Owner:** unclassified

**Shown as:** `Not reviewed:`, as a notice rather than an error

**What:** The review was cancelled or superseded by a newer push

**Why:** a newer run replaces this one, so this result would describe an outdated head

**Fix:**

Ask for a review of the current head:

```bash
gh pr comment {pr} --body "/crysk review"
```

On a workflow set up before the rename, comment `/crysk review` instead.

## Troubleshooting

- **`crysk doctor`** locally reports whether `.github/workflows/crysk.yml` (or the pre-rename
  `pr-hero.yml`) exists, and is degraded if both do; inside Actions it
  reports whether the required secrets (or OpenCode auth file) are present (never their values).
- **The review was skipped** (size, limits, or admission) — comment `/crysk review` on the pull
  request. `gh run rerun` on the workflow re-evaluates the gates and skips again. On a workflow
  scaffolded before the comment trigger, run `gh workflow run pr-hero-force.yml -f pr=<n>` instead.
- **A `/crysk review` comment did nothing** — the comment trigger reads the workflow file from the
  default branch, so it works only once that file (with its `issue_comment` trigger) is merged there.
  The comment's first line must be exactly `/crysk review` or `/crysk review --full`, and its author needs
  write access to the repository. An older workflow file has no comment trigger at all: re-scaffold
  with `crysk ci init --force`.
- **The run is red and names a missing credential** — no `CRYSK_*` secret in the `crysk-secrets` input
  has a value. The step summary lists the `gh secret set` commands; adding a secret does not re-run past
  workflows, so re-run that run afterwards.
- **The run is red with `CRYSK-INPUT-REMOVED`** — the workflow still passes a value in a removed input
  (`anthropic-api-key`, `claude-token`, `opencode-auth`, `routing`). Re-run `npx -y crysk ci init --force`,
  or delete those lines and pass the `CRYSK_*` secrets in `crysk-secrets` and the models in `models`.
- **The run is red with `CRYSK-CONFIG-INVALID` naming the `models` or `credentials` input** — the
  `CRYSK_MODELS` or `CRYSK_CREDENTIALS` variable is not valid JSON or breaks a rule. The step's log names
  the entry; run the same object through `crysk config` locally (in `~/.crysk/config.json`) to see the
  message, then set the variable again.
- **Every re-run says "No changes to discover" after a hollow review** — a prior review of the same
  head completed without really reviewing (for example, every hunter returned nothing within
  seconds), and its summary marker now scopes discovery to nothing. On a head that was genuinely
  reviewed this message is expected and needs no action. Otherwise, comment `/crysk review --full`
  to re-discover the whole pull request; see [Re-review on demand](#re-review-on-demand).
- **No comment appears on the PR** — check `permissions: pull-requests: write` is present, and that at
  least one `CRYSK_*` secret is set and passed in `crysk-secrets`. Fork pushes never receive those
  secrets; a maintainer's `/crysk review` comment reviews them.
- **The review job is red** — never because of findings. Read `status` and the exit code to tell the causes
  apart: `error` is a fatal failure and the `::error::` annotation in the log names it; an **empty** `status`
  means every hunter died (the log shows their failures); `reviewed` with exit `3` means the review is
  incomplete (a hunter, the refuter, verify, adjudicate or the time ceiling failed) and `/crysk review`
  retries it; `reviewed` with exit `1` means some comments could not be posted, or no reviewer ran. See "Gate mode" above. An OpenCode model whose provider has no
  `CRYSK_OPENCODE_*` secret fails closed rather than skipping.
