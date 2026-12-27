// Checks what a run of the site-ci action tests: the choice itself in this process, and the script as the action wires it.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { selectRun, TEMPLATE_CHECKS, TEMPLATE_MARK } from '../../.github/actions/site-ci/select.mjs'
import { actionSteps } from './workflow-steps.mjs'

const actionFolder = fileURLToPath(new URL('../../.github/actions/site-ci', import.meta.url))
const step = actionSteps(join(actionFolder, 'action.yml')).find(({ id }) => id === 'selection')

const full = { full: 'true', segments: '["infra","site","sql"]', reason: 'Full run: package.json changes shared files', changed: '3' }
const partial = (...segments) => ({ full: 'false', segments: JSON.stringify(segments), reason: `1 file changed. Segments: ${segments.join(', ')}`, changed: '1' })
const passed = { reuse: 'true', reason: 'Run 41 passed in full on this tree', runUrl: 'https://github.com/o/r/actions/runs/41' }
const select = (options) => selectRun({ event: 'pull_request', scope: full, tested: {}, accounts: true, ...options })
const needs = (...names) => Object.fromEntries(['packages', 'site', 'api', 'build', 'sql'].map((name) => [name, names.includes(name)]))
const needsOf = ({ packages, site, api, build, sql }) => ({ packages, site, api, build, sql })

describe('the change chooses the stages and what they need', () => {
  for (const [label, options, stages, wanted] of [
    ['a full run', {}, ['site', 'browser', 'sql', 'infra', 'audit'], needs('packages', 'site', 'api', 'build', 'sql')],
    // ci-scope may list no segments on a full run.
    ['a full run that lists no segment', { scope: { ...full, segments: '[]' } }, ['site', 'browser', 'sql', 'infra', 'audit'], needs('packages', 'site', 'api', 'build', 'sql')],
    ['a full run without accounts', { accounts: false }, ['site', 'browser', 'infra', 'audit'], needs('packages', 'site', 'api', 'build')],
    ['a site change', { scope: partial('site') }, ['site', 'browser'], needs('packages', 'site', 'api', 'build')],
    ['an SQL change', { scope: partial('sql') }, ['sql'], needs('packages', 'api', 'sql')],
    ['an SQL change without accounts', { scope: partial('sql'), accounts: false }, [], needs()],
    ['an infrastructure change', { scope: partial('infra') }, ['infra'], needs()],
    ['a change of the site and SQL', { scope: partial('site', 'sql') }, ['site', 'browser', 'sql'], needs('packages', 'site', 'api', 'build', 'sql')],
    ['a change that needs no test', { scope: partial() }, [], needs()],
  ]) {
    test(`${label} runs ${stages.join(', ') || 'no stage'}`, () => {
      const run = select(options)
      assert.deepEqual([run.stages, needsOf(run), run.reason, run['template-checks']], [stages, wanted, (options.scope ?? full).reason, []])
      assert.equal(run.full, (options.scope ?? full).full === 'true')
    })
  }
})

describe('a tree that already passed is not tested again', () => {
  const reason = `${passed.reason}. Reusing ${passed.runUrl}.`

  test('a push reuses the run and names it', () => {
    const run = select({ event: 'push', tested: passed })
    assert.deepEqual([run.full, run.stages, needsOf(run), run.reason], [false, [], needs(), reason])
  })

  test('a night reuses the run and only audits the dependencies', () => {
    const run = select({ event: 'schedule', scope: { ...full, changed: '' }, tested: passed })
    assert.deepEqual([run.full, run.stages, needsOf(run), run.reason], [false, ['audit'], needs(), reason])
  })

  for (const [label, event, scope, tested] of [
    ['a pull request', 'pull_request', full, passed],
    ['a manual run', 'workflow_dispatch', full, passed],
    ['a push with nothing to compare with', 'push', { ...full, changed: '' }, passed],
    ['a push whose tree has no full pass', 'push', full, { ...passed, reuse: 'false' }],
    ['a push told to reuse a run without a link', 'push', full, { ...passed, runUrl: '' }],
    ['a night whose tree has no full pass', 'schedule', full, { ...passed, reuse: 'false' }],
    ['a night told to reuse a run without a link', 'schedule', full, { ...passed, runUrl: '' }],
  ]) {
    test(`${label} reuses nothing`, () => {
      const run = select({ event, scope, tested })
      assert.deepEqual([run.full, run.reason, run.stages.length], [true, full.reason, 5])
    })
  }
})

describe('a repository without a usable decision', () => {
  for (const [label, scope] of [
    ['no answer at all', {}],
    ['an unknown full value', { ...full, full: 'maybe' }],
    ['no reason', { ...full, reason: '' }],
    ['an unknown segment', { ...partial('site'), segments: '["site","docs"]' }],
    ['no segments', { ...partial('site'), segments: '' }],
    ['segments that are not a list', { ...partial('site'), segments: '"site"' }],
  ]) {
    test(`chooses nothing on ${label}, not even for a tree that passed`, () => {
      assert.throws(() => select({ scope }))
      assert.throws(() => select({ scope, event: 'schedule', tested: passed }))
    })
  }
})

