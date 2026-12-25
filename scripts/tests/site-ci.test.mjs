// Checks site-ci.yml hardening and the wiring from the selection and the validated config to each job.
// The run steps with logic of their own are run for real against stubs.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { jobBlock, jobCondition, stepBlock, stepCondition, stepScript } from './workflow-steps.mjs'

const workflowPath = fileURLToPath(new URL('../../.github/workflows/site-ci.yml', import.meta.url))
const workflow = () => readFileSync(workflowPath, 'utf8')
const job = (id) => jobBlock(workflowPath, id)
const jobIds = ['checks', 'browser', 'sql', 'repo', 'secrets', 'infra']
const siteStep = "'Test: site'"
const browserStep = 'Run Playwright'
const sqlStep = "'Test: sql'"
const containersStep = 'Start SQL Server and Azurite'
const diagnosisStep = 'Look for a full or stopped SQL Server'
const driftStep = 'Site template drift'
const sharedAction = (names) => new RegExp(`^ +(?:- )?uses: APKiwiOrg/ci-workflows/\\.github/actions/(?:${names})@[a-f0-9]{40}(?: # .+)?$`, 'mu')
const folders = []

const step = (jobId, name) => stepBlock(workflowPath, jobId, name)
const stepsOf = (id) => job(id).split(/^ {4}steps:\n/mu)[1].split(/^ {6}- /mu).slice(1)
const stepNames = (id) => [...job(id).matchAll(/^ {6}- (.+)$/gmu)].map(([, line]) =>
  line.replace(/^name: /u, '').replace(/^uses: actions\/checkout@.+$/u, 'actions/checkout'))

function folder(prefix) {
  const path = realpathSync(mkdtempSync(join(tmpdir(), `ciwf-${prefix}-`)))
  folders.push(path)
  return path
}

