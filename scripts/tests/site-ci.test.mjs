// Checks site-ci.yml hardening and the wiring from the selection and the validated config to each job and action.
// The run steps with logic of their own are run for real against stubs.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { actionEntries, jobBlock, jobCondition, jobSteps, stepBlock, stepCondition, stepScript } from './workflow-steps.mjs'

const workflowPath = fileURLToPath(new URL('../../.github/workflows/site-ci.yml', import.meta.url))
const workflow = () => readFileSync(workflowPath, 'utf8')
const job = (id) => jobBlock(workflowPath, id)
const step = (jobId, name) => stepBlock(workflowPath, jobId, name)
const jobIds = ['scope', 'site']
const driftStep = "'Test: site template drift'"
const ownAction = /^ +(?:- )?uses: APKiwiOrg\/ci-workflows\/\.github\/actions\/([\w-]+)@([a-f0-9]{40}) # ci-workflows \1$/u
const actionFile = (name) => fileURLToPath(new URL(`../../.github/actions/${name}/action.yml`, import.meta.url))
const folders = []

// Each step of a job by its name, or by the action of an unnamed one.
const stepNames = (id) => jobSteps(workflowPath, id).map((source) => {
  const name = /^(?: {8})?name: (.+)$/mu.exec(source)?.[1]
  return name ?? /uses: (actions\/[\w-]+|[\w./-]+?)@/u.exec(source)?.[1]
})
// The steps of a job that call an action of this repository, with what they pass to it.
const ownSteps = () => jobIds.flatMap((id) => jobSteps(workflowPath, id)).flatMap((source) => {
  const name = /\/\.github\/actions\/([\w-]+)@/u.exec(source)?.[1]
  if (!name) return []
  const passed = source.split(/^ {8}with:\n/mu)[1]?.match(/^ {10}[\w-]+: .*$/gmu) ?? []
  return [{ name, id: /^(?: {8})?id: ([\w-]+)$/mu.exec(source)?.[1], with: Object.fromEntries(passed.map((line) => line.trim().split(/: (.*)/u))) }]
})

function scratch(prefix) {
  const path = realpathSync(mkdtempSync(join(tmpdir(), `ciwf-${prefix}-`)))
  folders.push(path)
  return path
}

afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true })
})