describe('the template adds its own checks to the same run', () => {
  test('it learns of the event, the selection and the reuse', () => {
    const asked = []
    const ownChecks = (question) => { asked.push(question); return { checks: [], needs: [] } }
    select({ scope: partial('site'), ownChecks })
    select({ event: 'push', tested: passed, ownChecks })
    assert.deepEqual(asked, [
      { event: 'pull_request', full: false, segments: ['site'], reused: false, changed: '1' },
      { event: 'push', full: false, segments: [], reused: true, changed: '3' },
    ])
  })

  test('its checks are one more stage, with the packages of the root alone', () => {
    const run = select({ scope: partial(), ownChecks: () => ({ checks: ['files'], needs: [], note: 'More.' }) })
    assert.deepEqual([run.stages, run['template-checks'], needsOf(run)], [['template'], ['files'], needs('packages', 'site')])
    assert.equal(run.reason, `${partial().reason} More.`)
  })

  test('it may need the api packages and the build where no stage of the site does', () => {
    const run = select({ scope: partial('infra'), ownChecks: () => ({ checks: ['new sites'], needs: ['api', 'build'] }) })
    assert.deepEqual([run.stages, needsOf(run)], [['infra', 'template'], needs('packages', 'site', 'api', 'build')])
  })
})

/** Runs the script as the action wires it, with these outputs of the earlier steps, in a checkout with these files. */
function runScript({ event = 'pull_request', scope = full, tested = {}, config = { 'has-accounts': 'true' }, files = {} }) {
  const folder = mkdtempSync(join(tmpdir(), 'ciwf-select-'))
  try {
    for (const [path, text] of Object.entries({ output: '', summary: '', 'site/package.json': '{}', ...files })) {
      mkdirSync(dirname(join(folder, path)), { recursive: true })
      writeFileSync(join(folder, path), text)
    }
    const outputs = { scope, tested, config }
    const env = Object.fromEntries(Object.entries(step.env).map(([name, value]) => {
      const [, id, output] = /^\$\{\{ steps\.([a-z]+)\.outputs\.([\w-]+) \}\}$/u.exec(value)
      return [name, outputs[id][output] ?? '']
    }))
    const { status, stderr } = spawnSync('bash', ['-e', '-c', step.run], {
      cwd: join(folder, 'site'), encoding: 'utf8', env: {
        PATH: process.env.PATH, GITHUB_ACTION_PATH: actionFolder, GITHUB_EVENT_NAME: event, GITHUB_OUTPUT: join(folder, 'output'),
        GITHUB_STEP_SUMMARY: join(folder, 'summary'), ...env,
      },
    })
    const read = (name) => readFileSync(join(folder, name), 'utf8')
    return { status, stderr, summary: read('summary'), outputs: Object.fromEntries(read('output').split('\n').filter(Boolean).map((line) => line.split(/=(.*)/su).slice(0, 2))) }
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
}

describe('the script of the action', () => {
  test('writes every answer as one line of output and tells the summary', () => {
    const { status, stderr, outputs, summary } = runScript({ scope: { ...full, reason: 'Full run' } })
    assert.equal(status, 0, stderr)
    assert.deepEqual(outputs, {
      full: 'true', stages: '["site","browser","sql","infra","audit"]', reason: 'Full run', 'template-checks': '[]',
      packages: 'true', site: 'true', api: 'true', build: 'true', sql: 'true',
    })
    assert.match(summary, /Full run Config, repository and history checks always run\.\n\nStages: site, browser, sql, infra, audit\n/u)
  })

  test('reads the reuse and the accounts from the steps before it', () => {
    const { outputs } = runScript({ event: 'push', tested: { reuse: 'true', reason: 'Run 41 passed', 'run-url': passed.runUrl } })
    assert.deepEqual([outputs.full, outputs.stages, outputs.reason], ['false', '[]', `Run 41 passed. Reusing ${passed.runUrl}.`])
    assert.equal(runScript({ config: { 'has-accounts': 'false' } }).outputs.sql, 'false')
  })

  test('writes no output without a decision', () => {
    const { status, outputs } = runScript({ scope: {} })
    assert.notEqual(status, 0)
    assert.deepEqual(outputs, {})
  })

  test('takes the checks of the template from its checkout', () => {
    const own = "export const selectChecks = ({ full }) => ({ checks: [full ? 'all' : 'some'], needs: ['build'], note: 'And the template.' })\n"
    const { status, stderr, outputs, summary } = runScript({ files: { [`site/${TEMPLATE_CHECKS}`]: own } })
    assert.equal(status, 0, stderr)
    assert.deepEqual([JSON.parse(outputs['template-checks']), JSON.parse(outputs.stages).at(-1)], [['all'], 'template'])
    assert.match(summary, /And the template\.[^]*Checks of the template: all\n/u)
  })

  // Without its own checks a template would pass in full with none of its sites tested.
  for (const [label, files, message] of [
    ['refuses its checkout', { [TEMPLATE_CHECKS]: "export const selectChecks = () => { throw new Error('a lock is here') }\n" }, /a lock is here/u],
    ['has lost the file with its checks', { [TEMPLATE_MARK]: '' }, /ci-checks\.mjs is missing/u],
    ['no longer exports its choice', { [TEMPLATE_CHECKS]: 'export const chooseChecks = () => {}\n' }, /has no selectChecks/u],
  ]) {
    test(`fails when the template ${label}`, () => {
      const { status, stderr, outputs } = runScript({ files: Object.fromEntries(Object.entries(files).map(([path, text]) => [`site/${path}`, text])) })
      assert.notEqual(status, 0)
      assert.match(stderr, message)
      assert.deepEqual(outputs, {})
    })
  }
})
