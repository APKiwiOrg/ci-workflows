// Checks the hardening of the site-ci action, the wiring between its steps, and which of them run after each selection and
// failure. The run steps with logic of their own are run for real against stubs.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { selectRun } from '../../.github/actions/site-ci/select.mjs'
import { actionEntries, actionSteps, evaluate } from './workflow-steps.mjs'

const actionFile = (name) => fileURLToPath(new URL(`../../.github/actions/${name}/action.yml`, import.meta.url))
const source = readFileSync(actionFile('site-ci'), 'utf8')
const steps = actionSteps(actionFile('site-ci'))
const step = (id) => {
  const found = steps.filter((item) => item.id === id)
  assert.equal(found.length, 1, id)
  return found[0]
}
const ownName = (item) => /^APKiwiOrg\/ci-workflows\/\.github\/actions\/([\w-]+)@/u.exec(item.uses ?? '')?.[1]
const treeChecks = ['dashes', 'prose', 'scratch', 'instructions', 'drift', 'secrets']
const folders = []

function scratch(prefix) {
  const path = realpathSync(mkdtempSync(join(tmpdir(), `ciwf-${prefix}-`)))
  folders.push(path)
  return path
}

afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true })
})

describe('the action is hardened', () => {
  test('the checkout keeps no credentials and has the whole history for the secret scan', () => {
    assert.equal(source.match(/uses: actions\/checkout@/gu).length, 1)
    assert.deepEqual(step('checkout').with, { 'fetch-depth': '0', 'persist-credentials': 'false' })
  })

  test('every uses is pinned to a full sha, and those of this repository to one and the same commit', () => {
    for (const { uses } of steps.filter((item) => item.uses)) assert.match(uses, /^[\w.-]+\/[\w./-]+@[a-f0-9]{40} # (?:v[\d.]+|ci-workflows [\w-]+)$/u)
    const own = steps.filter(ownName)
    assert.deepEqual([...new Set(own.map(ownName))].sort(),
      ['ci-chromium', 'ci-finish', 'ci-scope', 'ci-secret-scan', 'ci-tested-tree', 'site-checks', 'site-config', 'site-sql'])
    assert.equal(new Set(own.map(({ uses }) => uses.split(/[@ ]/u)[1])).size, 1)
  })

  test('no run line interpolates an expression and no secret is read', () => {
    const scripts = steps.filter(({ run }) => run)
    assert.ok(scripts.length > 0)
    for (const { id, run } of scripts) assert.doesNotMatch(run, /\$\{\{/u, id)
    assert.doesNotMatch(source, /secrets\.|always\(\) \|\||continue-on-error|npm ci --ignore/u)
  })

  test('a caller gives the runner of its job, since an action cannot read variables', () => {
    const inputs = actionEntries(actionFile('site-ci'), 'inputs')
    assert.deepEqual(Object.keys(inputs), ['runner', 'title'])
    assert.match(inputs.runner, /^ {4}required: true$/mu)
    assert.match(inputs.title, /^ {4}required: false\n {4}default: ''$/mu)
    assert.doesNotMatch(source, /\bvars\.(?!CI_RUNNER_HEAVY`)/u)
  })
})

describe('the steps are wired', () => {
  // The verdict reads the steps by id, and the jobs API lists none of them.
  test('every step has an id of its own', () => {
    assert.ok(steps.every(({ id }) => id), steps.filter(({ id }) => !id).map(({ text }) => text).join('\n'))
    assert.equal(new Set(steps.map(({ id }) => id)).size, steps.length)
  })

  test('every output that is read is one that the step declares', () => {
    const reads = [...source.matchAll(/steps\.([\w-]+)\.outputs\.([\w-]+)/gu)]
    assert.ok(reads.length > 0)
    const selected = Object.keys(selectRun({ event: 'pull_request', scope: { full: 'true', segments: '[]', reason: 'x', changed: '1' }, tested: {}, accounts: true }))
    for (const [, id, output] of reads) {
      const names = id === 'selection' ? selected : Object.keys(actionEntries(actionFile(ownName(step(id))), 'outputs'))
      assert.ok(names.includes(output), `${id} has no output ${output}`)
    }
  })

  test('every input passed to an action of this repository is one it declares', () => {
    for (const item of steps.filter(ownName)) {
      const declared = Object.keys(actionEntries(actionFile(ownName(item)), 'inputs'))
      for (const name of Object.keys(item.with)) assert.ok(declared.includes(name), `${item.id} ${name}`)
    }
  })

  test('the site checks get the selection, the config and the earlier steps', () => {
    assert.deepEqual(step('checks').with, {
      stages: '${{ steps.selection.outputs.stages }}',
      'template-checks': '${{ steps.selection.outputs.template-checks }}',
      built: "${{ steps.build.outcome == 'success' }}",
      'has-theme': '${{ steps.config.outputs.has-theme }}',
      'has-catalog': '${{ steps.config.outputs.has-catalog }}',
      'analytics-token': "${{ steps.config.outputs.analytics == 'cloudflare' && '00000000000000000000000000000000' || '' }}",
      'infra-params': '${{ steps.config.outputs.infra-params }}',
      chromium: '${{ steps.chromium.outputs.script }}',
      sql: '${{ steps.sql.outputs.script }}',
      'sql-connection': '${{ steps.sql.outputs.connection }}',
    })
    assert.deepEqual(step('build').env, {
      ANALYTICS: '${{ steps.config.outputs.analytics }}', ANALYTICS_TEST_TOKEN: '00000000000000000000000000000000',
      APP_LOCATION: '${{ steps.config.outputs.app-location }}',
    })
  })

  test('a run of the CI workflow or of the nightly one counts as a full pass', () => {
    assert.deepEqual(step('tested').with, { workflow: '.github/workflows/ci.yml .github/workflows/ci-nightly.yml' })
  })

  test('the verdict counts every step and gets the selection', () => {
    assert.deepEqual(steps.at(-1).id, 'verdict')
    assert.equal(ownName(step('verdict')), 'ci-finish')
    const { 'allow-skipped': partial, 'allow-skipped-always': always, ...inputs } = step('verdict').with
    assert.deepEqual(inputs, {
      needs: '{}', steps: '${{ toJSON(steps) }}', full: '${{ steps.selection.outputs.full }}', segments: '${{ steps.selection.outputs.stages }}',
      'scope-reason': '${{ steps.selection.outputs.reason }}', title: '${{ inputs.title }}',
    })
    for (const id of `${partial} ${always}`.split(' ')) step(id)
  })

  test('the runner is checked first, and nothing is installed before the checks of seconds', () => {
    assert.deepEqual(steps.map(({ id }) => id), [
      'runners', 'checkout', 'scope', 'tested', 'node', 'config', 'selection', 'sql', ...treeChecks,
      'npm-cache', 'npm-policy', 'install', 'chromium', 'build', 'checks', 'browser-output', 'verdict',
    ])
    assert.equal(source.match(/\bnpm run build\b/gu).length, 1)
    assert.doesNotMatch(source, /test:e2e|test:sql|\bdocker\b|AccountKey|Eby8vdM02/u)
  })

  for (const [id, script] of [
    ['dashes', 'check-dashes.sh'], ['prose', 'check-prose.sh'], ['scratch', 'check-scratch.sh'], ['instructions', 'check-agent-instructions.sh'],
  ]) {
    test(`${script} checks the whole tree`, () => assert.equal(step(id).run, `sh scripts/${script} --tree`))
  }

  test('failed browser tests keep their output for a week, those of a generated site too', () => {
    const { text, with: inputs } = step('browser-output')
    assert.match(text, /^ {8}path: \|\n {10}test-results\/\n {10}\$\{\{ runner\.temp \}\}\/new-sites\/\*\/site\/test-results\/$/mu)
    // A second attempt would clash with the name of the first.
    assert.deepEqual(inputs, { name: 'browser-tests-${{ github.run_attempt }}', 'retention-days': '7', 'if-no-files-found': 'ignore' })
  })

  test('the instruction check waits for Node setup in the caller', () => {
    assert.match(step('node').uses, /^actions\/setup-node@/u)
    assert.equal(step('node').with['node-version-file'], '.nvmrc')
    assert.equal(step('node').if, undefined)
    const { ran } = follow({ failing: ['node'] })
    assert.ok(!ran.includes('instructions'))
    assert.ok(ran.includes('dashes'))
    assert.equal(ran.at(-1), 'verdict')
  })

  test('the instruction checks of this repository run for every PR and only main pushes', () => {
    const own = readFileSync(new URL('../../.github/workflows/agent-instructions.yml', import.meta.url), 'utf8')
    assert.equal(own.match(/^on:\n([\s\S]*?)^concurrency:/mu)?.[1].trimEnd(), '  push:\n    branches: [main]\n  pull_request:')
    assert.match(own, /uses: actions\/setup-node@[^\n]+\n        with:\n          node-version: '22'\n      - run: sh scripts\/check-agent-instructions\.sh --tree/u)
    assert.match(own, /cancel-in-progress: \$\{\{ github\.event_name == 'pull_request' \}\}/u)
  })
})

const scopes = {
  full: { full: 'true', segments: '["infra","site","sql"]', reason: 'Full run', changed: '3' },
  site: { full: 'false', segments: '["site"]', reason: 'One file', changed: '1' },
  sql: { full: 'false', segments: '["sql"]', reason: 'One file', changed: '1' },
  infra: { full: 'false', segments: '["infra"]', reason: 'One file', changed: '1' },
  docs: { full: 'false', segments: '[]', reason: 'One file', changed: '1' },
}
const passed = { reuse: 'true', reason: 'Run 41 passed', runUrl: 'https://github.com/o/r/actions/runs/41' }

/** The outcome of every step of a run, as GitHub starts them: without a status function a condition also needs every step before it. */
function follow({ event = 'pull_request', scope = scopes.full, tested = {}, accounts = true, ownChecks, failing = [], cancelledAfter } = {}) {
  const selected = Object.fromEntries(Object.entries(selectRun({ event, scope, tested, accounts, ownChecks }))
    .map(([name, value]) => [name, typeof value === 'string' ? value : JSON.stringify(value)]))
  const seen = {}
  let cancelled = false
  for (const { id, if: condition = 'success()' } of steps) {
    const good = Object.values(seen).every(({ outcome }) => outcome !== 'failure')
    const holds = evaluate(condition, {
      steps: { ...Object.fromEntries(steps.map((item) => [item.id, { outputs: {} }])), ...seen }, github: { event_name: event },
      success: () => good && !cancelled, always: () => true, cancelled: () => cancelled,
    })
    const runs = Boolean(holds) && (/\b(?:success|always|cancelled)\(/u.test(condition) || (good && !cancelled))
    const outcome = runs ? (failing.includes(id) ? 'failure' : 'success') : 'skipped'
    seen[id] = { outcome, outputs: id === 'selection' && outcome === 'success' ? selected : {} }
    if (id === cancelledAfter) cancelled = true
  }
  return { selected, ran: steps.map(({ id }) => id).filter((id) => seen[id].outcome !== 'skipped') }
}

const early = ['runners', 'checkout', 'scope', 'node', 'config', 'selection']
const packages = ['npm-cache', 'npm-policy', 'install']
const browser = ['chromium', 'build']
const template = (checks, needs = []) => () => ({ checks, needs })

describe('each selection runs what it needs', () => {
  for (const [label, options, expected] of [
    ['a full run', {}, [...early, 'sql', ...treeChecks, ...packages, ...browser, 'checks', 'verdict']],
    ['a full run without accounts', { accounts: false }, [...early, ...treeChecks, ...packages, ...browser, 'checks', 'verdict']],
    ['a site change', { scope: scopes.site }, [...early, ...treeChecks, ...packages, ...browser, 'checks', 'verdict']],
    ['an SQL change', { scope: scopes.sql }, [...early, 'sql', ...treeChecks, ...packages, 'checks', 'verdict']],
    ['an infrastructure change', { scope: scopes.infra }, [...early, ...treeChecks, 'checks', 'verdict']],
    ['a change that needs no test', { scope: scopes.docs }, [...early, ...treeChecks, 'verdict']],
    ['a docs change of the template', { scope: scopes.docs, ownChecks: template(['files']) }, [...early, ...treeChecks, ...packages, 'checks', 'verdict']],
    ['an SQL change of the template', { scope: scopes.sql, ownChecks: template(['new sites'], ['api', 'build']) },
      [...early, 'sql', ...treeChecks, ...packages, ...browser, 'checks', 'verdict']],
    ['a merge of a tree that passed', { event: 'push', tested: passed }, [...early.toSpliced(3, 0, 'tested'), ...treeChecks, 'verdict']],
    ['a night of a tree that passed', { event: 'schedule', tested: passed }, [...early.toSpliced(3, 0, 'tested'), ...treeChecks, 'checks', 'verdict']],
    ['a merge of a tree that did not pass', { event: 'push' }, [...early.toSpliced(3, 0, 'tested'), 'sql', ...treeChecks, ...packages, ...browser, 'checks', 'verdict']],
  ]) {
    test(label, () => {
      const { selected, ran } = follow(options)
      assert.deepEqual(ran, expected)
      // The verdict passes only when it excuses every step that was left out, and on a full run nothing that tests may be.
      const lists = selected.full === 'true' ? ['allow-skipped-always'] : ['allow-skipped', 'allow-skipped-always']
      const excused = lists.flatMap((name) => step('verdict').with[name].split(' '))
      assert.deepEqual(steps.map(({ id }) => id).filter((id) => !ran.includes(id) && !excused.includes(id)), [])
    })
  }

  test('a full run may leave out only what a complete run can lack', () => {
    assert.deepEqual(step('verdict').with['allow-skipped-always'].split(' '), ['tested', 'sql', 'browser-output'])
  })
})

describe('a failure hides nothing and passes nothing', () => {
  for (const id of [...treeChecks]) {
    test(`after ${id} fails the other checks of the tree still run, and nothing is installed`, () => {
      const { ran } = follow({ failing: [id] })
      for (const other of treeChecks) assert.ok(ran.includes(other), other)
      for (const other of [...packages, ...browser]) assert.ok(!ran.includes(other), other)
      assert.equal(ran.at(-1), 'verdict')
    })
  }

  test('without a checkout no check of the tree runs, and the verdict still does', () => {
    assert.deepEqual(follow({ failing: ['checkout'] }).ran, ['runners', 'checkout', 'verdict'])
  })

  test('a refused runner starts nothing but the verdict', () => {
    assert.deepEqual(follow({ failing: ['runners'] }).ran, ['runners', 'verdict'])
  })

  test('a failed build leaves the other checks to run, and tells them that there is none', () => {
    assert.ok(follow({ failing: ['build'] }).ran.includes('checks'))
  })

  for (const id of ['npm-policy', 'install', 'selection']) {
    test(`a failed ${id} starts no site check`, () => assert.ok(!follow({ failing: [id] }).ran.includes('checks')))
  }

  test('the output of the browser tests is kept only when the checks failed', () => {
    assert.ok(follow({ failing: ['checks'] }).ran.includes('browser-output'))
    assert.ok(!follow({ failing: ['build'] }).ran.includes('browser-output'))
  })

  // Each of these steps leaves a run in which every condition but the cancellation still holds.
  for (const id of ['selection', 'dashes', 'build', 'checks']) {
    test(`a run that is cancelled after ${id} starts nothing more but the verdict`, () => {
      const { ran } = follow({ cancelledAfter: id, failing: id === 'checks' ? ['checks'] : [] })
      assert.deepEqual(ran.slice(ran.indexOf(id) + 1), ['verdict'])
    })
  }
})

describe('the packages', () => {
  for (const [label, { site, api, folder = true, failing = '' }, status, calls] of [
    ['of the site and the api install beside each other', { site: 'true', api: 'true' }, 0, ['ci', 'ci --prefix api']],
    ['of the api alone serve the SQL tests', { site: 'false', api: 'true' }, 0, ['ci --prefix api']],
    ['of a site without an api folder are its own', { site: 'true', api: 'true', folder: false }, 0, ['ci']],
    ['of the site alone serve the checks of a docs change', { site: 'true', api: 'false' }, 0, ['ci']],
    ['fail when those of the api do', { site: 'true', api: 'true', failing: 'ci --prefix api' }, 1, ['ci', 'ci --prefix api']],
    ['fail when those of the site do', { site: 'true', api: 'false', failing: 'ci' }, 1, ['ci']],
  ]) {
    test(label, () => {
      const root = scratch('install')
      if (folder) mkdirSync(join(root, 'api'))
      writeFileSync(join(root, 'calls'), '')
      writeFileSync(join(root, 'npm'), '#!/bin/sh\nprintf "%s\\n" "$*" >> calls\n[ "$*" != "$FAILING" ]\n', { mode: 0o700 })
      const result = spawnSync('bash', ['-e', '-c', step('install').run], {
        cwd: root, encoding: 'utf8', env: { PATH: `${root}:${process.env.PATH}`, SITE: site, API: api, FAILING: failing },
      })
      assert.equal(result.status, status, result.stderr)
      assert.deepEqual(readFileSync(join(root, 'calls'), 'utf8').split('\n').filter(Boolean).sort(), calls)
    })
  }

  test('are chosen by the selection', () => {
    assert.deepEqual(step('install').env, { SITE: '${{ steps.selection.outputs.site }}', API: '${{ steps.selection.outputs.api }}' })
    assert.equal(step('npm-policy').run, 'node scripts/check-npm-policy.mjs')
  })
})

// Runs the drift step in a temp site under bash -e, the shell of the step. The stub checker exits with the given code. A null
// exit leaves the site without a lock.
function runDrift(checkerExit) {
  const folder = scratch('site-ci')
  mkdirSync(join(folder, 'scripts'))
  writeFileSync(join(folder, 'scripts', 'check-site-template.mjs'), `console.log('stub checker ran')\nprocess.exit(${checkerExit ?? 0})\n`)
  if (checkerExit !== null) writeFileSync(join(folder, 'site-template.lock.json'), '{}\n')
  return spawnSync('bash', ['-e', '-c', step('drift').run], { cwd: folder, encoding: 'utf8', env: { PATH: process.env.PATH } })
}

for (const [label, exit, status, stdout] of [
  ['a site with a lock fails when the checker fails', 1, 1, 'stub checker ran\n'],
  ['a site with a lock passes when the checker passes', 0, 0, 'stub checker ran\n'],
  ['a repository with no lock prints one skip line and passes', null, 0, 'Site template drift: no site-template.lock.json, skipping\n'],
]) {
  test(label, () => {
    const result = runDrift(exit)
    assert.deepEqual([result.status, result.stdout], [status, stdout])
  })
}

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
  const result = spawnSync('bash', ['-e', '-c', step('build').run], {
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