describe('every job is hardened', () => {
  test('every checkout sets persist-credentials false', () => {
    const checkouts = workflow().match(/uses: actions\/checkout@.+\n(?: {8,}.+\n)*/gu) ?? []
    assert.equal(checkouts.length, jobIds.length)
    for (const checkout of checkouts) assert.match(checkout, /^ {10}persist-credentials: false$/mu)
  })

  test('every uses is pinned to a full sha', () => {
    const uses = workflow().match(/^ *(?:- )?uses: .+$/gmu) ?? []
    assert.ok(uses.length > 0)
    for (const line of uses) {
      if (line.includes('uses: APKiwiOrg/ci-workflows/')) assert.match(line, ownAction)
      else assert.match(line, /uses: [\w.-]+\/[\w./-]+@[a-f0-9]{40} # v[\d.]+$/u)
    }
  })

  test('every action of this repository is pinned at one and the same commit', () => {
    const pins = (workflow().match(/^ *(?:- )?uses: APKiwiOrg\/.+$/gmu) ?? []).map((line) => ownAction.exec(line))
    assert.deepEqual([...new Set(pins.map((pin) => pin[1]))].sort(),
      ['ci-chromium', 'ci-scope', 'ci-secret-scan', 'ci-tested-tree', 'site-checks', 'site-config', 'site-sql'])
    assert.equal(new Set(pins.map((pin) => pin[2])).size, 1)
  })

  test('the Scope job reads the light class and the test job the heavy class, each with its hosted fallback', () => {
    assert.match(job('scope'), /^ {4}runs-on: \$\{\{ vars\.CI_RUNNER_LIGHT \|\| 'ubuntu-slim' \}\}$/mu)
    assert.match(job('site'), /^ {4}runs-on: \$\{\{ vars\.CI_RUNNER_HEAVY \|\| 'ubuntu-26\.04' \}\}$/mu)
  })

  test('every job has a time limit, a read-only token and no more than it needs', () => {
    assert.match(workflow(), /^permissions: \{\}$/mu)
    assert.deepEqual(workflow().split('\njobs:\n')[1].match(/^ {2}[\w-]+:$/gmu).map((line) => line.trim()), jobIds.map((id) => `${id}:`))
    for (const id of jobIds) {
      const permissions = job(id).match(/^ {4}permissions:\n((?: {6}.+\n)+)/mu)?.[1]
      assert.equal(permissions, id === 'scope' ? '      actions: read\n      contents: read\n' : '      contents: read\n', id)
      assert.ok(Number(job(id).match(/^ {4}timeout-minutes: (\d+)$/mu)?.[1]) >= 5, id)
    }
    assert.doesNotMatch(workflow(), /secrets\./u)
  })

  test('no run line interpolates an expression', () => {
    assert.doesNotMatch(workflow(), /^ *(?:- )?run: .*\$\{\{/mu)
    const blocks = workflow().match(/run: \|\n(?: {10,}.*\n|\n)+/gu) ?? []
    assert.ok(blocks.length > 0)
    for (const block of blocks) assert.doesNotMatch(block, /\$\{\{/u)
  })
})

describe('the inputs and outputs are wired', () => {
  test('operational inputs stay available beside scope inputs', () => {
    const inputs = workflow().split('    inputs:\n')[1].split('    outputs:\n')[0]
    assert.deepEqual(inputs.match(/^ {6}[a-z-]+:/gmu)?.map((line) => line.trim()), [
      'select:', 'node-version-file:', 'analytics-test-token:', 'bicep-file:', 'full:', 'segments:',
    ])
    // The config names its Node version itself, so the Scope job follows .nvmrc.
    assert.match(job('site'), /^ {10}node-version-file: \$\{\{ inputs\.node-version-file \}\}$/mu)
    assert.match(job('scope'), /^ {10}node-version-file: \.nvmrc$/mu)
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
      'has-accounts': '${{ jobs.scope.outputs.has-accounts }}',
      full: '${{ jobs.scope.outputs.full }}',
      'display-segments': '${{ jobs.scope.outputs.display-segments }}',
      reason: '${{ jobs.scope.outputs.reason }}',
    })
  })

  test('every output that is read is one the job or the action declares', () => {
    const declared = [...job('scope').split(/^ {4}steps:\n/mu)[0].matchAll(/^ {6}([\w-]+): \$\{\{ steps\./gmu)].map(([, name]) => name)
    const read = [...workflow().matchAll(/(?:needs|jobs)\.scope\.outputs\.([\w-]+)/gu)].map(([, name]) => name)
    assert.ok(read.length > 0)
    for (const name of read) assert.ok(declared.includes(name), name)
    const byId = Object.fromEntries(ownSteps().filter(({ id }) => id).map(({ id, name }) => [id, name]))
    const stepReads = [...workflow().matchAll(/steps\.([\w-]+)\.outputs\.([\w-]+)/gu)].filter(([, id]) => id !== 'selection')
    assert.ok(stepReads.length > 0)
    for (const [, id, output] of stepReads) {
      assert.ok(byId[id], `${id} is a step with an action of this repository`)
      assert.ok(Object.hasOwn(actionEntries(actionFile(byId[id]), 'outputs'), output), `${byId[id]} has no output ${output}`)
    }
  })

  test('every input passed to an action of this repository is one it declares', () => {
    const steps = ownSteps()
    assert.ok(steps.some((item) => Object.keys(item.with).length > 0))
    for (const item of steps) {
      for (const name of Object.keys(item.with)) assert.ok(Object.hasOwn(actionEntries(actionFile(item.name), 'inputs'), name), `${item.name} ${name}`)
    }
  })

  test('the site checks get the stages of their part, the config and the earlier steps', () => {
    assert.deepEqual(ownSteps().find((item) => item.name === 'site-checks' && item.id === 'checks').with, {
      stages: '${{ toJSON(matrix.stages) }}',
      built: "${{ steps.fonts.outcome == 'success' }}",
      'has-theme': '${{ needs.scope.outputs.has-theme }}',
      'has-catalog': '${{ needs.scope.outputs.has-catalog }}',
      'analytics-token': "${{ needs.scope.outputs.analytics == 'cloudflare' && inputs.analytics-test-token || '' }}",
      'bicep-file': '${{ inputs.bicep-file }}',
      'infra-params': '${{ needs.scope.outputs.infra-params }}',
      chromium: '${{ steps.chromium.outputs.script }}',
      sql: '${{ steps.sql.outputs.script }}',
      'sql-connection': '${{ steps.sql.outputs.connection }}',
    })
    // Only the fixture token of a cloudflare site, and never for the whole workflow.
    assert.doesNotMatch(workflow(), /^env:/mu)
  })

  for (const [name, expression] of [
    ['ANALYTICS', 'needs.scope.outputs.analytics'],
    ['ANALYTICS_TEST_TOKEN', 'inputs.analytics-test-token'],
    ['APP_LOCATION', 'needs.scope.outputs.app-location'],
  ]) {
    test('Build wires ' + name + ' to the expected source', () => {
      assert.ok(step('site', 'Build').includes(`\n          ${name}: \${{ ${expression} }}\n`))
    })
  }
})

describe('the Scope job runs the checks of seconds', () => {
  test('checks the runners, reads the config, chooses, and then checks the whole tree', () => {
    assert.match(job('scope'), /^ {4}name: Scope$/mu)
    assert.doesNotMatch(job('scope'), /^ {4}(?:needs|if):/mu)
    assert.deepEqual(stepNames('scope'), [
      'Check runners', 'actions/checkout', 'APKiwiOrg/ci-workflows/.github/actions/ci-scope',
      'APKiwiOrg/ci-workflows/.github/actions/ci-tested-tree', 'actions/setup-node', "'Test: config'", 'Validate selection',
      "'Test: dashes'", "'Test: prose'", "'Test: scratch docs'", "'Test: agent instruction budget'", driftStep, "'Test: secrets'", "'Test: audit'",
    ])
    assert.doesNotMatch(job('scope'), /npm ci|\bdocker\b|actions\/site-sql/u)
  })

  const treeChecks = ["'Test: dashes'", "'Test: prose'", "'Test: scratch docs'", "'Test: agent instruction budget'", driftStep, "'Test: secrets'"]

  for (const name of treeChecks) {
    test(`${name} runs on every checkout, also after another check failed`, () => {
      const runs = (checkout, cancelled = false) => stepCondition(workflowPath, 'scope', name, { steps: { checkout: { outcome: checkout } }, cancelled: () => cancelled })
      assert.equal(runs('success'), true)
      assert.equal(runs('failure'), false)
      assert.equal(runs('success', true), false)
      assert.match(job('scope'), /^ {6}- id: checkout\n {8}uses: actions\/checkout@/mu)
    })
  }

  for (const [name, script] of [
    ["'Test: dashes'", 'check-dashes.sh'], ["'Test: prose'", 'check-prose.sh'], ["'Test: scratch docs'", 'check-scratch.sh'],
    ["'Test: agent instruction budget'", 'check-agent-instructions.sh'],
  ]) {
    test(`${name} checks the whole tree with ${script}`, () => {
      assert.ok(step('scope', name).includes(`\n        run: sh scripts/${script} --tree\n`))
    })
  }

  test('the secret scan reads the full history through the pinned shared action', () => {
    assert.match(job('scope'), /^ {10}fetch-depth: 0$/mu)
    assert.match(step('scope', "'Test: secrets'"), /\/actions\/ci-secret-scan@[a-f0-9]{40}/u)
    assert.doesNotMatch(step('scope', "'Test: secrets'"), /run:/u)
  })

  test('audits the dependencies only for a night that reuses a pass', () => {
    const runs = (value) => stepCondition(workflowPath, 'scope', "'Test: audit'",
      { steps: { selection: { outputs: { 'audit-only': value } } }, cancelled: () => false })
    assert.equal(runs('true'), true)
    assert.equal(runs('false'), false)
    assert.match(step('scope', "'Test: audit'"), /^ {10}stages: '\["audit"\]'$/mu)
  })

  test('the instruction checks run for every PR and only main pushes', () => {
    const source = readFileSync(new URL('../../.github/workflows/agent-instructions.yml', import.meta.url), 'utf8')
    const triggers = source.match(/^on:\n([\s\S]*?)^concurrency:/mu)?.[1].trimEnd()
    assert.equal(triggers, '  push:\n    branches: [main]\n  pull_request:')
    assert.match(source, /cancel-in-progress: \$\{\{ github\.event_name == 'pull_request' \}\}/u)
  })
})

describe('the parts of the selection decide what the test job does', () => {
  const starts = (parts) => jobCondition(workflowPath, 'site', { needs: { scope: { outputs: { parts } } } })

  test('one job runs for each part, and each to its end', () => {
    assert.match(job('site'), /^ {4}name: 'Test: \$\{\{ matrix\.part \}\}'$/mu)
    assert.match(job('site'), /^ {4}needs: scope$/mu)
    assert.match(job('site'), /^ {4}strategy:\n {6}fail-fast: false\n {6}matrix:\n {8}include: \$\{\{ fromJSON\(needs\.scope\.outputs\.parts\) \}\}$/mu)
  })

  test('no part starts no job, and a selection that went missing never reads as nothing to test', () => {
    assert.equal(starts('[]'), false)
    assert.equal(starts('[{"part":"sql"}]'), true)
    // The job starts and then fails on the matrix.
    assert.equal(starts(''), true)
  })

  test('builds once and installs each package once, in this order', () => {
    assert.deepEqual(stepNames('site'), [
      'actions/checkout', 'Start SQL Server and Azurite', 'Set up Node', 'npm install policy', 'Install', 'Install Chromium',
      'Install api', 'Build', 'Wait for the system packages', 'Site checks', 'Keep the output of failed browser tests',
    ])
    assert.equal(job('site').match(/\bnpm ci(?! --prefix)\b/gu)?.length, 1, 'one root install')
    assert.equal(job('site').match(/\bnpm ci --prefix api\b/gu)?.length, 1, 'one API install')
    assert.equal(workflow().match(/\bnpm run build\b/gu)?.length, 1, 'one frontend build')
    assert.doesNotMatch(workflow(), /test:e2e|test:sql|\bdocker\b|^ {4}services:|AccountKey|Eby8vdM02|--shard/mu)
    assert.match(step('site', 'npm install policy'), /^ {8}run: node scripts\/check-npm-policy\.mjs$/mu)
    assert.match(step('site', 'Install'), /^ {8}run: npm ci$/mu)
  })

  for (const [name, flag] of [
    ['Start SQL Server and Azurite', 'sql'], ['Install', 'packages'], ['Install Chromium', 'chromium'],
    ['Build', 'browser'], ['Wait for the system packages', 'browser'],
  ]) {
    test(`${name} runs exactly for a part with ${flag}, and not after a failed step`, () => {
      for (const value of [true, false]) assert.equal(stepCondition(workflowPath, 'site', name, { matrix: { [flag]: value } }), value)
      assert.doesNotMatch(step('site', name), /always\(|failure\(|cancelled\(|continue-on-error/u)
    })
  }

  test('the fonts are waited for before anything measures a page', () => {
    assert.match(step('site', 'Wait for the system packages'), /^ {10}CHROMIUM: \$\{\{ steps\.chromium\.outputs\.script \}\}\n {8}run: sh "\$CHROMIUM" wait$/mu)
    assert.match(step('site', 'Wait for the system packages'), /^ {8}id: fonts$/mu)
    assert.match(step('site', 'Install Chromium'), /^ {8}id: chromium$/mu)
    assert.match(step('site', 'Start SQL Server and Azurite'), /^ {8}id: sql$/mu)
  })

  test('the checks run after a failed build, but not without the api install', () => {
    const runs = (outcome, cancelled = false) => stepCondition(workflowPath, 'site', 'Site checks',
      { steps: { 'install-api': { outcome } }, cancelled: () => cancelled })
    assert.equal(runs('success'), true)
    assert.equal(runs('skipped'), false)
    assert.equal(runs('failure'), false)
    assert.equal(runs('success', true), false)
    assert.match(step('site', 'Install api'), /^ {8}id: install-api$/mu)
  })

  test('failed browser tests keep their output for a week', () => {
    const runs = (browser, outcome, cancelled = false) => stepCondition(workflowPath, 'site', 'Keep the output of failed browser tests',
      { matrix: { browser }, steps: { checks: { outcome } }, cancelled: () => cancelled })
    assert.equal(runs(true, 'failure'), true)
    assert.equal(runs(true, 'success'), false)
    assert.equal(runs(false, 'failure'), false)
    assert.equal(runs(true, 'failure', true), false)
    assert.match(step('site', 'Site checks'), /^ {8}id: checks$/mu)
    const upload = step('site', 'Keep the output of failed browser tests')
    assert.match(upload, /^ {10}path: test-results\/$/mu)
    assert.match(upload, /^ {10}retention-days: 7$/mu)
    assert.match(upload, /^ {10}if-no-files-found: ignore$/mu)
    // A second attempt would clash with the name of the first.
    assert.match(upload, /^ {10}name: browser-tests-\$\{\{ github\.run_attempt \}\}$/mu)
  })

  for (const [label, hasApi, want] of [['with', true, ['ci --prefix api']], ['without', false, []]]) {
    test(`Install api handles a site ${label} an API directory`, () => {
      const folder = scratch('install-api')
      if (hasApi) mkdirSync(join(folder, 'api'))
      writeFileSync(join(folder, 'calls'), '')
      writeFileSync(join(folder, 'npm'), '#!/bin/sh\nprintf "%s\\n" "$*" >> calls\n', { mode: 0o700 })
      const result = spawnSync('bash', ['-e', '-c', stepScript(workflowPath, 'site', 'Install api')], {
        cwd: folder, encoding: 'utf8', env: { PATH: `${folder}:${process.env.PATH}` },
      })
      assert.equal(result.status, 0, result.stderr)
      assert.deepEqual(readFileSync(join(folder, 'calls'), 'utf8').split('\n').filter(Boolean), want)
    })
  }
})

// Runs the drift step in a temp site under bash -e, the shell GitHub uses for a run step with no shell set.
// The stub checker exits with the given code. A null exit leaves the site without a lock.
function runDrift(checkerExit) {
  const folder = scratch('site-ci')
  mkdirSync(join(folder, 'scripts'))
  writeFileSync(join(folder, 'scripts', 'check-site-template.mjs'),
    `console.log('stub checker ran')\nprocess.exit(${checkerExit ?? 0})\n`)
  if (checkerExit !== null) writeFileSync(join(folder, 'site-template.lock.json'), '{}\n')
  return spawnSync('bash', ['-e', '-c', stepScript(workflowPath, 'scope', driftStep)], {
    cwd: folder, encoding: 'utf8', env: { PATH: process.env.PATH },
  })
}

describe('the Scope job fails on template drift', () => {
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
  const base = scratch('assets')
  const folder = join(base, 'checkout')
  mkdirSync(join(folder, 'scripts'), { recursive: true })
  const target = symlink ? join(base, 'outside') : join(folder, path)
  mkdirSync(target, { recursive: true })
  if (symlink) symlinkSync(target, join(folder, path))
  writeFileSync(join(folder, 'scripts/check-assets.mjs'), 'console.log(JSON.stringify(process.argv.slice(2)))\n')
  const npm = join(base, 'npm')
  writeFileSync(npm, '#!/bin/sh\n[ "$*" = "run build" ] || exit 2\nprintf "%s\\n" "${VITE_CLOUDFLARE_ANALYTICS_TOKEN-unset}" > "$BUILD_TOKEN_LOG"\n', { mode: 0o700 })
  const script = stepScript(workflowPath, 'site', 'Build')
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