describe('every job is hardened', () => {
  test('every checkout sets persist-credentials false', () => {
    const checkouts = workflow().match(/uses: actions\/checkout@.+\n(?: {8,}.+\n)*/gu) ?? []
    assert.equal(checkouts.length, jobIds.length + 1)
    for (const checkout of checkouts) assert.match(checkout, /^ {10}persist-credentials: false$/mu)
  })

  test('every uses is pinned to a full sha', () => {
    const uses = workflow().match(/^ *(?:- )?uses: .+$/gmu) ?? []
    assert.ok(uses.length > 0)
    for (const line of uses) {
      if (line.includes('uses: ./')) assert.equal(line.trim(), 'uses: ./.github/workflows/site-config.yml')
      else if (line.includes('uses: APKiwiOrg/ci-workflows/')) assert.match(line, sharedAction('ci-secret-scan|ci-scope|ci-tested-tree|ci-chromium'))
      else assert.match(line, /uses: [\w.-]+\/[\w./-]+@[a-f0-9]{40} # v[\d.]+$/u)
    }
  })

  test('each job reads its runner class with the hosted fallback', () => {
    const classes = { checks: 'HEAVY', browser: 'HEAVY', sql: 'DATABASE', repo: 'LIGHT', secrets: 'LIGHT', infra: 'LIGHT' }
    for (const [id, name] of Object.entries(classes)) {
      assert.ok(job(id).includes(`\n    runs-on: \${{ vars.CI_RUNNER_${name} || 'ubuntu-26.04' }}\n`), id)
    }
  })

  test('the selection and the runner check start at once, and every class job waits for both', () => {
    for (const id of jobIds) assert.match(job(id), /^ {4}needs: \[scope, config\]$/mu, id)
    for (const id of ['scope', 'config']) assert.doesNotMatch(job(id), /^ {4}(?:needs|if):/mu, id)
    assert.match(job('scope'), /^ {4}runs-on: ubuntu-26\.04$/mu)
    assert.doesNotMatch(job('config'), /^ {4}with:$/mu)
  })

  test('every job has a time limit, a read-only token and no more than it needs', () => {
    assert.match(workflow(), /^permissions: \{\}$/mu)
    for (const id of ['scope', 'config', ...jobIds]) {
      const permissions = job(id).match(/^ {4}permissions:\n((?: {6}.+\n)+)/mu)?.[1]
      assert.equal(permissions, id === 'scope' ? '      actions: read\n      contents: read\n' : '      contents: read\n', id)
      if (id !== 'config') assert.ok(Number(job(id).match(/^ {4}timeout-minutes: (\d+)$/mu)?.[1]) >= 5, id)
    }
    assert.doesNotMatch(workflow(), /secrets\./u)
  })

  test('the secrets job scans full history through the pinned shared action', () => {
    const source = job('secrets')
    assert.match(source, /^ {10}fetch-depth: 0$/mu)
    assert.match(source, sharedAction('ci-secret-scan'))
    assert.doesNotMatch(source, /^ +(?:- )?run:/mu)
  })

  test('no run line interpolates an expression', () => {
    assert.doesNotMatch(workflow(), /^ *(?:- )?run: .*\$\{\{/mu)
    for (const block of workflow().match(/run: \|\n(?: {10,}.*\n|\n)+/gu) ?? []) {
      assert.doesNotMatch(block, /\$\{\{/u)
    }
  })
})

describe('the selection decides which jobs start', () => {
  const selectable = ['checks', 'browser', 'sql', 'infra']
  const started = (scope, hasAccounts = 'true') => selectable.filter((id) =>
    jobCondition(workflowPath, id, { needs: { scope: { outputs: scope }, config: { outputs: { 'has-accounts': hasAccounts } } } }))

  for (const [label, full, segments, hasAccounts, want] of [
    ['a site change', false, ['site'], true, ['checks', 'browser']],
    ['an SQL change', false, ['sql'], true, ['sql']],
    ['an infrastructure change', false, ['infra'], true, ['infra']],
    ['a change of the site and SQL', false, ['site', 'sql'], true, ['checks', 'browser', 'sql']],
    ['an SQL change without accounts', false, ['sql'], false, []],
    ['a change that needs no test', false, [], true, []],
    // ci-scope may list no segments on a full run, and a full verdict refuses a skipped job.
    ['a full run', true, [], true, selectable],
    ['a full run without accounts', true, [], false, selectable],
  ]) {
    test(`${label} starts ${want.join(', ') || 'none of them'}`, () => {
      assert.deepEqual(started({ full: String(full), segments: JSON.stringify(segments) }, String(hasAccounts)), want)
    })
  }

  test('a selection that went missing is an error in every job and never reads as nothing to test', () => {
    for (const id of selectable) {
      assert.throws(() => jobCondition(workflowPath, id, { needs: { scope: { outputs: {} }, config: { outputs: { 'has-accounts': 'true' } } } }), id)
    }
  })

  test('config, repository and history checks always run', () => {
    for (const id of ['config', 'repo', 'secrets']) assert.doesNotMatch(job(id), /^ {4}if:/mu)
    assert.doesNotMatch(job('repo') + job('secrets'), /^ {8}if:/mu)
  })

  test('a full run without accounts starts the SQL job and skips each of its steps', () => {
    assert.match(job('sql'), /^ {6}RUN_SQL: \$\{\{ needs\.config\.outputs\.has-accounts \}\}$/mu)
    const gated = stepsOf('sql').filter((source) => !source.startsWith(`name: ${diagnosisStep}\n`))
    assert.ok(gated.length > 0)
    for (const source of gated) assert.match(source, /^ {8}if: env\.RUN_SQL == 'true'$/mu)
  })

  test('the instruction checks run for every PR and only main pushes', () => {
    const source = readFileSync(new URL('../../.github/workflows/agent-instructions.yml', import.meta.url), 'utf8')
    const triggers = source.match(/^on:\n([\s\S]*?)^concurrency:/mu)?.[1].trimEnd()
    assert.equal(triggers, '  push:\n    branches: [main]\n  pull_request:')
    assert.match(source, /cancel-in-progress: \$\{\{ github\.event_name == 'pull_request' \}\}/u)
  })
})

describe('the site is built once and installs each package once in a job', () => {
  test('Site build and checks installs each package and builds nothing', () => {
    const source = job('checks')
    assert.match(source, /^ {4}name: Site build and checks$/mu)
    assert.equal(source.match(/\bnpm ci(?! --prefix)\b/gu)?.length, 1, 'one root install')
    assert.equal(source.match(/\bnpm ci --prefix api\b/gu)?.length, 1, 'one API install')
    assert.doesNotMatch(source, /\bnpm run build\b|test:e2e/u)
    assert.deepEqual(stepNames('checks'), [
      'actions/checkout', 'Set up Node', 'npm install policy', 'Install', 'Install api', 'Install Chromium', siteStep, "'Test: audit'",
    ])
  })

  test('Test: browser is one job that builds once and waits for the fonts before it opens a page', () => {
    const source = job('browser')
    assert.match(source, /^ {4}name: 'Test: browser'$/mu)
    assert.doesNotMatch(source, /^ {4}strategy:|--shard/mu)
    assert.equal(source.match(/\bnpm run build\b/gu)?.length, 1, 'one frontend build')
    assert.deepEqual(stepNames('browser'), [
      'actions/checkout', 'Set up Node', 'npm install policy', 'Install', 'Install Chromium', 'Install api', 'Build',
      'Wait for the system packages', browserStep, 'Keep the output of failed tests',
    ])
    assert.match(step('browser', browserStep), /^ {8}run: npm run test:e2e$/mu)
    assert.match(step('browser', 'Wait for the system packages'), /^ {10}CHROMIUM: \$\{\{ steps\.chromium\.outputs\.script \}\}\n {8}run: sh "\$CHROMIUM" wait$/mu)
  })

  test('both jobs install the same Chromium, and the checks only where a catalog draws in it', () => {
    const pins = ['checks', 'browser'].map((id) => step(id, 'Install Chromium').match(sharedAction('ci-chromium'))?.[0])
    assert.ok(pins[0])
    assert.equal(pins[0], pins[1])
    for (const id of ['checks', 'browser']) assert.match(step(id, 'Install Chromium'), /^ {8}id: chromium$/mu)
    assert.match(step('checks', 'Install Chromium'), /^ {8}if: needs\.config\.outputs\.has-catalog == 'true'$/mu)
    assert.doesNotMatch(step('browser', 'Install Chromium'), /^ {8}if:/mu)
  })

  test('a failed browser run keeps its output for a week', () => {
    const upload = step('browser', 'Keep the output of failed tests')
    assert.match(upload, /^ {8}if: \$\{\{ !cancelled\(\) && steps\.playwright\.outcome == 'failure' \}\}$/mu)
    assert.match(step('browser', browserStep), /^ {8}id: playwright$/mu)
    assert.match(upload, /^ {10}path: test-results\/$/mu)
    assert.match(upload, /^ {10}retention-days: 7$/mu)
    // A second attempt would clash with the name of the first.
    assert.match(upload, /^ {10}name: browser-tests-\$\{\{ github\.run_attempt \}\}$/mu)
  })

  test('the audit runs on every full run whose install succeeded', () => {
    assert.match(step('checks', "'Test: audit'"),
      /^ {8}if: \$\{\{ !cancelled\(\) && needs\.scope\.outputs\.full == 'true' && steps\.install-api\.outcome == 'success' \}\}$/mu)
  })
})

for (const [name, expression] of [
  ['ANALYTICS', 'needs.config.outputs.analytics'],
  ['ANALYTICS_TEST_TOKEN', 'inputs.analytics-test-token'],
]) {
  test('Build wires ' + name + ' to the expected source', () => {
    const prefix = '          ' + name + ': '
    const binding = step('browser', 'Build').split('\n').find((line) => line.startsWith(prefix))
    assert.equal(binding, prefix + '${{ ' + expression + ' }}')
  })
}

describe('config controls the site layout', () => {
  test('root and browser tests receive the fixture token only for cloudflare', () => {
    assert.doesNotMatch(workflow(), /^env:/mu)
    const source = /TOKEN: \$\{\{ needs\.config\.outputs\.analytics == 'cloudflare' && inputs\.analytics-test-token \|\| '' \}\}$/mu
    assert.match(step('checks', siteStep), new RegExp(`^ {10}ANALYTICS_TEST_${source.source}`, 'mu'))
    assert.match(step('browser', browserStep), new RegExp(`^ {10}VITE_CLOUDFLARE_ANALYTICS_${source.source}`, 'mu'))
  })

  test('the infra job compiles the template input and all config params through env', () => {
    const template = step('infra', 'Build template')
    assert.match(template, /BICEP_FILE: \$\{\{ inputs\.bicep-file \}\}/u)
    for (const name of ['Build parameters', 'Infrastructure policy']) {
      assert.match(step('infra', name), /INFRA_PARAMS: \$\{\{ needs\.config\.outputs\.infra-params \}\}/u)
    }
  })

  test('the asset budget checks the config app-location through env', () => {
    assert.match(step('browser', 'Build'), /APP_LOCATION: \$\{\{ needs\.config\.outputs\.app-location \}\}/u)
  })

  test('operational inputs stay available beside scope inputs', () => {
    const inputs = workflow().split('    inputs:\n')[1].split('    outputs:\n')[0]
    assert.deepEqual(inputs.match(/^ {6}[a-z-]+:/gmu)?.map((line) => line.trim()), [
      'select:', 'node-version-file:', 'analytics-test-token:', 'bicep-file:', 'full:', 'segments:',
    ])
    for (const id of ['checks', 'browser', 'sql', 'repo', 'infra']) {
      assert.match(job(id), /node-version-file: \$\{\{ inputs\.node-version-file \}\}/u)
    }
  })

  test('a caller that chooses the tests itself gets a full run unless it asks for less', () => {
    assert.match(workflow(), /^ {6}select:\n(?: {8}.+\n)* {8}default: false$/mu)
    assert.match(workflow(), /^ {6}full:\n(?: {8}.+\n)* {8}default: true$/mu)
    assert.match(workflow(), /^ {6}segments:\n(?: {8}.+\n)* {8}default: '\[\]'$/mu)
  })

  test('the caller reads the capability and the selection from the outputs', () => {
    const outputs = Object.fromEntries([...workflow().split('    outputs:\n')[1].split('\npermissions:')[0]
      .matchAll(/^ {6}([a-z-]+):\n(?: {8}description: .+\n) {8}value: (.+)$/gmu)].map(([, name, value]) => [name, value]))
    assert.deepEqual(outputs, {
      'has-accounts': '${{ jobs.config.outputs.has-accounts }}',
      full: '${{ jobs.scope.outputs.full }}',
      'display-segments': '${{ jobs.scope.outputs.display-segments }}',
      reason: '${{ jobs.scope.outputs.reason }}',
    })
  })
})

// Run the shipped step with docker, curl and sleep replaced at the process boundary, so no container starts and nothing waits.
// The start of SQL Server blocks until Azurite has started too, or gives up after a while when the two take turns.
function runContainers({ sqlReadyAfter = 1, blobReadyAfter = 1, blobCode = '400', sqlExit = 0, blobExit = 0 } = {}) {
  const base = folder('containers')
  const file = (name) => join(base, name)
  for (const name of ['docker-log', 'probes', 'waits', 'github-env']) writeFileSync(file(name), '')
  writeFileSync(file('docker'), `#!${process.execPath}
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
const args = process.argv.slice(2)
const sql = args.includes('accounts-sql')
appendFileSync('docker-log', JSON.stringify({ sql, args, password: process.env.MSSQL_SA_PASSWORD, loginPassword: process.env.SQLCMDPASSWORD }) + '\\n')
if (args[0] === 'run') {
  if (!sql) writeFileSync('azurite-started', '')
  for (const end = Date.now() + 10_000; sql && !existsSync('azurite-started') && Date.now() < end;);
  process.exit(Number(process.env[sql ? 'SQL_EXIT' : 'BLOB_EXIT']))
}
if (args[0] !== 'exec') process.exit(2)
const logins = readFileSync('docker-log', 'utf8').trim().split('\\n').map(JSON.parse).filter(({ args }) => args[0] === 'exec').length
process.exit(logins >= Number(process.env.SQL_READY_AFTER) ? 0 : 1)
`, { mode: 0o700 })
  writeFileSync(file('curl'), `#!${process.execPath}
import { appendFileSync, readFileSync } from 'node:fs'
appendFileSync('probes', JSON.stringify(process.argv.slice(2)) + '\\n')
const probes = readFileSync('probes', 'utf8').trim().split('\\n').length
if (probes < Number(process.env.BLOB_READY_AFTER)) {
  process.stdout.write('000')
  process.exit(7)
}
process.stdout.write(process.env.BLOB_CODE)
`, { mode: 0o700 })
  writeFileSync(file('sleep'), '#!/bin/sh\nprintf "%s\\n" "$*" >> waits\n', { mode: 0o700 })
  writeFileSync(file('package.json'), '{"type":"module"}')
  const result = spawnSync('bash', ['-e', '-c', stepScript(workflowPath, 'sql', containersStep)], {
    cwd: base, encoding: 'utf8', env: {
      PATH: `${base}:${process.env.PATH}`, GITHUB_ENV: file('github-env'), SQL_READY_AFTER: String(sqlReadyAfter),
      BLOB_READY_AFTER: String(blobReadyAfter), BLOB_CODE: blobCode, SQL_EXIT: String(sqlExit), BLOB_EXIT: String(blobExit),
    },
  })
  const lines = (name) => readFileSync(file(name), 'utf8').trim().split('\n').filter(Boolean)
  const calls = lines('docker-log').map(JSON.parse)
  const [sqlStart, azuriteStart] = [true, false].map((sql) => calls.filter((call) => call.args[0] === 'run' && call.sql === sql))
  return {
    ...result, sqlStart, azuriteStart, order: calls.filter(({ args }) => args[0] === 'run').length,
    logins: calls.filter(({ args }) => args[0] === 'exec'), probes: lines('probes').map(JSON.parse),
    waits: lines('waits'), environment: readFileSync(file('github-env'), 'utf8'), password: sqlStart[0]?.password,
  }
}

describe('SQL Server and Azurite for the accounts tests', () => {
  test('SQL Server is digest-pinned, on loopback and gets a masked random password that no argument shows', () => {
    const { status, stdout, stderr, sqlStart: [start], logins, password } = runContainers({ sqlReadyAfter: 3 })
    assert.equal(status, 0, stderr)
    assert.equal(stderr, '')
    assert.ok(start.args.includes('-d'))
    assert.ok(start.args.includes('ACCEPT_EULA=Y'))
    assert.ok(start.args.includes('127.0.0.1:1433:1433'))
    assert.match(start.args.at(-1), /^mcr\.microsoft\.com\/mssql\/server@sha256:[a-f0-9]{64}$/u)
    const script = stepScript(workflowPath, 'sql', containersStep)
    assert.match(script, /mcr\.microsoft\.com\/mssql\/server@sha256:[a-f0-9]{64} # 2022-CU[0-9]+(?:-GDR[0-9]+)?-ubuntu-22\.04$/mu)
    assert.match(script, /openssl rand/u)
    assert.doesNotMatch(job('sql'), /^ {4}services:/mu)
    assert.ok(password.length >= 8 && password.length <= 128)
    for (const pattern of [/[A-Z]/u, /[a-z]/u, /[0-9]/u, /[^A-Za-z0-9]/u]) assert.match(password, pattern)
    // The mask stands before anything that could print it.
    assert.equal(stdout, `::add-mask::${password}\n`)
    assert.equal(logins.length, 3)
    for (const { args, loginPassword } of logins) {
      for (const wanted of ['/opt/mssql-tools18/bin/sqlcmd', '-C', '-b', 'SQLCMDPASSWORD']) assert.ok(args.includes(wanted), wanted)
      assert.equal(loginPassword, password)
    }
    for (const { args } of [start, ...logins]) assert.ok(!args.some((arg) => arg.includes(password)))
  })

  test('the memory of the server and of its data has a limit, so the tests keep the rest of 8 GB', () => {
    const { args } = runContainers().sqlStart[0]
    const [, data] = /^\/var\/opt\/mssql\/data:uid=10001,gid=0,mode=0770,size=(\d+)g$/u.exec(args[args.indexOf('--tmpfs') + 1]) ?? []
    const [, server] = /^MSSQL_MEMORY_LIMIT_MB=(\d+)$/u.exec(args.find((arg) => arg.startsWith('MSSQL_MEMORY_LIMIT_MB='))) ?? []
    // SQL Server does not start with less than 2 GB, and the tests, Azurite and the system take about 2.
    assert.ok(Number(server) >= 2048)
    assert.ok(Number(data) * 1024 + Number(server) <= 6 * 1024)
  })

  test('the connection is published once both answer', () => {
    const { environment, password } = runContainers({ sqlReadyAfter: 2, blobReadyAfter: 2 })
    assert.equal(environment,
      `ACCOUNTS_SQL_TEST_SERVER=Server=127.0.0.1,1433;User Id=sa;Password=${password};Encrypt=false;TrustServerCertificate=true\n`)
  })

  test('Azurite is digest-pinned, on loopback, and serves blobs only', () => {
    const { status, stderr, azuriteStart: [{ args }], probes } = runContainers({ blobReadyAfter: 3 })
    assert.equal(status, 0, stderr)
    assert.deepEqual(args.slice(0, 2), ['run', '-d'])
    assert.equal(args[args.indexOf('-p') + 1], '127.0.0.1:10000:10000')
    const image = args.findIndex((arg) => arg.startsWith('mcr.microsoft.com/azure-storage/azurite'))
    assert.match(args[image], /^mcr\.microsoft\.com\/azure-storage\/azurite@sha256:[a-f0-9]{64}$/u)
    assert.deepEqual(args.slice(image + 1), ['azurite-blob', '--blobHost', '0.0.0.0', '--blobPort', '10000', '--skipApiVersionCheck'])
    assert.match(stepScript(workflowPath, 'sql', containersStep), /mcr\.microsoft\.com\/azure-storage\/azurite@sha256:[a-f0-9]{64} # \d+\.\d+\.\d+$/mu)
    assert.equal(probes.length, 3)
    for (const probe of probes) {
      assert.equal(probe.at(-1), 'http://127.0.0.1:10000/devstoreaccount1')
      assert.equal(probe[probe.indexOf('-o') + 1], '/dev/null')
      assert.equal(probe[probe.indexOf('-w') + 1], '%{http_code}')
    }
  })

  for (const code of ['200', '403', '500']) {
    test(`an HTTP ${code} answer counts as ready`, () => {
      const { status, probes, waits } = runContainers({ blobCode: code })
      assert.equal(status, 0)
      assert.equal(probes.length, 1)
      assert.deepEqual(waits, [])
    })
  }

  test('Azurite starts while SQL Server is still starting', () => {
    const began = Date.now()
    assert.equal(runContainers().status, 0)
    assert.ok(Date.now() - began < 10_000, 'the start of SQL Server had to give up on Azurite')
  })

  for (const [label, options, message, started] of [
    ['a server that never answers a login', { sqlReadyAfter: 31 }, /SQL Server did not become ready after 30 login attempts/u, { logins: 30, probes: 1, waits: 29 }],
    ['an emulator that never answers', { blobReadyAfter: 31 }, /Azurite did not answer .+ after 30 attempts/u, { logins: 1, probes: 30, waits: 29 }],
    ['a server that does not start', { sqlExit: 7 }, /^$/u, { logins: 0, probes: 1, waits: 0 }],
    ['an emulator that does not start', { blobExit: 7 }, /^$/u, { logins: 1, probes: 0, waits: 0 }],
  ]) {
    test(`${label} fails the step after a bounded wait and publishes no connection`, () => {
      const result = runContainers(options)
      assert.equal(result.status, 1)
      assert.deepEqual({ logins: result.logins.length, probes: result.probes.length, waits: result.waits.length }, started)
      assert.ok(result.waits.every((wait) => wait === '2'))
      assert.equal(result.environment, '')
      assert.match(result.stderr, message)
      assert.ok(!result.stderr.includes(result.password))
    })
  }

  test('a failure of both names both', () => {
    const { status, stderr } = runContainers({ sqlReadyAfter: 31, blobReadyAfter: 31 })
    assert.equal(status, 1)
    assert.match(stderr, /SQL Server did not become ready/u)
    assert.match(stderr, /Azurite did not answer/u)
  })
})

describe('the SQL job', () => {
  test('installs the api under npm policy, starts both services and then runs its suite', () => {
    assert.deepEqual(stepNames('sql'), [
      'actions/checkout', 'Set up Node', 'npm install policy', 'Install api', containersStep, sqlStep, diagnosisStep,
    ])
    assert.match(step('sql', 'npm install policy'), /^ {8}run: node scripts\/check-npm-policy\.mjs$/mu)
    assert.match(step('sql', 'Install api'), /^ {8}run: npm ci --prefix api$/mu)
    assert.match(step('sql', sqlStep), /run: npm run test:sql --prefix api/u)
    assert.match(step('sql', sqlStep), /ACCOUNTS_SQL_TEST_SERVER: \$\{\{ env\.ACCOUNTS_SQL_TEST_SERVER \}\}/u)
  })

  test('no other job starts a container or runs the SQL suite', () => {
    for (const id of jobIds.filter((other) => other !== 'sql')) assert.doesNotMatch(job(id), /\bdocker\b|test:sql|^ {4}services:/mu, id)
  })

  test('the integration tests receive the emulator shorthand and no emulator key', () => {
    assert.match(step('sql', sqlStep), /^ {10}MEDIA_BLOB_TEST_CONNECTION: UseDevelopmentStorage=true$/mu)
    assert.doesNotMatch(workflow(), /AccountKey|Eby8vdM02/u)
  })

  for (const [label, start, tests, looks, cancelled = false] of [
    ['a server that did not start', 'failure', 'skipped', true],
    ['a failed suite', 'success', 'failure', true],
    ['a passed suite', 'success', 'success', false],
    ['a site without accounts', 'skipped', 'skipped', false],
    ['a cancelled run', 'success', 'failure', false, true],
  ]) {
    test(`the job ${looks ? 'looks' : 'does not look'} at the server after ${label}`, () => {
      const idOf = (name) => step('sql', name).match(/^ +id: ([\w-]+)$/mu)?.[1]
      const steps = { [idOf(containersStep)]: { outcome: start }, [idOf(sqlStep)]: { outcome: tests } }
      assert.equal(stepCondition(workflowPath, 'sql', diagnosisStep, { steps, cancelled: () => cancelled }), looks)
    })
  }

  // Runs the look at the server against a stub docker that prints the log. `up` is false for a stopped server and null for none.
  function lookAtServer(log, up) {
    const base = folder('sql-look')
    writeFileSync(join(base, 'docker'), [
      '#!/bin/sh', '[ "$SQL_UP" != null ] || { echo "No such container: accounts-sql" >&2; exit 1; }',
      'case "$1" in', '  logs) printf "%s\\n" "$SQL_LOG" ;;', '  exec) [ "$SQL_UP" = true ] ;;', '  *) echo "$*" ;;', 'esac',
    ].join('\n') + '\n', { mode: 0o700 })
    return spawnSync('bash', ['-e', '-c', stepScript(workflowPath, 'sql', diagnosisStep)], {
      cwd: base, encoding: 'utf8', env: { PATH: `${base}:${process.env.PATH}`, SQL_LOG: log, SQL_UP: String(up) },
    })
  }

  test('a server that stopped while it started shows its state and its log', () => {
    const { status, stdout, stderr } = lookAtServer('This program has encountered a fatal error and cannot continue running.', false)
    assert.equal(status, 0, stderr)
    assert.match(stdout, /OOMKilled/u)
    assert.match(stdout, /^This program has encountered a fatal error/mu)
  })

  test('a server that was never made leaves the failure to the step that starts it', () => {
    const { status, stdout, stderr } = lookAtServer('', null)
    assert.equal(status, 0, stderr)
    assert.doesNotMatch(stdout, /::error::/u)
  })

  for (const [label, log, full] of [
    ['a file that cannot grow', 'Error: 5149, Severity: 16, State: 3.', true],
    ['a full filegroup', '2026-01-01 spid51 Error: 1105, Severity: 17, State: 2.', true],
    ['a new database without room', 'CREATE FILE encountered operating system error 112(There is not enough space on the disk.)', true],
    ['another failure', 'Error: 1205, Severity: 13, State: 51.', false],
  ]) {
    test(`after a failed run ${label} ${full ? 'is named as a full memory disk' : 'is left to its test'}`, () => {
      const result = lookAtServer(log, true)
      assert.equal(result.status, 0, result.stderr)
      assert.match(result.stdout, /OOMKilled/u)
      assert.equal(result.stdout.includes('::error::SQL Server ran out of room'), full)
    })
  }
})

// Runs the drift step in a temp site under bash -e, the shell GitHub uses for a run step with no shell set.
// The stub checker exits with the given code. A null exit leaves the site without a lock.
function runDrift(checkerExit) {
  const folder = mkdtempSync(join(tmpdir(), 'ciwf-site-ci-'))
  folders.push(folder)
  mkdirSync(join(folder, 'scripts'))
  writeFileSync(join(folder, 'scripts', 'check-site-template.mjs'),
    `console.log('stub checker ran')\nprocess.exit(${checkerExit ?? 0})\n`)
  if (checkerExit !== null) writeFileSync(join(folder, 'site-template.lock.json'), '{}\n')
  return spawnSync('bash', ['-e', '-c', stepScript(workflowPath, 'repo', driftStep)], {
    cwd: folder, encoding: 'utf8', env: { PATH: process.env.PATH },
  })
}

afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true })
})

describe('the repo job fails on template drift', () => {
  test('a site with a lock fails when the checker fails', () => {
    const result = runDrift(1)
    assert.equal(result.status, 1)
    assert.equal(result.stdout, 'stub checker ran\n')
  })

  test('a site with a lock passes when the checker passes', () => {
    const result = runDrift(0)
    assert.equal(result.status, 0)
    assert.equal(result.stdout, 'stub checker ran\n')
  })

  test('a repository with no lock prints one skip line and passes', () => {
    const result = runDrift(null)
    assert.equal(result.status, 0)
    assert.equal(result.stdout, 'Site template drift: no site-template.lock.json, skipping\n')
    assert.equal(result.stderr, '')
  })
})

function runBuild(path, { symlink = false, analytics = 'none' } = {}) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'ciwf-assets-')))
  folders.push(base)
  const folder = join(base, 'checkout')
  mkdirSync(join(folder, 'scripts'), { recursive: true })
  const target = symlink ? join(base, 'outside') : join(folder, path)
  mkdirSync(target, { recursive: true })
  if (symlink) symlinkSync(target, join(folder, path))
  writeFileSync(join(folder, 'scripts/check-assets.mjs'), 'console.log(JSON.stringify(process.argv.slice(2)))\n')
  const npm = join(base, 'npm')
  writeFileSync(npm, '#!/bin/sh\n[ "$*" = "run build" ] || exit 2\nprintf "%s\\n" "${VITE_CLOUDFLARE_ANALYTICS_TOKEN-unset}" > "$BUILD_TOKEN_LOG"\n', { mode: 0o700 })
  const script = stepScript(workflowPath, 'browser', 'Build')
  const result = spawnSync('bash', ['-e', '-c', script], {
    cwd: folder, encoding: 'utf8', env: {
      PATH: `${base}:${process.env.PATH}`, APP_LOCATION: path, ANALYTICS: analytics,
      ANALYTICS_TEST_TOKEN: 'fixture', VITE_CLOUDFLARE_ANALYTICS_TOKEN: 'ambient',
      BUILD_TOKEN_LOG: join(base, 'build-token'),
    },
  })
  return { ...result, folder, buildToken: readFileSync(join(base, 'build-token'), 'utf8').trim() }
}

