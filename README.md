# ci-workflows

Shared reusable GitHub Actions workflows and composite actions. One implementation lives here and each
repository calls it with a small caller, so a fix lands once. The stress workflow serves APKiwiOrg
repositories. The site workflows and the osv-scan report serve the owner's private site repositories, each
one made from or synced with APKiwiOrg/site-template.

Every reusable workflow here runs on a GitHub-hosted runner, or on the paid ephemeral runner a private
caller's [runner class](#runner-classes) names, never a self-hosted one, because
this repository is public. An action runs on its caller's runner. The
[actions](#actions) give any repository's CI the [stage names](#stage-names) below, one verdict and one
summary.

Because it is public, this repository holds generic steps only, with no site or client names, URLs, identifiers,
secrets or site code. Secrets live in each private site repository and are passed by name at run time.

## stress-test

Repeats one test selection many times, optionally under synthetic CPU load, and fails when any run fails or
when the selection runs no tests. It is the only place flake hunts and stress proofs run. A load or stress
run needs the owner's explicit permission before it starts.

A repository adds this caller as `.github/workflows/stress-test.yml`, pinned to a commit of this repository:

```yaml
name: stress-test
on:
  workflow_dispatch:
    inputs:
      project:
        description: Test project to build and run (path to its .csproj)
        required: true
        type: string
      filter:
        description: dotnet test --filter expression selecting the tests to repeat
        required: true
        type: string
      iterations:
        description: How many times to run the selection, 1 to 200
        default: '20'
        type: string
      load:
        description: Busy-loop processes kept running during every run, 0 to 16
        default: '0'
        type: string
      configuration:
        description: Build configuration
        default: Release
        type: choice
        options: [Release, Debug]
      support-cost:
        description: Record fixed-compilation support cost artifacts, Release and no load only
        default: false
        type: boolean
      build-target:
        description: Solution or project to build first, empty for the default
        default: ''
        type: string
      artifact-env:
        description: Environment variable naming each run's retained directory, empty for none
        default: ''
        type: string
      compare_ref:
        description: Second branch, tag or commit to test on the same machine, empty for none
        default: ''
        type: string
permissions:
  contents: read
jobs:
  stress:
    uses: APKiwiOrg/ci-workflows/.github/workflows/stress-test.yml@<full commit sha>
    with:
      project: ${{ inputs.project }}
      filter: ${{ inputs.filter }}
      iterations: ${{ inputs.iterations }}
      load: ${{ inputs.load }}
      configuration: ${{ inputs.configuration }}
      support-cost: ${{ inputs.support-cost }}
      build-target: ${{ inputs.build-target }}
      artifact-env: ${{ inputs.artifact-env }}
      compare-ref: ${{ inputs.compare_ref }}
```

A caller whose `nuget.config` restores from GitHub Packages also passes
`secrets: { packages-token: ${{ secrets.GITHUB_TOKEN }} }`.

Run it from a pushed branch:

```bash
gh workflow run stress-test.yml --ref <branch> \
  -f project=<Tests project>.csproj -f filter="FullyQualifiedName~<Name>" -f iterations=50 -f load=4
```

The summary reports passed, failed and selected-nothing counts. Failing runs upload their logs and results as
`stress-test-results` for seven days. On the hosted fallback it bills GitHub-hosted Linux minutes at 1x, so a
50-run proof of a ten second test costs about ten minutes.

It builds the caller's single root `.slnx` or `.sln` before the runs, so suites that guard production
assemblies pass, and falls back to the test project when the root holds no single solution. The optional
`build-target` input overrides both.

The workflow evicts stale vendored engine packages when the caller has `scripts/evict-stale-vendored.sh`, and
creates `local-feed` when the caller's `nuget.config` names it.

The optional `support-cost` boolean defaults to false. When true, configuration must be Release and load
must be zero. Each iteration sets `DOTNET_TieredCompilation=0` and writes to a separate
`KHAOZ_SUPPORT_COST_ARTIFACT` path under the runner's temporary `stress/support-cost/run-N.json` directory.
The caller supplies `scripts/record-support-cost-exit.py` to finalize each JSON file with the actual test
process exit. Missing artifacts or failed finalization fail the iteration. Successful logs and TRX files
are still removed, while failing runs keep both. The `support-cost` upload retains all cost files for seven
days on success or failure. Committed measurement artifacts are never output paths.

The caller owns calibration and normalized verdicts. KhaozEngine uses its committed M2 Max baseline as
read-only input and the legacy flat-box tick from the same hosted invocation. A reusable-workflow change
is proven by one caller run with one iteration, no load and Release before keeping the new caller pin.
Repeated timing still requires the owner's explicit approval.

The optional `artifact-env` string defaults to empty, which changes nothing above. When set, it names an
environment variable the workflow gives each run's test process, pointing at that run's own directory
`stress/artifacts/run-N` under the runner's temporary directory. Whatever the tests write there, for example
one JSON file per finished condition, survives a later failure, crash or timeout in the same run. Every
run's `run-N.log` and `run-N.trx` are kept, passing runs included. Each log starts with the directory it was
given and ends with the actual `dotnet test` exit, unless the step was killed first. The whole `stress`
tree uploads as `stress-artifacts` for seven days on success, failure or cancellation, with a warning
rather than an error when it holds no files. Empty directories do not upload. The `stress-test-results`
failure upload stands down in this mode because `stress-artifacts` already holds the same files. A
`support-cost` run still uploads its own `support-cost` artifact.

The name must be an ASCII shell identifier that is not already set in the runner environment. Shell and
process control names (`PATH`, `HOME`, `IFS`, `CDPATH`, `ENV`, `SHELLOPTS`, `BASHOPTS`, `TMPDIR`, `LANG`,
`TZ`, `CI`, the proxy variables and similar), the workflow's own variables, and the `BASH_`, `GITHUB_`,
`RUNNER_`, `ACTIONS_`, `LD_`, `DYLD_`, `LC_`, `DOTNET_`, `COMPLUS_`, `CORECLR_`, `NUGET_`, `MSBUILD`,
`VSTEST` and `PYTHON` prefixes are refused in any letter case. The value reaches the test process as one
quoted assignment, never through `eval` or a shell export.

In artifact mode the repeat step stops after 60 minutes instead of running to the 90-minute job limit, so
a selection that overruns still leaves job time to upload what it wrote. That is nominal headroom only. It
does not promise that checkout, restore, the build and the runs fit, and a job cancelled at its 90-minute
limit may upload nothing. A caller with its own deadline, such as a per-unit budget in a measurement
manifest, keeps that deadline cooperative and well inside the step limit. The hard limits are the step's 60
minutes and the job's 90.

A cost or measurement run builds only what it needs and keeps its evidence, for example:

```bash
gh workflow run stress-test.yml --ref <branch> \
  -f project=<Cost tests>.csproj -f build-target=<Cost tests>.csproj \
  -f filter='FullyQualifiedName=<Namespace>.<Class>.<Method>&DisplayName~<unit>' \
  -f iterations=1 -f load=0 -f configuration=Release -f artifact-env=<CALLER_REPORTS_VARIABLE>
```

The input only says where output goes. It implies no permission to run a workload, authorizes no manifest,
and changes no caller's approval rules. Choosing what runs, and getting the owner's permission for any
timing or load run, stays with the caller.

Quote the whole filter for the shell, without embedded quotes around a simple unit name. Embedded quotes
can be stripped while dotnet forwards the filter to the test adapter, leaving an invalid condition and no
selected tests. Check the retained TRX count before treating a run as evidence.

The optional `compare-ref` string defaults to empty and preserves the single-ref behavior. Set it to a
branch, tag or commit in the caller repository to compare it with the dispatched ref on one runner.
Compare mode requires manual workflow dispatch. Use trusted code from the caller repository for both refs.
Use a fully qualified ref such as `refs/heads/tag` or `refs/tags/v1.2.3` for reserved names like `tag`,
names beginning with `+`, or names shared by a branch and a tag.

The workflow checks out the comparison in a detached worktree outside the primary checkout and builds
both refs before any tests. Each ref resolves its own build target and runs the applicable package
and local feed setup. The comparison uses a separate NuGet package directory so packages with the same
version can differ between refs. Use checkout-relative paths for `project` and `build-target`.
The test project must exist on both refs. Both paths must resolve inside their respective checkout,
including through symlinks. `support-cost` cannot be combined with `compare-ref`.

Before building, compare mode frees disk space by removing unused preinstalled tools from the runner.
It stops before either build if free space after cleanup is below 16 GiB. If a full solution build still
runs out of space, set `build-target` to a narrower solution or project that builds what the test selection needs.

Each iteration runs the same selection once per ref. Odd iterations run primary first and even
iterations run comparison first. Any configured load runs throughout the loop. The comparison test
process gets its resolved commit in `GITHUB_SHA`. The primary test process keeps the runner's value.
The summary reports both refs, their commits and each side's passed, failed and selected-nothing counts.
Any run that fails or selects nothing fails the step.

The upload step attempts to retain the whole `stress` tree as one `stress-compare` artifact for seven days
on success, failure or cancellation. `progress.txt` records the requested refs before validation and
adds validation, checkout and build outcomes as they become known. It gives early failures an artifact
even before tests run. It also records free space in KiB before and after cleanup, after each build and
after the runs, using tab-separated labels and values that also appear in the step logs. The readings cover
the workspace filesystem and the runner's temporary filesystem when they differ. Once both commits resolve,
`refs.txt` records each side, requested ref and commit,
followed by the processor model and logical processor count. The tree keeps the logs and TRX files
each run writes, including passing runs, plus test-written files when `artifact-env` is set.
Cancellation or a job timeout can interrupt the upload or end the job before it starts.

```text
stress/
  progress.txt
  refs.txt
  primary/
    run-N.log
    run-N.trx
    artifacts/run-N/
  compare/
    run-N.log
    run-N.trx
    artifacts/run-N/
```

Compare mode runs twice as many tests and allows up to 180 minutes for the job and 150 minutes for
the repeat step. Get the owner's explicit permission before starting any load or stress run, including
this comparison. For an approved two-iteration proof with no load, set `PRIMARY_BRANCH`,
`BASELINE_SHA`, `TEST_PROJECT` and `TEST_NAME` in your shell and use the caller's `compare_ref` dispatch input.

```bash
gh workflow run stress-test.yml --ref "$PRIMARY_BRANCH" -f compare_ref="$BASELINE_SHA" -f project="$TEST_PROJECT" -f filter="FullyQualifiedName=$TEST_NAME" -f iterations=2 -f load=0 -f configuration=Release
```

## site-ci

A composite action that is the whole CI of a site, as the steps of one job. A job is billed for whole minutes wherever it
runs and starts with a checkout, an install and a build of its own, so a second job costs more than the checks it holds.

The calling site owns the triggers and the job. Keep its workflow file `.github/workflows/ci.yml` and name `CI` if it
calls the shared deploy workflow. The deploy guard uses both to identify successful main-push runs. The nightly run is a
workflow of its own, `.github/workflows/ci-nightly.yml`, with the same step.

```yaml
jobs:
  ci-passed:
    name: CI passed
    runs-on: ${{ vars.CI_RUNNER_HEAVY || 'ubuntu-26.04' }}
    timeout-minutes: 30
    permissions:
      actions: read
      contents: read
    steps:
      - uses: APKiwiOrg/ci-workflows/.github/actions/site-ci@<full commit sha>
        with:
          runner: ${{ vars.CI_RUNNER_HEAVY }}
```

`runner` is the value of the class in the job's `runs-on`, because an action cannot read variables. `title` is the heading of
the run summary, empty for the repository's name followed by CI. The action takes no other input: the site's config, its
`.nvmrc` and its files say the rest.

**The older reusable workflow.** `.github/workflows/site-ci.yml` ran the same checks as several jobs and is gone from main. A
caller pinned to a commit that has it keeps working. To move, it replaces the calling job and its own `CI passed` job with the
job above. The required status check keeps its name.

The steps come in this order. The run ends at the first group with a failure, and one failure does not stop the others of its
group.

1. The [runner check](#runner-classes), before any checkout.
2. The selection: [ci-scope](#ci-scope) on the caller's `.github/ci-scope.txt`, on a push or a schedule
   [ci-tested-tree](#ci-tested-tree) for the caller's two CI workflows, and the site's config.
3. The checks of seconds, on every run: the convention checks over the whole tree, the drift from the site template and the
   [scan of the history for secrets](#ci-secret-scan).
4. The packages, Chromium and the build, when a stage needs them.
5. The [site-checks](#site-checks) of the selected stages beside each other.
6. The verdict of [ci-finish](#ci-finish). It always runs and counts every step of the action by its id.

A full run selects every applicable stage. A partial run selects the stages of its segments, and an empty selection installs
nothing.

| Segment | Stages |
| --- | --- |
| `site` | The site checks, and the build with its browser tests |
| `sql` | SQL and blob integration tests, when the site has accounts |
| `infra` | The Bicep template, params and infrastructure policy |
| a full run | All three, and the dependency audit |

A push that has a commit to compare with and whose tree already passed in full selects no tests. So does a scheduled run
whose tree passed. It still audits the dependencies, because a new advisory can fail a tree that passed. A dispatched run
always tests everything. The action refuses a missing decision and any segment but the three above, so a selection that went
missing never reads as nothing to test.

The site template generates sites and has checks of its own for them. When the checkout has
`scripts/site-template/ci-checks.mjs`, which no synced site has, the selection asks its `selectChecks` for the names of the
checks to run and what they need, and the [template stage](#site-checks) runs them in the same job. A checkout with
`template/template-only.txt` and without a usable `selectChecks` fails, so the template never passes without its own checks.

The [site-checks](#site-checks) action holds the list of checks. It hands them to `runSteps` of the site's own
`scripts/side-by-side.mjs`, which runs beside each other what the machine has cores and memory for. A machine with fewer than
eight cores runs the large ones one after another, the SQL tests first, so that the memory of SQL Server is free again for the
rest. A larger one runs the checks beside each other first and then the browser
tests alone, on all of its cores. Each step counts the cores it really fills, because checks that starve each other run into
their time limits. A unit suite starts as many workers as it got cores, through the option `--maxWorkers`, so the `test` scripts
of a site and its api have to be `vitest run`. One failure never hides
another, and the run summary has the time of each check.

`lint` and `typecheck` often both generate route types into one folder, and then they cannot run beside each other. They
do when the site has a `typegen` script and both `prelint` and `pretypecheck` are exactly `npm run typegen` or the
command of `typegen` itself, which starts without a second npm. The step then runs `typegen` once and both scripts with
`--ignore-scripts`, which passes over every `pre` and `post` script. So a site whose `pre` scripts do more, that has a
`postlint` or a `posttypecheck`, or whose `lint` or `typecheck` calls npm, runs `lint` and then `typecheck` with all
their scripts.

The job builds the site once and checks the asset budget before the checks start, because a build replaces the generated route
types that lint and the type check read. A failed build leaves out the browser tests alone. They wait for the system packages
of Chromium beside the other checks, since those bring the fonts the tests measure with, and get their number of workers in `E2E_WORKERS`, which the
site's Playwright config reads. A catalog site's card tests draw in Chromium too. When
the checks fail, the job keeps `test-results/` for seven days as `browser-tests-<attempt>`. The pages of the browser suite
must hold no real data.

Cloudflare builds and tests receive a fixture analytics token of zeros. Builds for other modes have none. The checkout drops
its credentials, and the action reads no secret.

The site CI and the deploy validate the config with the [site-config](#site-config) action, from a checkout of the site without
credentials and before any install. The action runs `node scripts/site-config.mjs --github-output` once. The CLI validates the
config and appends these `key=value` lines to `$GITHUB_OUTPUT`:

| Key | Required value | Use |
| --- | --- | --- |
| `app-location` | `build/client` or `out` | Asset budget, artifact upload and deployment folder |
| `has-form` | `true` or `false` | Exposed capability, independent of the api directory |
| `has-theme` | `true` or `false` | Run the theme check only when true |
| `has-accounts` | `true` or `false` | Run the SQL stage only when true |
| `has-catalog` | `true` or `false` when supplied | Install Chromium for the site checks and deploy, and capture a snapshot for deploy |
| `analytics` | `cloudflare` or `none` | Pass a build token only for cloudflare |
| `infra-params` | Compact JSON array such as `["infra/params/site.bicepparam"]` | Compile every params file |

The action rejects a missing or failed CLI, missing required keys, duplicate keys and invalid values.
The params array must be nonempty and contain repo-relative `.bicepparam` paths without empty, `.` or
`..` segments. Absolute paths, backslashes and control characters are refused. Every listed params file
must exist.

A missing `has-catalog` defaults to `false`. The earlier CLI rejects the catalog profile, so a green
pre-catalog SHA still builds under the updated deploy pin. Catalog builds require a CLI that emits the
capability and the snapshot script. A site can keep its existing CI pin.

The SQL stage runs against the servers of the [site-sql](#site-sql) action, which starts a digest-pinned SQL Server
2022 container and a digest-pinned Azurite storage emulator side by side, in the background while the packages install. SQL
Server gets a random, masked SA password and up to 30 logins, two seconds apart. Azurite runs only the blob service on
`127.0.0.1:10000`, with the API version check off because the storage SDK can send a newer version than the emulator knows. It
is probed up to 30 times, two seconds apart, and any HTTP status counts as ready. The stage fails when either does not answer,
and names each. The connection string is in a file that only the runner's user can read. The connection is
not encrypted, since the server listens on the loopback of a machine that is thrown away.

SQL Server keeps its data in memory, with a fixed size, and has a memory limit of its own, because it otherwise takes most
of what it finds. The two together leave room for the tests on a machine with 8 GB. When the server did not start or a test
failed, the job prints the state of the server and the end of its log, and says so when the data ran out of room.

The stage then runs `npm run test:sql --prefix api` with that connection string in `ACCOUNTS_SQL_TEST_SERVER` and `MEDIA_BLOB_TEST_CONNECTION` set to the
SDK's emulator shorthand `UseDevelopmentStorage=true` in the test environment, so no emulator key appears in
the workflow. The blob integration tests use that variable. Accounts sites must supply this api script.

Site config supplies `app-location` and `infra-params`. API presence comes from the checkout, here and in the deploy workflow.

The calling repository supplies `scripts/check-npm-policy.mjs` and `scripts/check-assets.mjs`, which
receives the absolute `app-location` folder after the build. The asset folder, `infra/main.bicep` and the params
file paths are resolved inside the checkout before CLI use. Paths and symlink targets outside the
checkout are refused. Names with spaces or leading hyphens remain single path arguments.
It also supplies the npm scripts `lint`, `typecheck`,
`test`, `build` and `test:e2e`, plus `check:theme` when `has-theme` is true, and the convention checks `scripts/check-dashes.sh`,
`scripts/check-prose.sh`, `scripts/check-scratch.sh` and `scripts/check-agent-instructions.sh`, each run with
`--tree`. The instruction check verifies the root files' combined size, the Claude import, the Routing table, its
targets and the links to topic docs. It runs after Node is set up from the site's `.nvmrc`, which must select
Node.js 22 or newer. A synced site carries `site-template.lock.json`, and the action then runs its
`scripts/check-site-template.mjs`, which fails when a template-managed file differs from the lock. A
repository with no lock prints one skip line instead. The site stage runs every `scripts/tests/*.test.sh` and fails
when there is none. It also requires `scripts/side-by-side.mjs`, with its exports `machineCores` and `runSteps`. When an `api/` directory exists, it is an npm package with `typecheck` and `test` scripts.
Every site supplies e2e and infrastructure checks. The infra stage compiles every configured params file
with `--outfile` to a separate indexed deployment parameters JSON file in a temporary folder of mode 0700. The output must parse as JSON with a `parameters` object before the checker runs, since
`--stdout` produces a wrapper containing both parameters and template output. It then runs
`scripts/check-infra.mjs <compiled-template.json> <compiled-params.json>` once per params file, in config
order, including the bandwidth alert policy. The checker uses the compiled parameters to skip resources
that file disables. A missing params file, a compilation failure, an invalid output or a policy failure fails the stage,
names the params file and stops the files after it. When the site segment runs and the checkout has
`importer/package.json`, the site checks run `npm ci --prefix importer --ignore-scripts` and then
`npm test --prefix importer`, and the same for `catalog-mcp`, whose tests load the packages of the importer. A catalog site's
adapter is site code the weekly import runs, so its tests gate CI. The audit
stage runs two audits in the root and, when present, in `api/`, `importer/` and `catalog-mcp/`: `npm audit --omit=dev
--audit-level=high` for production dependencies and `npm audit --audit-level=critical` for every dependency. npm
audit reads each lockfile. A high
advisory in dev tooling alone reaches no deployed code, so it is left to the weekly osv-scanner report rather than
failing every site, while a critical one, malware included, fails wherever it sits.

## site-deploy

Deploys a site to Azure Static Web Apps, uploading only a SHA that a successful main-push CI run verified. An
automatic run deploys the newest such commit on main, so CI finishing out of order cannot leave production
behind. A manual run from main deploys the exact full SHA it is given, which is the rollback path. Nothing
runs unless `enabled` is true.

`guard` selects the SHA with a read-only token, checks that commit out without persisted credentials and validates its
config with the [site-config](#site-config) action and the Node version of its `.nvmrc`.
Build and deploy require it, so a rollback reads the selected commit's source and config while
validation stays at the workflow's pinned commit. `build` runs `npm ci`, installs Chromium for catalog sites and runs the build command with no secret
and uploads the app folder. `deploy` is the only job in the `production` environment and the only one that
reads the deploy token. It installs nothing, uploads the built folder with the api folder for Oryx to build,
then smoke tests the URL the deploy returns.

A site adds this caller as `.github/workflows/deploy.yml`, pinned to a commit of this repository:

```yaml
name: Deploy
on:
  workflow_run: { workflows: [CI], branches: [main], types: [completed] }
  workflow_dispatch:
    inputs:
      sha: { type: string, required: false }
      refresh: { type: boolean, default: false }
permissions: { actions: read, contents: read }
concurrency: { group: deploy-main, cancel-in-progress: false }
jobs:
  deploy:
    uses: APKiwiOrg/ci-workflows/.github/workflows/site-deploy.yml@<full commit sha>
    with:
      enabled: ${{ vars.AZURE_ENABLED == 'true' }}
      dispatch-sha: ${{ inputs.sha }}
      refresh: ${{ inputs.refresh == true }}
      site-origin: ${{ vars.SITE_ORIGIN }}
      analytics-token: ${{ vars.CLOUDFLARE_ANALYTICS_TOKEN }}
    secrets:
      AZURE_STATIC_WEB_APPS_API_TOKEN: ${{ secrets.AZURE_STATIC_WEB_APPS_API_TOKEN }}
```

The caller owns the triggers and the `deploy-main` concurrency group. A called workflow that repeats its
caller's concurrency group deadlocks, so `site-deploy` sets none. The caller grants `actions: read` because a
called job can only narrow the caller's token, and the org default token has no actions read. YAML flow
mappings cannot hold a `${{ }}` expression, so `with` and `secrets` stay in block style.

Every caller must pass `AZURE_STATIC_WEB_APPS_API_TOKEN` by that name, as above. `secrets: inherit` does
not cross organisations, and the token in the caller's `production` environment takes precedence only over a
secret the caller passes by that name, because the deploy job declares the environment. The deploy job's
first step refuses a token that resolves empty. A caller outside APKiwiOrg also needs its organisation's
Actions policy to allow `APKiwiOrg/ci-workflows` reusable workflows, or the call never starts.

Redeploy or roll back to a green main SHA from main:

```bash
gh workflow run deploy.yml --ref main -f sha=<full green main sha>
```

The calling repository supplies `.github/workflows/ci.yml` named `CI`, whose successful main-push runs are
the verification, `scripts/check-npm-policy.mjs`, which runs before `npm ci`, and `scripts/smoke-site.mjs`,
which receives the deployed URL.

Optional inputs and their defaults are `dispatch-sha` (empty), `refresh` (`false`),
`node-version-file` (`.nvmrc`), `build-command` (`npm run build`), `analytics-token` (empty) and
`site-origin` (empty). The required `enabled` input gates all work.

A catalog site's `deploy.yml` declares the boolean `refresh` dispatch input and forwards it to
the reusable workflow, as above. For a refresh dispatch, the guard verifies the requested SHA's
CI run and then reads `deployedSha` from `site-origin` inside `deploy-main`. A changed SHA skips
the build and deploy successfully. An invalid origin, failed fetch or invalid SHA fails the run.
Manual dispatches with the default `refresh: false` still deploy the requested green SHA.

When `has-catalog` is true, the build first runs the site's `scripts/catalog-snapshot.mjs` in deploy mode
with `site-origin` and the selected SHA. The script writes `.catalog/snapshot.json` for the static build.
The step adds the script's source line to the run summary and fails the build if the script fails. The build
then installs Chromium with Playwright, because a catalog build draws share cards with it. Catalog
deploys and refreshes require `SITE_ORIGIN` to hold the site's bare credential-free https origin
as shown in the browser. Host and scheme letter case can vary, and a trailing slash is optional.
Include the port only when the browser shows it. Any path beyond `/`, a query or a fragment fails
validation.

The build command runs as one bash command line after `npm ci`. Only `analytics: cloudflare` passes the
analytics token in `VITE_CLOUDFLARE_ANALYTICS_TOKEN`. With `none`, the build receives no analytics token.
It runs under `bash -euo pipefail`, so any failing command in it fails the build and nothing uploads.
The validated `app-location` selects the artifact and deploy folder. The artifact keeps hidden files, because
`actions/upload-artifact` drops them by default and a site publishes `/.well-known/security.txt`. The build job first
refuses any other hidden file or folder in the output, so a stray `.env` or `.DS_Store` never goes public. Oryx builds
`api/` only when that directory exists. The CLI contract is documented in the site-ci section above.

## site-live-throttle-check

Tests that a site's live enquiry throttle cannot be bypassed with a forged `X-Forwarded-For` header. Run it
after any change to how the site's api reads the client address, and before email delivery is ever switched
on. It has no secrets and no token permissions.

It first probes the delivery mode with a honeypot-only post, `{"notes_extra":"x"}`, which the handler answers
before the schema, timing and throttle checks without calling delivery. The run stops unless the probe answers
503 `enquiries-not-open`, so the valid posts only reach off mode and no email is sent. It then sends
`sender-limit` plus one valid synthetic enquiries, one plain and the rest each with a different forged
`X-Forwarded-For` from the `203.0.113.0/24` documentation range. Posts 1 to `sender-limit` must answer 503 and
the last post must answer 429 `rate-limited`. It prints status codes, never an address.

A site adds this caller as `.github/workflows/live-throttle-check.yml`, pinned to a commit of this repository.
`sender-limit` is the site's own per-sender limit, from 1 to 253, and the template's is 3:

```yaml
name: Live throttle check
on:
  workflow_dispatch:
    inputs:
      site-url:
        description: Site to check
        required: true
        type: string
permissions: {}
concurrency:
  group: live-throttle-check
  cancel-in-progress: false
jobs:
  check:
    uses: APKiwiOrg/ci-workflows/.github/workflows/site-live-throttle-check.yml@<full commit sha>
    with:
      site-url: ${{ inputs.site-url }}
      sender-limit: 3
```

The caller owns the concurrency group, so two runs never share the runner's throttle slots. A `default` on
`site-url` saves typing the hostname.

The optional boolean input `ask-name` defaults to `true`. For a site whose form asks for no name, add
`ask-name: false` under the caller's `with`. Every valid post then omits `name`, keeping `email`, the site's
fields and `elapsedMs` in that order. The honeypot-only probe is unchanged.

The optional string input `enquiry-fields` defaults to `{"needs":"Throttle check"}`. It supplies the site's
form fields on every valid post, replacing the default `needs` field when provided. For a form with `plan`
and optional `goals`, add this under the caller's `with` and choose values its schema accepts:

```yaml
      enquiry-fields: '{"plan":"Throttle check","goals":"Throttle check"}'
```

The input must be a JSON object with string values. It cannot contain `name`, `email`, `elapsedMs` or the
honeypot field `notes_extra`, even with `ask-name: false`. Invalid input stops before any request, including
the mode probe, without printing the supplied values. An empty object adds no site fields. The probe stays
honeypot-only because the handler answers it before schema validation, without calling delivery or spending
a throttle slot.

```bash
gh workflow run live-throttle-check.yml --ref main -f site-url=https://<site hostname>
```

Each run spends the runner's slots for the site's throttle window, so a rerun sooner from the same address
fails at post 1 with 429. A throttle held in one instance's memory also fails the run when that instance
recycles mid-run. Rerun after the window.

The check is meaningful only when `sender-limit` plus 1 is at most C, the smallest site-wide cap less any
enquiries the site already took in that cap's window. When `sender-limit` equals C, the site-wide cap answers
the last post's 429 and the run passes falsely, without testing the per-sender key. When `sender-limit` is
greater than C, the site-wide cap answers post C plus 1 with 429 and the run fails early with
`did not answer 503`. When C is 0 that is post 1, which reports a full bucket instead. The template's limit
of 3 with its cap of 4 a minute just fits. One run spends `sender-limit` slots of each site-wide cap for that
cap's window. The last post spends none, because the template throttle records a post only when every limit
allows it.

The calling repository supplies the template enquiry api at `/api/enquiry`. The default valid body
`{"name":"Throttle Check","email":"throttle-check@example.com","needs":"Throttle check","elapsedMs":5000}` fits
its schema, and `elapsedMs` clears the 3000 ms timing check. The handler checks the honeypot, then the schema,
then timing, then the throttle, and only then answers 503 `enquiries-not-open` in off mode, so the throttle's
429 still shows.

Sites with different form fields use `enquiry-fields` to match their schema and `ask-name: false` when no
name is accepted. The honeypot probe stays fixed.

## osv-scan

Reports known vulnerabilities in a repository's dependencies with osv-scanner, weekly and on demand. It is
report only and never a required check. Dependabot alerts stay the record. It has no secrets, and its token reads
contents only.

The job installs the pinned osv-scanner release binary after checking it against the pinned SHA-256, then
runs `osv-scanner scan source -r --allow-no-lockfiles` over the checkout twice, once for each format. The
markdown report goes into the job summary and the JSON report into the `osv-scanner` artifact, kept 14 days.
There is no code scanning upload, since the private site repositories lack it.

Exit 0 is a clean scan and exit 1 is findings. Both pass, and findings also raise a warning. Every other
exit is a scan error, which fails the job and names the exit in the summary. A failed scan still writes a
report that reads as clean, so that report is never published and nothing is uploaded. A repository with no
lockfile passes with no findings.

The report sits beside the audit of `site-ci` and does not replace it. That audit fails CI on a high or
critical npm advisory, so the deploy never ships one. The weekly report also catches advisories published
after a commit landed, lower severities and lockfiles npm audit does not read, without blocking anything.

A site adds this caller as `.github/workflows/osv-scan.yml`, pinned to a commit of this repository. The
schedule lands the report early on Monday in New Zealand:

```yaml
name: OSV scan
on:
  schedule:
    - cron: '23 19 * * 0'
  workflow_dispatch:
permissions:
  contents: read
jobs:
  scan:
    uses: APKiwiOrg/ci-workflows/.github/workflows/osv-scan.yml@<full commit sha>
    with:
      deployed: ${{ vars.AZURE_ENABLED == 'true' }}
      site-origin: ${{ vars.SITE_ORIGIN }}
```

With `deployed`, which defaults to false, the job then runs the site's `scripts/check-security-txt.mjs`, even after a failed
scan. It fails while the live `/.well-known/security.txt` is missing, wrong or near its expiry, so GitHub emails the
repository owner in time to deploy again. `site-origin` names the address to ask. Leave it empty for the site's own domain,
and pass the direct Azure origin for a site behind Cloudflare, whose Bot Fight Mode refuses hosted runners. It is a step of
this job because a job of its own would be billed a whole minute more.

Run it by hand from a site, or from this repository to prove a change against its own checkout:

```bash
gh workflow run osv-scan.yml --ref main
```

osv-scanner reads `package-lock.json` and `uv.lock`, among others, and honours an `osv-scanner.toml` beside
a lockfile. Every `[[IgnoredVulns]]` entry there carries an `ignoreUntil` date and a `reason` that links the
dismissed Dependabot alert, so an ignore expires and the alert stays the record.

To move to a new osv-scanner release, update `OSV_SCANNER_VERSION` and `OSV_SCANNER_SHA256` together, taking
the `osv-scanner_linux_amd64` line from the release's `osv-scanner_SHA256SUMS`.

## site-maintenance

Runs the daily maintenance of a site with member accounts: retention purges, file retries, photo rechecks and the
moderation digest. The work lives in the site's api behind a keyed `POST /api/maintenance` route, so this workflow
only calls it. Its token reads contents only.

The job checks out the calling repository and runs its `scripts/run-maintenance.mjs` with Node from `.nvmrc`, as
`site-deploy` runs the site's smoke script, so the call protocol ships with the api it calls. Nothing is installed.
The script repeats the call until the site reports every task done, up to 12 calls, and retries a 404 or 5xx after
10 seconds while the api starts or migrates. It fails the run when the finished call reports a deletion queued or a
photo pending for more than a day, when no call finishes, or when the route refuses the key or is unset, so GitHub
emails the repository owner. It prints the counts each call reports, never the key or any other part of a response.

While the `site-origin` input is empty the job starts no runner, and while the `maintenance-key` secret is empty it skips
with a notice and passes. A template repository and a site before its owner gate therefore stay green. A secret cannot
appear in a job condition, so the first step makes that decision and the later steps read its output. The job ends after 14
minutes, inside the 15 that `ubuntu-slim` allows, so the script has to stop calling before that.

A site adds this caller as `.github/workflows/maintenance.yml`, pinned to a commit of this repository. The
schedule lands early in the morning in New Zealand:

```yaml
name: Maintenance
on:
  schedule:
    - cron: '17 14 * * *'
  workflow_dispatch:
permissions:
  contents: read
concurrency:
  group: maintenance
  cancel-in-progress: false
jobs:
  maintain:
    uses: APKiwiOrg/ci-workflows/.github/workflows/site-maintenance.yml@<full commit sha>
    with:
      site-origin: ${{ vars.SITE_ORIGIN }}
    secrets:
      maintenance-key: ${{ secrets.MAINTENANCE_KEY }}
```

The caller owns the `maintenance` concurrency group, so a manual run never overlaps the scheduled one and the site's
once-a-day digest cannot go twice. `SITE_ORIGIN` is a repository variable holding the site's https origin, and
`MAINTENANCE_KEY` is a repository secret holding the same value as the site's `maintenance-key` Key Vault secret.
Every caller passes the key by that name, since `secrets: inherit` does not cross organisations.

Run it by hand from a site:

```bash
gh workflow run maintenance.yml --ref main
```

## site-catalog-refresh

Refreshes the static catalog using the source commit already deployed, every night and soon after an edit. The job
is skipped, and starts no runner, while `enabled` is false or `site-origin` is empty.

Set `site-origin` to the site's bare credential-free https origin as shown in the browser.
Host and scheme letter case can vary, and a trailing slash is optional. Include the port only
when the browser shows it. Any path beyond `/`, a query or a fragment fails validation before a
request. The job reads
`/_catalog/snapshot.json` and validates the published `deployedSha`. That read and the deploy guard's own require
HTTP 200 from the configured origin, refuse redirects and time out after 30 seconds. A failed fetch or
a SHA other than exactly 40 lowercase hexadecimal characters fails the run.

With `when-changed: true` the job also reads `/api/catalog/snapshot` and refreshes only when its `brands` differ from
the published ones. `generatedAt` always differs, so it is not compared. The input is off by default and suits a
schedule too frequent to redeploy every time. Such a run passes with a notice and dispatches nothing when:

- the brands are equal
- either snapshot cannot be read or is not valid, so an outage sends no email on every run
- the last deploy reused the published snapshot because it could not use the live one. A release that cannot read
  the live catalog would otherwise redeploy on every run and change nothing
- the newest finished deploy did not pass, so a failing deploy is not repeated through the day
- `site-origin` is not valid, GitHub cannot list the deploy runs or GitHub refuses to start the deploy

Keep an unconditional run each night beside it. That run refreshes what the brands do not show, retries a deploy that
did not pass or reused the published snapshot, and fails on any other fault it meets. A when-changed run gives its two
reads 15 and 25 seconds, so the job stays inside one billed minute. The snapshot route allows 12 reads an hour from one
address.

Immediately before dispatch, the job reads the caller's newest 100 `deploy.yml` runs in one request.
If any run's status differs from `completed`, the job skips with a notice. Otherwise it dispatches
`deploy.yml` on `main` with the published SHA and `refresh=true` using the caller's `actions: write` token.

Every `deploy.yml` run shares `deploy-main`, so the newest run normally waits behind an active deploy.
The 100-run page leaves room for cancellations and startup failures during an older deploy's job
timeouts. One API round trip remains between the lookup and dispatch. If two deploys arrive in that
gap, the refresh can replace a pending run in `deploy-main`. The guard requires green main-push CI
and rechecks the live SHA inside `deploy-main`, so the refresh keeps the deployed code in place.
A displaced CI deploy can wait until the next push.

A catalog site adds this caller as `.github/workflows/catalog-refresh.yml`, pinned to a commit of this
repository. The first schedule lands early in the morning in New Zealand and runs unconditionally, as a manual run
does. The second runs every half hour of the New Zealand day and refreshes only a changed catalog. Its minutes avoid the
start of the hour, when GitHub delays schedules most:

```yaml
name: Catalog refresh
on:
  schedule:
    - cron: '23 14 * * *'
    - cron: '7,37 7-22 * * *'
      timezone: Pacific/Auckland
  workflow_dispatch:
permissions: { actions: write, contents: read }
concurrency:
  group: catalog-refresh
  cancel-in-progress: false
jobs:
  refresh:
    uses: APKiwiOrg/ci-workflows/.github/workflows/site-catalog-refresh.yml@<full commit sha>
    with:
      enabled: ${{ vars.AZURE_ENABLED == 'true' }}
      site-origin: ${{ vars.SITE_ORIGIN }}
      when-changed: ${{ github.event_name == 'schedule' && github.event.schedule != '23 14 * * *' }}
```

Run it by hand from a site:

```bash
gh workflow run catalog-refresh.yml --ref main
```

## site-catalog-import

Runs the weekly catalog import of a site with the catalog profile. The import logic lives in the site's `importer/`
package and its keyed import routes, so this workflow only installs and runs it. Its token reads contents only.

The job checks out the calling repository with credentials not persisted and sets up Node from `.nvmrc` with no
dependency cache. It runs the site's `scripts/check-npm-policy.mjs`, which covers the importer package, then
`npm ci --prefix importer --ignore-scripts`, so no install script runs whatever the site's `.npmrc` says. Neither
step sees the key. The last step runs `node importer/run.mjs` with `SITE_ORIGIN` and `CATALOG_IMPORT_KEY` in its
environment. The importer refuses an origin that is not a bare canonical https origin before any request, sends the
key only to the site's import routes, refuses redirects and calls `finish` until the stored run is final. It exits 0
when the stored run is `applied` or `held`, with a notice for a held run, and 1 for any other outcome, so GitHub emails
the repository owner. The job times out after two hours.

While the `site-origin` input or the `import-key` secret is empty, the job skips with a notice and passes. A template
repository and a site before its owner gate therefore stay green. The settings step writes `run` and `missing`, the
empty settings by name, and every later step reads `run`.

A catalog site adds this caller as `.github/workflows/catalog-import.yml`, pinned to a commit of this repository. The
schedule lands early on Tuesday morning in New Zealand:

```yaml
name: Catalog import
on:
  schedule:
    - cron: '5 13 * * 1'
  workflow_dispatch:
permissions:
  contents: read
concurrency:
  group: catalog-import
  cancel-in-progress: false
jobs:
  import:
    uses: APKiwiOrg/ci-workflows/.github/workflows/site-catalog-import.yml@<full commit sha>
    with:
      site-origin: ${{ vars.SITE_ORIGIN }}
    secrets:
      import-key: ${{ secrets.CATALOG_IMPORT_KEY }}
```

The caller owns the `catalog-import` concurrency group and keeps a running import, so a manual run waits for the
scheduled one instead of cancelling it. The site's import routes refuse a second active run anyway. `SITE_ORIGIN` is
the repository variable the other site workflows read, and `CATALOG_IMPORT_KEY` is a repository secret holding the
same value as the site's `catalog-import-key` Key Vault secret.

Run it by hand from a site:

```bash
gh workflow run catalog-import.yml --ref main
```

## Runner classes

`site-deploy` and `stress-test` read their runners from the caller's `CI_RUNNER_*` variables, so a
caller moves a job to another runner by setting a variable, with no input and no workflow change. A called
workflow sees its caller's variables. The job that calls the [`site-ci`](#site-ci) action reads its variable itself and passes
the value on for the check. An unset variable means `ubuntu-26.04`, and a public repository cannot
see private organisation variables, so it stays on the hosted image.

| Workflow | Job | Variable |
| --- | --- | --- |
| `site-ci` | The caller's `CI passed` | `CI_RUNNER_HEAVY` |
| `site-deploy` | Build site | `CI_RUNNER_BUILD` |
| `site-deploy` | Deploy and smoke test | `CI_RUNNER_DEPLOY` |
| `stress-test` | Stress | `CI_RUNNER_STRESS` |

Every other job stays on a hosted image. The short ones, the deploy guard, the catalog refresh, the maintenance run,
the OSV scan and the live throttle check, run on `ubuntu-slim`. It has one core and costs a third of `ubuntu-26.04` for each
minute. It has no version in its name, starts no containers and ends a job after 15 minutes. Each class job's `runs-on` is
exactly `${{ vars.CI_RUNNER_<CLASS> || '<image>' }}`, with a hosted image to fall back to. `scripts/check-workflows.sh` allows only that line
or a hosted image it knows, and only in a workflow that runs the runner check.

A runner check comes before any other work on a class runner. In `site-deploy` it is a step of the hosted guard, before any checkout, and in
`stress-test` it is the hosted `Check runners` job, so there no class runner starts before it. In `site-ci` it is the first step
on the class itself. A runner it refuses ran this one step and never held the caller's code. The check accepts an empty value, `ubuntu-slim`, an
`ubuntu-N.N` or `ubuntu-N.N-arm` image, or a packed provider label of the form `name/key=value/...`, such as
`machine/cpu=2/tenancy=spot`. No self-hosted fleet label has that form, so none passes. A provider label is a
paid runner, so the check also refuses one unless the calling repository is private or internal. It reads
visibility from the repository API, since a scheduled run's event carries no repository.

## Stage names

A CI workflow names each job, or each step of a job, with one of these stage names, exactly as written. The
summary that `ci-finish` writes has one row per stage. A job whose name is a stage, such as `Scope` or
`ci / Scope`, has its row, and each of its steps named `Test: SEGMENT` gets a row right after it, unless the
step repeats the job's own stage name. A job whose name is not a stage shows its stage-named steps as rows, and
a job with neither shows as one `Other: NAME` row. The finishing job shows its own stage-named steps when it
passes [`steps`](#checks-in-the-finishing-job). Job ids are lowercase with hyphens, for example `test-unit`
for the job named `Test: unit`.

| Stage | Purpose |
| --- | --- |
| `Scope` | Decides which test segments the change needs, with `ci-scope`. |
| `Build` | Compiles the code without running tests. |
| `Build and test` | Builds and runs every test in one job, when the two cannot be split. |
| `Test` | Runs every test in one job. |
| `Test: SEGMENT` | Runs one test segment named in the rules file, for example `Test: unit` or `Test: api`. |
| `Package` | Produces the release artifact. |
| `Package: TARGET` | Produces the package for one target, for example `Package: linux-x64`. |
| `Deploy: ENVIRONMENT` | Deploys to one environment, for example `Deploy: staging`. |
| `CI passed` | The last job. Gives the run its one verdict and summary with `ci-finish`. |

`CI passed` is the one status check to require in branch protection. It passes only when every job in its
`needs` and every check step it passes as `steps` passed or was skipped as allowed, and every other job of the
run has finished without failing, so the required check never changes when jobs are added, renamed or split. A
`Test: SEGMENT` job or step may skip only on a partial run, when its segment was not selected, and one that does
not test may skip when it is listed as always allowed to.

## Actions

Eight composite actions under `.github/actions/`. A caller pins each one to a commit of this repository, the
same way it pins a reusable workflow:

```yaml
uses: APKiwiOrg/ci-workflows/.github/actions/ci-scope@<full commit sha>
```

The five `ci-` actions suit any repository, and the three `site-` actions are parts of the site workflows. Each `ci-` action
but [ci-chromium](#ci-chromium), which runs a shell script, runs a standard library Python script with
`python3` 3.8 or later under `bash`. They need `python3` on the runner's `PATH` under `bash`, which GitHub-hosted
Linux and macOS runners have, and a Windows job sets Python up first. A job in a container needs both in its image. Inputs reach the scripts through
`env` only.

### ci-scope

Decides which test segments a run needs from the files its change touched and a rules file.

A push to a branch compares with the last passing run, not with the commit before the push. It reads one
page of the newest completed runs of the same workflow on the branch from the Actions API, counting only runs
on `push`, `schedule` or `workflow_dispatch` in this repository, and walks them from newest to oldest. The
first that passed and whose commit is an ancestor of `HEAD` is the base. So a push never selects less than
every change since the last run that passed: the segments a failed or cancelled push run touched stay
selected until a run passes.

A branch with no such run, such as a feature branch on its first push, is compared the same way with the
repository's default branch, as the push event names it, from one more page of runs: the newest passing run
there whose commit is an ancestor of `HEAD` is the base. Each passing run was itself compared with the one that
passed before it, back to a full pass, so an ancestor that passed on the default branch is as sound a base as
one on the branch. A run on the default branch that passed by reusing a full pass of its tree counts as
passing, the same as on the branch. A push to the default branch itself never looks further. When neither
branch has a passing ancestor, the push is a full run. So is a push whose branch already has a full page of
runs and none it can compare with, since an older failed run on the next page would otherwise go unseen.

A `schedule` or `workflow_dispatch` run is full by its event, so when it fails no change in the diff explains
it. When such a run failed or timed out after the base run started, on the branch the base came from, or on a
branch that has no passing run it can compare with, the push is a full run until a run passes. The reason names
the run and branch the push compared with, for example
`3 files changed since passing run 1234567890 on main (1a2b3c4). Segments: unit`, and a full run found by
comparing adds the same, as in
`Full run: global.json changes shared files. 3 files changed since passing run 1234567890 on main (1a2b3c4)`.

A pull request compares three-dot with its base, so only the pull request's own changes count. A merge group
compares two-dot with its base, because the queue builds the group's head on that base, so only the queued
changes count.

A merge queue puts on the branch the very commit its merge group run tested, built on the queue's base, which
is that commit's first parent. When `base-events` names `merge_group` and the push's last passing run is on that
first parent, a passing merge group run of the workflow on the push's own commit is its base, so the push that
lands a tested group has nothing left to test. When the queue's base never passed, for example after a failed
push, the push compares with its last passing run as usual, so the changes the failed run left untested stay
selected. A failed lookup only loses that base, and a failed `schedule` or `workflow_dispatch` run still makes
the push full.

| Input | Default | Meaning |
| --- | --- | --- |
| `rules` | `.github/ci-scope.txt` | Path to the rules file, relative to the workspace. |
| `token` | `${{ github.token }}` | Token that can read the workflow's runs. |
| `base-events` | empty | Events whose passing run may be the base of a push, a space separated subset of `push`, `schedule`, `workflow_dispatch` and `merge_group`. Empty means `push`, `schedule` and `workflow_dispatch`. Add `merge_group` when the branch lands through a merge queue, since the lookup costs one API call per push. |

Leave `workflow_dispatch` out of `base-events` when a manual run takes inputs that narrow what it tests. A
passing narrowed run did not test what a push tests, so as a base it would hide every change before it. A
failed run of an event left out still makes the next push a full run. A name outside the four makes every
push a full run, with the name in the reason.

| Output | Meaning |
| --- | --- |
| `full` | `true` when every test job runs, whatever `segments` holds. `false` when only the listed segments run. |
| `segments` | JSON list of segment names, sorted. On a full run, every segment the rules name, which may be none. |
| `reason` | One line saying why the run is full or which segments it needs. |
| `changed` | How many files the change touched, empty when the run went full before comparing. |

On a full run every test job runs, so callers gate each test job on
`needs.scope.outputs.full == 'true' || contains(fromJSON(needs.scope.outputs.segments), 'NAME')`. `segments`
is empty on a full run when the rules file is missing or names no segment, and a gate on `segments` alone
would then skip every test.

The calling job needs `actions: read` and `contents: read`, and checks the repository out with
`fetch-depth: 0` first. The last passing run's commit and a pull request's merge base are only in a full
clone, so without full history every run is a full run.

The rules file holds one `NAME: GLOB GLOB ...` line per segment. `full` and `ignore` are reserved names, and
the same names in other letter cases are malformed. Blank lines and lines starting with `#` are skipped, and a
name given twice adds globs. Globs match the whole repository-relative path: `*` matches within one path
segment, `?` matches one character, `**` as a whole segment matches any number of segments, and a glob with no
`/` matches the file name at any depth. A glob that starts or ends with `/` or holds `//` can never match, so it
is malformed.

```text
full: global.json
unit: src/** tests/unit/**
api: src/Api/** tests/api/**
ignore: docs/** **/*.md
```

A changed file selects every segment whose globs match it. The run is full, with the reason in `reason`, on
a schedule, a manual dispatch or a tag, when the rules file is missing or has a malformed line, when there is
no base commit to compare (no passing run on the branch or the default branch, an API error, or a base the
clone cannot fetch), when a schedule or dispatch run failed after the base run started, when the rules file or the workflow file
itself changed, when a changed file matches `full`, and when a changed file matches no line at all. That last
rule means a new folder is never silently untested. The rules file and workflow file rules mean new rules,
pins or gates never decide how much of their own change is tested, whatever segment a glob puts them in. A file that matches only `ignore`
needs no test. Only `push`, `pull_request` and `merge_group` events compare, and every other event is a full run.

```yaml
- uses: actions/checkout@<full commit sha>
  with:
    fetch-depth: 0
    persist-credentials: false
- id: scope
  uses: APKiwiOrg/ci-workflows/.github/actions/ci-scope@<full commit sha>
```

### ci-tested-tree

Says whether the checked-out git tree already passed a full run of the CI workflow, so a release or deploy
workflow can skip tests that already passed on the same code. The tree is `git rev-parse HEAD^{tree}`, so a
commit counts as tested when its content matches a commit that passed, whatever its history.

| Input | Default | Meaning |
| --- | --- | --- |
| `workflow` | `.github/workflows/ci.yml` | Path of the workflow file whose full passing run counts, or several separated by spaces, for a repository whose nights run the same jobs from a second file. |
| `token` | `${{ github.token }}` | Token that can read the repository's Actions artifacts, workflow runs and git commits. |

| Output | Meaning |
| --- | --- |
| `reuse` | `true` when this tree already passed a full run of the workflow, `false` otherwise. |
| `tree` | The tree id of `HEAD`, empty when it cannot be read. |
| `reason` | One line saying why the tree is or is not reused. |
| `run-url` | Link to the run that passed, empty when `reuse` is false. |

The calling job needs `actions: read` and `contents: read`, and checks the repository out first. Any history
depth works.

It looks for the `ci-passed-full-TREE` artifact that `ci-finish` uploads. `reuse` is true only when that
artifact is unexpired and the run that made it concluded success, ran a `workflow` file, and belongs to
this repository with its head here too. The run's event must be `push`, `pull_request`, `schedule`,
`workflow_dispatch` or `merge_group`. A `pull_request_target` or `workflow_run` run executes in this
repository while the code it tests can come from a fork, so it never vouches for a tree. A run still going, a
failed run, a marker from another workflow file or repository, an expired marker and any API error each give
`reuse` false with the reason.

For a marker produced by a `push`, `schedule`, `workflow_dispatch` or `merge_group` run, the action
reads the run's head commit through the GitHub API and verifies that its tree matches the marker. A mismatch or failed
lookup gives `reuse` false. A `pull_request` run normally tests GitHub's merge commit. The run API does
not name that commit, so the action still relies on the marker name for the tested tree of a pull request.

It also looks for `ci-failed-full-TREE`, which `ci-finish` uploads when a full run of the tree fails. When
such a marker is unexpired, its run passes the same origin and event checks, and it is as new as the pass or
newer, `reuse` is false and the reason links the failed run. The run's status does not matter: only a verdict
that did not pass uploads that marker, so a run still completing is failing. The code did not change, so that
failure is flakiness or a dependency outside the tree, and it is the newest evidence about the tree. Each
lookup reads one page of 100 markers, and more markers than that gives `reuse` false.

```yaml
- uses: actions/checkout@<full commit sha>
  with:
    persist-credentials: false
- id: tested
  uses: APKiwiOrg/ci-workflows/.github/actions/ci-tested-tree@<full commit sha>
  with:
    workflow: .github/workflows/ci.yml
- name: Test
  if: steps.tested.outputs.reuse != 'true'
  run: make test
```

### ci-secret-scan

Scans the checkout's full Git history for secrets with gitleaks. Run it in its own `Test: secrets` job
on full and partial runs. The job needs `contents: read`, a checkout with `fetch-depth: 0` and a timeout
sized to the history: a history of about 5,300 commits and 157 MB of patches took 4m50s on a 2-vCPU
runner, so 10 minutes suits most repositories and the largest need 20. A public repository uses
`ubuntu-26.04`. A private repository can use `${{ vars.CI_RUNNER_LIGHT || 'ubuntu-26.04' }}`.

The action supports Linux x64 (`x86_64` or `amd64`) and Linux arm64 (`aarch64` or `arm64`). It downloads
gitleaks 8.30.1 from GitHub Releases and verifies the archive against the platform's pinned SHA-256 from
the release checksum file before extracting the executable.

| Asset | SHA-256 |
| --- | --- |
| `linux_x64` | `551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb` |
| `linux_arm64` | `e4a487ee7ccd7d3a7f7ec08657610aa3606637dab924210b3aee62570fb4b080` |

A missing or shallow checkout needs `fetch-depth: 0`. An unsupported OS or architecture needs a Linux x64
or arm64 runner. The download requires access to GitHub Releases and writable temporary storage outside the
checkout. Connection failures, timeouts, HTTP 5xx and a body shorter than its `Content-Length` are retried, up
to three attempts. Any other HTTP status and a certificate failure stop at once. A checksum mismatch or a
missing, unreadable or non-regular binary means the archive must be verified.

Gitleaks runs with a findings exit code of its own, since it also exits 1 on its own errors such as an
unreadable config. Findings fail the job with the advice below, and any other gitleaks exit code fails it
with that code and points to the scan output. Gitleaks 8.30.1 only logs an error of the `git log` it reads from and
still exits 0, so the action keeps that command's exit code and fails unless it ended with 0.

Gitleaks reads `.gitleaks.toml` and `.gitleaksignore` from the repository root. Rotate real secrets, then put
the fingerprint of each historical finding of the dead secret in `.gitleaksignore`. For a proven false
positive, add `gitleaks:allow` inline on the affected line or put the exact fingerprint of a historical
finding in `.gitleaksignore`. A generated file whose values a rule misreads, such as a lock of SHA-256 file
hashes, gets an allowlist in `.gitleaks.toml` for that value shape in that one file. Never ignore a whole
path.

A history full of binary files, such as vendored packages, costs far more to download and to read than its text.
`binary-types` names their extensions, and the scan leaves those files out. Gitleaks cannot read a binary file, so
the scanned text stays the same as long as every file of a named type is binary. The action checks that. It fetches each
version of such a file in the history and fails when one is text by git's own rule, a zero byte in its first 8,000 bytes.
`binary-types-checked-at` names the commits up to which that is known, and only other versions are fetched. The action
takes that on trust, so name only commits a passing run has checked. The scan reads every branch, so such a run proves its
own commit and the tips of all branches at that time. When the check starts to take long, move the sha of the main branch
forward, and name the tip of an old branch that stays and holds many of these files. The tip of a deleted branch does
no harm.
The checkout can then leave all file contents out with `filter: blob:none`, and the action fetches what it scans in one
request. That request needs the checkout's credentials, so a private repository keeps `persist-credentials` on. A
sparse checkout has to hold `.gitleaks.toml` and `.gitleaksignore`. A file version that is missing fails the scan.

```yaml
    - uses: actions/checkout@<full commit sha>
      with:
        fetch-depth: 0
        filter: blob:none
        sparse-checkout: |
          .gitleaks.toml
          .gitleaksignore
        sparse-checkout-cone-mode: false
    - uses: APKiwiOrg/ci-workflows/.github/actions/ci-secret-scan@<full commit sha>
      with:
        binary-types: nupkg snupkg png
        binary-types-checked-at: <full commit sha>
```

```yaml
test-secrets:
  name: 'Test: secrets'
  runs-on: ubuntu-26.04
  timeout-minutes: 10
  permissions:
    contents: read
  steps:
    - uses: actions/checkout@<full commit sha>
      with:
        fetch-depth: 0
        persist-credentials: false
    - uses: APKiwiOrg/ci-workflows/.github/actions/ci-secret-scan@<full commit sha>
```

### ci-chromium

Installs the headless Chromium that the checkout's Playwright uses and starts it once. The job sets Node up and
installs the npm packages first, and its `package-lock.json` names the Playwright version. A test that asks for a
headed browser or a `channel` needs its own install, since only the headless shell is downloaded.

The download is cached under the Playwright version, the system and the architecture. Nothing checks a cached browser
against a lockfile, as npm does with a cached package, so a pull request restores the cache and never writes it. A push or
a manual run writes it on any branch, and what keeps that from the default branch is GitHub: a run restores only the
caches of its own branch, of the default branch and, for a pull request, of its base. So the default branch starts only
a browser that one of its own runs downloaded, and a branch that writes a bad one harms itself and the pull requests into it.

The system packages that Playwright lists are installed in the background, because apt takes longer than most of
what a job does before its first test. Apt itself is never cached. When Chromium starts without them, which the action
finds out by starting it, the job goes on at once. When it does not, the action waits for them and starts it again.
They also bring fallback fonts, which change how wide text is, so a job waits for them before it measures a page. The
wait fails when they did not go in, and prints how long it took.

| Output | Meaning |
| --- | --- |
| `script` | Path of the script whose `wait` ends when the system packages are in. |

```yaml
- run: npm ci
- id: chromium
  uses: APKiwiOrg/ci-workflows/.github/actions/ci-chromium@<full commit sha>
- run: npm run build
- env:
    CHROMIUM: ${{ steps.chromium.outputs.script }}
  run: |
    sh "$CHROMIUM" wait
    npx playwright test
```

### ci-finish

Gives a CI run one verdict and one summary, and after a full run marks the tree as passed or failed. It runs
as the last job, `CI passed`.

| Input | Default | Meaning |
| --- | --- | --- |
| `needs` | required | The calling job's `${{ toJSON(needs) }}`. |
| `steps` | empty | The calling job's `${{ toJSON(steps) }}`, for [checks in the finishing job](#checks-in-the-finishing-job). Empty changes nothing. |
| `allow-skipped` | empty | Direct job IDs in `needs`, or step IDs in `steps`, that may skip on partial runs. |
| `allow-skipped-always` | empty | IDs, and exact API names of jobs, that do not test and may skip on any run. |
| `full` | required | `true` when `ci-scope` made this a full run, so every segment job must run, `false` otherwise. Any other value fails the run. |
| `segments` | empty | The JSON list of segments `ci-scope` selected, used to explain skipped test segments. |
| `scope-reason` | empty | The reason `ci-scope` gave, shown on the `Scope` row. |
| `title` | empty | Summary heading. Empty means the repository's name followed by `CI`. |
| `job-name` | `CI passed` | Legacy input accepted for compatibility. The action identifies itself by check run ID. |
| `token` | `${{ github.token }}` | Token that can read the run's jobs and the repository's artifacts. |

It has no outputs. The calling job runs under `if: always()`, needs `actions: read` and `contents: read`, and
checks the repository out first, since the marker names the checked-out tree. Every job of the workflow that
does not itself wait for the verdict must be in its `needs`. A job that runs after the verdict, with `needs`
on the `CI passed` job, is not counted. The marker upload uses the runner's own artifact token and needs no further permission.

The verdict starts from `needs`. A job that succeeded passes. A failed or cancelled job fails the run, and so
does malformed `needs`, a run that names no job and no step, or a `full` value other than `true` or `false`.
A skipped job fails the run unless its id is listed:

- `allow-skipped` holds only IDs of direct jobs in `needs` or steps in `steps`. A skip of one of them fails a full run,
  even if its ID is also listed in `allow-skipped-always`.
- `allow-skipped-always` is for jobs that do not test, such as a deploy that runs only on the default
  branch. Use the direct job ID for `needs` and the exact jobs API display name for the full-run audit.
  A nested job is excused only by its exact API name, including the caller prefix, for example
  `allow-skipped-always: '["checks / Publish docs"]'`. Duplicate API names make a skip exception ambiguous
  and fail the audit.

Both inputs take job IDs matching `[A-Za-z_][A-Za-z0-9_-]*`, separated by spaces or commas, or a JSON array
of strings. Only `allow-skipped-always` accepts display names in the JSON form, which preserves spaces and
commas. A malformed list fails the verdict with the input name and grants no exemptions.

**Moving the pin.** A full run can still use `allow-skipped-always: publish_docs` when the API job name is
also `publish_docs`. For a job with ID `publish_docs` and display name `Publish docs`, change the old
`allow-skipped-always: publish_docs` to `allow-skipped-always: '["publish_docs", "Publish docs"]'` when moving
the pin. The Jobs API exposes the display name and `needs` uses IDs, so each must match in its own list check.

The jobs API exempts the finishing job only when its `job.check_run_id` uniquely matches an API row ID.
The finishing job's name grants no exemption. A missing or unmatched ID makes a full audit incomplete.
On a partial run it leaves unfinished rows ambiguous, so the audit checks only completed failures and the
verdict from `needs`. With an ID match, an unfinished dependency also fails the partial verdict.

The audit examines available rows even when a later page, the page count or the page limit is unusable.
A full run requires every other job to be completed with `success` or with an exact-name skip exception.
Any other state or an incomplete audit fails the full verdict. The audit reads up to three pages of 100
jobs. On full runs it tries transient network errors, timeouts, HTTP 5xx and rate limits up to three times.
A transient error waits one second. A rate limit is an HTTP 429, a 403 that carries `retry-after` or
`x-ratelimit-remaining: 0`, or a 403 whose body holds GitHub's secondary rate limit message. It waits as
[GitHub asks](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api#exceeding-the-rate-limit):
the later of `retry-after` and `x-ratelimit-reset`, else one minute, doubled for each further limit that
names no time. Other HTTP errors and invalid bodies are refused on the first attempt. All jobs requests,
response bodies and the optional artifact footer share a 45-second wall-clock budget. Rate limit waits add
to it, up to 150 seconds in all. At most the audit takes 195 seconds, which leaves the finishing job's
checkout, summary and upload the rest of a five-minute job. A limit that lifts later than the allowance
fails the audit at once, and the reason names the time to retry. An incomplete audit logs its cause under
`jobs-audit-incomplete` and asks for a re-run. A full
re-run also reads the first attempt's jobs under the same page limit and time budget. The latest list must
include every name from the first attempt with at least the same number of occurrences, apart from jobs that
never started. Such a job has no runner and no steps, and ends skipped or cancelled with its run. GitHub
names it before it expands the job's matrix or calls its workflow, so a re-run that runs it lists it only
under the names it ran as: `Test: smoke-${{ matrix.rid }}` as `Test: smoke-linux-x64`, a matrix job
`Test: plain` as `Test: plain (1)`, and a workflow call `Docs` as `Docs / Build`. Each such job needs a row
under one of those names that passed and that no first-attempt job claims by its exact name. A row belongs
to the job whose name it matches with the most literal text. A row that two jobs match equally counts for
neither, and jobs that share one name own no row, since their rows cannot tell them apart. Either list
being incomplete fails the audit.
Unreadable data is ignored on partial runs. The summary can fall back to `needs` without losing audit failures. The APIs otherwise supply the
summary's names, times and its `Full suite last passed` footer, which counts only markers from runs of this
repository's own code. Summary cells escape text from git or the API.

The action writes the summary, uploads any marker, then fails the job if the verdict failed. A marker holds
the tree and the run's link and is kept for 30 days. The `ci-passed-full-TREE` marker requires a full run,
a passed verdict, a complete jobs audit, a summary built without fallback and a readable checkout tree.
A full run where a job in `needs` or a step in `steps` reports `failure`, or where
the job status is `failure` with `steps` given, uploads
`ci-failed-full-TREE`, so `ci-tested-tree` does not reuse an older pass of a tree whose newest full run
failed. A run whose only problems are cancelled or wrongly skipped jobs, and a partial run, upload no
marker.

```yaml
- uses: actions/checkout@<full commit sha>
  with:
    persist-credentials: false
- uses: APKiwiOrg/ci-workflows/.github/actions/ci-finish@<full commit sha>
  with:
    needs: ${{ toJSON(needs) }}
    allow-skipped: test-unit test-api
    full: ${{ needs.scope.outputs.full }}
    segments: ${{ needs.scope.outputs.segments }}
    scope-reason: ${{ needs.scope.outputs.reason }}
```

### Checks in the finishing job

A short check can run as a step of the `CI passed` job, so it costs no job of its own. The job passes its
`${{ toJSON(steps) }}` as `steps`. Without it a failed check still fails the job, but the summary reads as
passed and a full run marks the tree as passed. A workflow whose only job is `CI passed`:

```yaml
name: ci
on:
  push:
    branches: [main]
  pull_request:
  workflow_dispatch:
permissions:
  contents: read
jobs:
  ci-passed:
    name: CI passed
    runs-on: ubuntu-26.04
    timeout-minutes: 15
    permissions:
      actions: read
      contents: read
    steps:
      - uses: actions/checkout@<full commit sha>
        with:
          fetch-depth: 0
          persist-credentials: false
      - id: test-secrets
        name: 'Test: secrets'
        if: ${{ !cancelled() }}
        uses: APKiwiOrg/ci-workflows/.github/actions/ci-secret-scan@<full commit sha>
      - id: test-unit
        name: 'Test: unit'
        if: ${{ !cancelled() }}
        run: make test-unit
      - uses: APKiwiOrg/ci-workflows/.github/actions/ci-finish@<full commit sha>
        if: ${{ always() }}
        with:
          needs: ${{ toJSON(needs) }}
          steps: ${{ toJSON(steps) }}
          full: 'true'
```

- Each step id counts like a job in `needs`, by its `outcome`, so `continue-on-error` does not hide a failure.
  `success` passes, `failure` and `cancelled` fail, and `skipped` passes only as `allow-skipped` and
  `allow-skipped-always` allow. No id may be in both `needs` and `steps`.
- Give every check step an id. A step without an id is not in `steps`, so only the job status covers it: any
  status but `success` fails the verdict, which then says to look at the job log. A check that skips without an
  id goes unseen.
- Every other step with an id counts too. One that skips by design, such as an upload that runs only after a
  failure, goes in `allow-skipped-always`, or does without its id.
- `if: ${{ !cancelled() }}` runs each check after an earlier one failed. Without it the later checks are
  skipped, which fails them as well.
- The `ci-finish` step runs under `if: ${{ always() }}` and has no stage name.
- Each step with a stage name gets a summary row before `CI passed`. The jobs API gives the row its name and
  time, and can lag behind the job. It names no step inside a composite action, so there the summary has one row per step id. A step it has not finished reads `Passed` with no time when the job status
  and every outcome in `steps` are `success`, else `Not reported`. The API reports a failure under
  `continue-on-error` as passed, so such a step gets a second row under its id. When the API cannot be read,
  the summary has one row per step id.

### site-config

Validates the config of the checked-out site with its own CLI and gives the keys of the [table above](#site-ci) as outputs.
The calling job checks the site out and sets up Node first.

### site-sql

Starts SQL Server and Azurite in the background and ends at once. What needs them first runs `bash "$SQL" wait`, with the
`script` output in `SQL`. It ends when both answer. The connection string is then in the file that the `connection` output
names. After a failure `bash "$SQL" look` prints the state of the server and the end of its log, and says so when the data
ran out of room. `bash "$SQL" stop` removes both servers, which gives their memory back to the rest of the job.

```yaml
- id: sql
  uses: APKiwiOrg/ci-workflows/.github/actions/site-sql@<full commit sha>
- run: npm ci --prefix api
- env:
    SQL: ${{ steps.sql.outputs.script }}
  run: bash "$SQL" wait
```

### site-checks

Runs the stages of a site that `stages` names, a JSON array out of `site`, `browser`, `sql`, `infra`, `audit` and `template`, as
[site-ci](#site-ci) describes. The calling job installs the packages, and for the browser stage builds the site and says so
with `built: true`. The infra and audit stages need no install.

The `template` stage is for the site template alone. It hands the names in `template-checks` to `planChecks` of the checkout's
`scripts/site-template/ci-checks.mjs`, with the checkout, the other stages, a folder for the sites, whether there is a build, the
command that waits for Chromium and a function that runs the SQL suite of a site against the servers of the job. The steps it
returns share the cores with those of the other stages.

### Example workflow

A complete `.github/workflows/ci.yml` for `example-app` with one test segment, `unit`. This repository's own
`check.yml` has the same shape with two segments. Its actions segment uses a reusable workflow with
a deliberately skipped non-test job. The final job exercises `ci-tested-tree` against markers for
its own workflow. On full runs it verifies that leaving the skipped job off the allow list fails
the verdict and withholds the pass marker, then runs `ci-finish` with the explicit exception.

```yaml
name: ci
on:
  push:
    branches: [main]
  pull_request:
  workflow_dispatch:
concurrency:
  group: ${{ github.workflow }}-${{ github.event_name }}-${{ github.event_name == 'pull_request' && github.ref || github.sha }}
  cancel-in-progress: true
permissions:
  contents: read
jobs:
  scope:
    name: Scope
    runs-on: ubuntu-26.04
    timeout-minutes: 5
    permissions:
      actions: read
      contents: read
    outputs:
      full: ${{ steps.scope.outputs.full }}
      segments: ${{ steps.scope.outputs.segments }}
      reason: ${{ steps.scope.outputs.reason }}
    steps:
      - uses: actions/checkout@<full commit sha>
        with:
          fetch-depth: 0
          persist-credentials: false
      - id: scope
        uses: APKiwiOrg/ci-workflows/.github/actions/ci-scope@<full commit sha>

  test-unit:
    name: 'Test: unit'
    needs: scope
    if: needs.scope.outputs.full == 'true' || contains(fromJSON(needs.scope.outputs.segments), 'unit')
    runs-on: ubuntu-26.04
    timeout-minutes: 15
    steps:
      - uses: actions/checkout@<full commit sha>
        with:
          persist-credentials: false
      - run: make test-unit

  ci-passed:
    name: CI passed
    needs: [scope, test-unit]
    if: always()
    runs-on: ubuntu-26.04
    timeout-minutes: 5
    permissions:
      actions: read
      contents: read
    steps:
      - uses: actions/checkout@<full commit sha>
        with:
          persist-credentials: false
      - uses: APKiwiOrg/ci-workflows/.github/actions/ci-finish@<full commit sha>
        with:
          needs: ${{ toJSON(needs) }}
          # The Test: SEGMENT jobs. They may skip only when their segment is not selected.
          allow-skipped: test-unit
          # Jobs that do not test and skip by design, such as a deploy that runs only on main.
          allow-skipped-always: ''
          full: ${{ needs.scope.outputs.full }}
          segments: ${{ needs.scope.outputs.segments }}
          scope-reason: ${{ needs.scope.outputs.reason }}
```

The wiring that matters:

- `Scope` checks out with `fetch-depth: 0`, grants `actions: read` so a push can find its last passing run,
  and exposes `full`, `segments` and `reason` as job outputs.
- Each `Test: SEGMENT` job needs `scope` and runs when the run is full or its segment is in `segments`. On a
  full run `segments` can be empty, for example when the rules file is missing, so the `full == 'true'` half
  of the gate is what makes a full run test everything.
- `CI passed` needs every other job, runs under `if: always()` so it reports failures too, and grants
  `actions: read`. A job left out of `needs` fails the run when it failed or is still going as the verdict is
  given. `scope` is never listed as allowed to skip, so a failed `Scope` fails the run.
- `allow-skipped` lists the `Test: SEGMENT` jobs, which skip when their segment is not selected. A skip of
  one of them fails a full run.
- `allow-skipped-always` lists jobs that do not test and skip by design, such as a deploy that runs only on
  `main`. It is empty here because every job runs on a full run.
- `CI passed` passes `full` from `Scope`, so only a full run leaves the marker that `ci-tested-tree` reads.
  The input is required, and an empty value, as when `Scope` failed, fails the run.
- A job allowed to fail does not belong in this workflow: `CI passed` fails when any job of the run fails,
  listed in `needs` or not.
- A manual dispatch is always a full run, so it needs no input to force one.
- A pull request's newer push cancels its older run, since the newer run covers the whole pull request.
  Every other run has a group of its own commit, so each push to `main` keeps its own verdict and marker,
  and no newer push cancels a run on `main` that is waiting to start.
- A repository whose default branch lands through a merge queue adds `merge_group:` to `on:` and gives `Scope`
  `base-events: push schedule workflow_dispatch merge_group`. A merge group run then selects like a pull request
  and keeps a group of its own commit, and the push that lands it finds that run and tests nothing again.
