# ci-workflows contributor instructions

This public repository holds reusable GitHub Actions workflows and composite actions. APKiwiOrg
repositories call the stress workflow. The site workflows have callers in the owner's private site
repositories, across more than one organisation, as listed below.
This file holds the rules for changing them.

## Routing

| Task | Go To |
| --- | --- |
| Call a reusable workflow or action | [README.md](README.md) |
| Edit a reusable workflow | `.github/workflows` |
| Edit a composite action | `.github/actions` |
| Verify a workflow or action change | `scripts/tests`, `.github/ci-scope.txt` |

## Rules

- Every job runs on a GitHub-hosted runner, pinned to an explicit image (`ubuntu-26.04`), never
  `ubuntu-latest` and never self-hosted. A hosted job of seconds takes `ubuntu-slim`, which costs a private
  caller least and has no versioned name. The repository is public, so a pull request could run code on a
  self-hosted runner. The one exception is a reusable
  workflow job whose runs-on reads a runner class from the caller, `${{ vars.CI_RUNNER_<CLASS> || '<hosted image>' }}`.
  Its workflow has a runner check that accepts only an empty value, `ubuntu-slim`, an `ubuntu-N.N` image or a
  packed provider label from a private caller. The check runs in a hosted job, or as the first step of the first
  class job, before any checkout, and every other class job waits for it. The `site-ci` action has the same
  check as its first step, for the runner of the job that calls it. Fleet labels stay forbidden.
  `scripts/check-workflows.sh` enforces the form of the line in the pre-commit hook and in CI.
- Every third-party action and reusable workflow, in a workflow or in an `action.yml` under
  `.github/actions`, is pinned to a full commit SHA with its version in a trailing comment. An `action.yml`
  holds no relative `uses: ./` path, since inside a composite action that is the caller's workspace. The
  same check enforces both. A new action adds its folder to `.github/dependabot.yml`.
- A reusable workflow or action calls an action of this repository at a commit too, since a relative path would
  be the caller's workspace. A branch that adds such a pin lands with a merge commit, because a squash drops the
  pinned one.
- Workflow and action inputs reach scripts only through `env`, never by expression interpolation into a
  `run` line.
- A load or stress run needs the owner's explicit permission before it starts. Ask first, as its own message,
  naming what runs, where, how many iterations and roughly how long. Never run one on the dev Mac.
- Callers pin this repository by commit SHA. A change here reaches a caller only when that caller moves its
  pin, so a breaking change to inputs names the callers to update in the same piece of work.
- `stress-test.yml` callers are the game repositories through game-template (the caller there is
  template-managed) and KhaozEngine directly.
- `site-deploy.yml` callers are every site repository on APKiwiOrg/site-template. The template's fleet sweep
  (`node scripts/check-fleet.mjs` there) lists them.
- The `site-ci` action's callers are every site repository on APKiwiOrg/site-template, the same list. Their one CI job calls it.
- `site-live-throttle-check.yml` callers are the site repositories on the template enquiry api.
- `osv-scan.yml` callers are every site repository on APKiwiOrg/site-template, the same list as `site-ci`.
- `site-maintenance.yml` callers are the site repositories on APKiwiOrg/site-template with the `accounts` profile.
- `site-catalog-import.yml` and `site-catalog-refresh.yml` callers are the site repositories on APKiwiOrg/site-template
  with the `catalog` profile.

## Code comments

Comments are rare. Comment only logic that departs from standard practice or rests on a niche
product, platform or API reason, and give that reason in one or two lines, with an upstream bug or
vendor link when one exists. A doc comment (XMLDoc, JSDoc, docstring) is one summary line, never a
paragraph, remarks or parameter blocks. No narration, section banners, Arrange, Act and Assert
markers, commented-out code, TODOs or history such as ticket numbers. Comments a tool reads, such as
version trailers, pragmas and generated markers, are exempt. A suppression carries its one-line
reason. A change brings comments on the lines it edits up to this bar or removes them, and leaves
the rest alone.

## Work and finish

- Work in a git worktree on a `feature/*` or `fix/*` branch. Merge the verified branch to `main` and push.
- Commit subjects use `area(scope): summary`. No em dashes, en dashes or prose semicolons in shipped text.
- Verify with `sh scripts/check-workflows.sh` and its test, `sh scripts/check-agent-instructions.sh`, a
  YAML parse of every workflow and action, `node --test 'scripts/tests/*.test.mjs'` and
  `python3 -m unittest discover -s scripts/tests -p 'test_ci_*.py'`, as CI does. `.github/ci-scope.txt`
  maps each changed file to the test segment of `check.yml` that covers it. A behaviour change to a reusable
  workflow is proven by one caller run with a small input, for example one iteration and no load, before
  callers move their pins.

## Discovered work

Search prior art with `scripts/ledger.sh search <term>`, then file a GitHub issue with one `confidence/*`
label. Cross-repository handoffs use a full issue URL.