for (const [analytics, token] of [['none', 'unset'], ['cloudflare', 'fixture']]) {
  test(`the build has the expected token in ${analytics} mode`, () => {
    const result = runBuild('out', { analytics })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.buildToken, token)
  })
}

for (const path of ['out', 'build/client', '-assets', 'built assets']) {
  test(`the asset checker receives an absolute single argument for ${path}`, () => {
    const result = runBuild(path)
    assert.equal(result.status, 0, result.stderr)
    assert.deepEqual(JSON.parse(result.stdout), [join(result.folder, path)])
  })
}

for (const path of ['../outside', '../checkout-sibling/outside', 'linked']) {
  test(`the asset checker refuses a checkout escape through ${path}`, () => {
    const result = runBuild(path, { symlink: path === 'linked' })
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /outside.*checkout/iu)
    assert.equal(result.stdout, '')
  })
}

// Runs one checks step in a temp site under bash -e against a stub npm that records each call. The listed folders
// hold the packages the site has. failPrefix fails every call for that package, failCall fails one exact call.
function runNpmStep(stepName, packages, { failPrefix = null, failCall = null } = {}) {
  const base = mkdtempSync(join(tmpdir(), 'ciwf-npm-step-'))
  folders.push(base)
  const folder = join(base, 'site')
  mkdirSync(folder)
  for (const name of packages) mkdirSync(join(folder, name))
  const calls = join(base, 'calls')
  writeFileSync(join(base, 'npm'), [
    '#!/bin/sh',
    'printf "%s\\n" "$*" >> "$NPM_CALLS"',
    'case " $* " in *" --prefix $NPM_FAIL "*) exit 1 ;; esac',
    '[ "$*" != "$NPM_FAIL_CALL" ] || exit 1',
  ].join('\n') + '\n', { mode: 0o700 })
  const result = spawnSync('bash', ['-e', '-c', stepScript(workflowPath, 'checks', stepName)], {
    cwd: folder,
    encoding: 'utf8',
    env: { PATH: `${base}:${process.env.PATH}`, NPM_CALLS: calls, NPM_FAIL: failPrefix ?? '-', NPM_FAIL_CALL: failCall ?? '-' },
  })
  let lines = []
  try {
    lines = readFileSync(calls, 'utf8').split('\n').filter(Boolean)
  } catch {}
  return { ...result, lines }
}

const runAudit = (packages, failing = null) => runNpmStep("'Test: audit'", packages, { failPrefix: failing })

for (const [packages, expected] of [[['api'], ['ci --prefix api']], [[], []]]) {
  test(`Site build and checks handles API installation ${packages.length ? 'with' : 'without'} an API directory`, () => {
    const result = runNpmStep('Install api', packages)
    assert.equal(result.status, 0, result.stderr)
    assert.deepEqual(result.lines, expected)
  })
}

const audits = (prefix) => [
  `audit --omit=dev --audit-level=high${prefix ? ` --prefix ${prefix}` : ''}`,
  `audit --audit-level=critical${prefix ? ` --prefix ${prefix}` : ''}`,
]

describe('the audit stage covers every package the site has', () => {
  for (const [label, packages, expected] of [
    ['the root alone', [], audits(null)],
    ['the root and the api', ['api'], [...audits(null), ...audits('api')]],
    ['the root, the api and the catalog importer', ['api', 'importer'], [...audits(null), ...audits('api'), ...audits('importer')]],
  ]) {
    test(`audits ${label}`, () => {
      const result = runAudit(packages)
      assert.equal(result.status, 0, result.stderr)
      assert.deepEqual(result.lines, expected)
    })
  }

  test('a failing importer audit fails the stage beside the passing control', () => {
    assert.equal(runAudit(['api', 'importer']).status, 0)
    const result = runAudit(['api', 'importer'], 'importer')
    assert.equal(result.status, 1)
    assert.deepEqual(result.lines, [...audits(null), ...audits('api'), audits('importer')[0]])
  })
})

// Runs the site checks in a temp site with a stub npm that records each call with the token it got. `failing` holds the
// calls that fail. With `helper`, the site has a side-by-side.mjs that records the steps, runs them and answers 3.
function runSiteChecks({ packages = ['api', 'importer'], theme = 'true', chromium = '', scripts = {}, failing = [], helper = false } = {}) {
  const base = folder('site-checks')
  const site = join(base, 'site')
  mkdirSync(join(site, 'scripts'), { recursive: true })
  for (const name of packages) {
    mkdirSync(join(site, name))
    writeFileSync(join(site, name, 'package.json'), '{}')
  }
  writeFileSync(join(site, 'package.json'), JSON.stringify({ type: 'module', scripts: { lint: 'eslint .', typecheck: 'tsc', ...scripts } }))
  if (helper) {
    writeFileSync(join(site, 'scripts/side-by-side.mjs'), `
import { spawnSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
export async function runSteps(steps, options) {
  const told = []
  for (const { run, ...step } of steps) {
    const outcome = await run({
      log: () => {},
      exec: async ({ command, args, env }) => {
        if (spawnSync(command, args, { env: { ...process.env, ...env } }).status !== 0) throw new Error([command, ...args].join(' '))
      },
    }).then(() => 'passed', (error) => error.message)
    told.push({ ...step, outcome })
  }
  writeFileSync(process.env.STEPS, JSON.stringify({ steps: told, options }))
  return 3
}
`)
  }
  const calls = join(base, 'calls')
  writeFileSync(calls, '')
  for (const name of ['npm', 'sh']) {
    writeFileSync(join(base, name), [
      '#!/bin/bash', `printf '%s\\t%s\\n' "${name} $*" "\${VITE_CLOUDFLARE_ANALYTICS_TOKEN-unset}" >> "$CALLS"`,
      `while IFS= read -r call; do [ "$call" != "${name} $*" ] || exit 1; done <<< "$FAILING"`,
    ].join('\n') + '\n', { mode: 0o700 })
  }
  const result = spawnSync('bash', ['-e', '-c', stepScript(workflowPath, 'checks', siteStep)], {
    cwd: site, encoding: 'utf8', env: {
      PATH: `${base}:${process.env.PATH}`, CALLS: calls, FAILING: failing.join('\n'), STEPS: join(base, 'steps'),
      HAS_THEME: theme, ANALYTICS_TEST_TOKEN: 'fixture', CHROMIUM: chromium,
    },
  })
  const lines = readFileSync(calls, 'utf8').split('\n').filter(Boolean).map((line) => line.split('\t'))
  return {
    ...result, calls: lines.map(([call]) => call), tokens: Object.fromEntries(lines),
    ...(existsSync(join(base, 'steps')) ? JSON.parse(readFileSync(join(base, 'steps'), 'utf8')) : {}),
  }
}

const apart = { typegen: 'react-router typegen', prelint: 'react-router typegen', pretypecheck: 'npm run typegen' }
const everyCall = [
  'npm run lint', 'npm run typecheck', 'npm test', 'npm run typecheck --prefix api', 'npm test --prefix api', 'npm run check:theme',
  // Site issue 96: the importer installs with scripts off before its tests run.
  'npm ci --prefix importer --ignore-scripts', 'npm test --prefix importer',
]

describe('the site checks', () => {
  for (const helper of [true, false]) {
    test(`run the whole list ${helper ? 'through' : 'without'} side-by-side.mjs`, () => {
      const result = runSiteChecks({ helper })
      assert.equal(result.status, helper ? 3 : 0, result.stderr)
      assert.deepEqual(result.calls, everyCall)
    })

    test(`a failure ${helper ? 'through' : 'without'} side-by-side.mjs hides no later one`, () => {
      const result = runSiteChecks({ helper, failing: ['npm run lint', 'npm test --prefix api', 'npm test --prefix importer'] })
      assert.notEqual(result.status, 0)
      assert.deepEqual(result.calls, everyCall)
      if (!helper) assert.match(result.stderr, /^Failed: lint and types, api unit, importer\.$/mu)
      else assert.deepEqual(result.steps.filter(({ outcome }) => outcome !== 'passed').map(({ name }) => name), ['lint and types', 'api unit', 'importer'])
    })
  }

  for (const [label, options, missing] of [
    ['without an api', { packages: ['importer'] }, / --prefix api$/u],
    ['without an importer', { packages: ['api'] }, / --prefix importer/u],
    ['without a theme', { theme: 'false' }, /check:theme$/u],
  ]) {
    test(`a site ${label} leaves out that check alone`, () => {
      assert.deepEqual(runSiteChecks(options).calls, everyCall.filter((call) => !missing.test(call)))
    })
  }

  test('only the root unit tests get the analytics token', () => {
    const { tokens } = runSiteChecks()
    assert.deepEqual(Object.entries(tokens).filter(([, token]) => token !== 'unset'), [['npm test', 'fixture']])
  })

  test('a failed importer install runs none of its tests', () => {
    const install = 'npm ci --prefix importer --ignore-scripts'
    const { status, calls } = runSiteChecks({ failing: [install] })
    assert.equal(status, 1)
    assert.deepEqual(calls, everyCall.slice(0, -1))
  })

  test('lint and types run beside each other once the route types are made', () => {
    const { calls, steps } = runSiteChecks({ helper: true, scripts: apart })
    assert.deepEqual(calls.slice(0, 3), ['npm run typegen', 'npm run --ignore-scripts lint', 'npm run --ignore-scripts typecheck'])
    const needs = Object.fromEntries(steps.map((step) => [step.name, step.needs]))
    assert.deepEqual([needs['route types'], needs.lint, needs.types], [undefined, ['route types'], ['route types']])
  })

  // Beside each other they run with --ignore-scripts, which passes over every pre and post script, those of a nested npm run too.
  for (const [label, scripts] of [
    ['a lint that makes the route types itself', { lint: 'react-router typegen && eslint .' }],
    ['a type check that makes the route types itself', { typecheck: 'react-router typegen && tsc' }],
    ['a prelint with a check of its own', { prelint: 'react-router typegen && node scripts/check-x.mjs' }],
    ['a pretypecheck with a check of its own', { pretypecheck: 'npm run typegen && node scripts/check-x.mjs' }],
    ['a postlint', { postlint: 'node scripts/check-x.mjs' }],
    ['a posttypecheck', { posttypecheck: 'node scripts/check-x.mjs' }],
    ['a lint that runs another script', { lint: 'npm run lint:app' }],
    ['no typegen script', { typegen: undefined }],
    ['no prelint', { prelint: undefined }],
  ]) {
    test(`${label} keeps lint and types in turn with all their scripts`, () => {
      const { calls } = runSiteChecks({ helper: true, scripts: { ...apart, ...scripts } })
      assert.deepEqual(calls.slice(0, 2), ['npm run lint', 'npm run typecheck'])
    })
  }

  test('the unit tests of a catalog wait for the system packages', () => {
    const { calls, steps } = runSiteChecks({ helper: true, chromium: '/action/chromium.sh' })
    assert.ok(calls.includes('sh /action/chromium.sh wait'))
    assert.deepEqual(steps.find(({ name }) => name === 'unit').needs, ['browser packages'])
    assert.ok(!runSiteChecks({ helper: true }).steps.some(({ name }) => name === 'browser packages'))
  })

  test('two cores run the large checks one after another', () => {
    const { steps } = runSiteChecks({ helper: true, scripts: apart })
    const small = steps.filter(({ leastCores }) => leastCores !== 2).map(({ name }) => name)
    assert.deepEqual(small, ['route types', 'theme'])
  })
})
