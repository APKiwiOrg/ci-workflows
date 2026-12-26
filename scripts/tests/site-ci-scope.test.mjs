// Runs the selection of site-ci.yml's Scope job as the workflow wires it, from the action outputs or the caller's inputs.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { evaluate, jobBlock, jobCondition, jobSteps, stepBlock, stepScript } from './workflow-steps.mjs'

const workflowPath = fileURLToPath(new URL('../../.github/workflows/site-ci.yml', import.meta.url))
const scopeJob = jobBlock(workflowPath, 'scope')
const always = ' Config, repository and history checks are always selected.'

/** The outputs of the selection for a caller with these inputs, or its failure. */
function select({
  inputs = { select: true, full: true, segments: '[]' }, event = 'pull_request', scope = {}, tested = {}, accounts = 'true', catalog = 'false', heavy = '',
}) {
  const folder = mkdtempSync(join(tmpdir(), 'ciwf-scope-'))
  try {
    const output = join(folder, 'output')
    writeFileSync(output, '')
    const contexts = {
      inputs, 'steps.scope.outputs': scope, 'steps.tested.outputs': tested,
      'steps.config.outputs': { 'has-accounts': accounts, 'has-catalog': catalog }, vars: { CI_RUNNER_HEAVY: heavy },
    }
    const env = Object.fromEntries([...stepBlock(workflowPath, 'scope', 'Validate selection').matchAll(/^ {10}([A-Z_]+): \$\{\{ (.+) \}\}$/gmu)]
      .map(([, name, source]) => {
        const [context, key] = /^(inputs|vars|steps\.[a-z]+\.outputs)\.([\w-]+)$/u.exec(source)?.slice(1) ?? []
        assert.ok(contexts[context], `${name} reads ${source}`)
        return [name, String(contexts[context][key] ?? '')]
      }))
    const { status, stderr } = spawnSync('bash', ['-e', '-c', stepScript(workflowPath, 'scope', 'Validate selection')], {
      encoding: 'utf8', env: { PATH: process.env.PATH, GITHUB_EVENT_NAME: event, GITHUB_OUTPUT: output, ...env },
    })
    const outputs = Object.fromEntries(readFileSync(output, 'utf8').split('\n').filter(Boolean).map((line) => line.split(/=(.*)/su).slice(0, 2)))
    return { status, stderr, outputs, parts: outputs.parts === undefined ? undefined : JSON.parse(outputs.parts) }
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
}

const part = (name, stages, { browser = false, sql = false, packages = true, chromium = browser } = {}) =>
  ({ part: name, stages, browser, sql, packages, chromium })
const checks = (stages, chromium = false) => part('checks', stages, { chromium })
const browser = part('browser', ['browser'], { browser: true })
const sql = part('sql', ['sql'], { sql: true, packages: false })

const full = { full: 'true', segments: '["infra","site","sql"]', reason: 'Full run: package.json changes shared files', changed: '3' }
const partial = (...segments) => ({ full: 'false', segments: JSON.stringify(segments), reason: `1 file changed. Segments: ${segments.join(', ')}`, changed: '1' })
const docsOnly = { full: 'false', segments: '[]', reason: '1 file changed. No segment affected', changed: '1' }
const passed = { reuse: 'true', reason: 'Run 41 passed in full on this tree', 'run-url': 'https://github.com/o/r/actions/runs/41' }
const shown = (...stages) => JSON.stringify(['config', 'repo', 'secrets', ...stages])

describe('the Scope job reads what it needs to choose', () => {
  test('it reads the whole history with its files and chooses only for a caller that asks', () => {
    const steps = jobSteps(workflowPath, 'scope')
    const checkout = steps.find((step) => step.includes('actions/checkout@'))
    assert.match(checkout, /^ {10}fetch-depth: 0$/mu)
    assert.doesNotMatch(checkout, /filter:|sparse-checkout:/u)
    const runs = (action, select, event) => {
      const source = steps.find((step) => step.includes(`/actions/${action}@`))?.match(/^ {8}if: (.+)$/mu)?.[1]
      assert.ok(source, `${action} has a condition`)
      return evaluate(source, { inputs: { select }, github: { event_name: event } })
    }
    for (const event of ['push', 'schedule', 'pull_request', 'workflow_dispatch']) {
      assert.equal(runs('ci-scope', true, event), true, event)
      assert.equal(runs('ci-scope', false, event), false, event)
      assert.equal(runs('ci-tested-tree', true, event), event === 'push' || event === 'schedule', event)
      assert.equal(runs('ci-tested-tree', false, event), false, event)
    }
  })

  test('a run of the CI workflow or of the nightly one counts as a full pass', () => {
    assert.match(jobSteps(workflowPath, 'scope').find((step) => step.includes('/actions/ci-tested-tree@')),
      /^ {10}workflow: \.github\/workflows\/ci\.yml \.github\/workflows\/ci-nightly\.yml$/mu)
  })

  test('the jobs behind it read what the selection wrote', () => {
    for (const key of ['full', 'parts', 'display-segments', 'reason']) {
      assert.ok(scopeJob.includes(`\n      ${key}: \${{ steps.selection.outputs.${key} }}\n`), key)
    }
    const read = [...jobBlock(workflowPath, 'site').matchAll(/matrix\.(\w+)/gu)].map(([, key]) => key)
    assert.ok(read.length > 0)
    for (const item of select({ scope: full }).parts) for (const key of read) assert.ok(Object.hasOwn(item, key), `${item.part} ${key}`)
  })
})

describe('hosted runners share the stages out over three parts', () => {
  for (const [label, options, parts, display] of [
    ['a full run', { scope: full }, [checks(['site', 'infra', 'audit']), browser, sql], shown('site', 'browser', 'sql', 'infra', 'audit')],
    // ci-scope may list no segments on a full run.
    ['a full run that lists no segment', { scope: { ...full, segments: '[]' } }, [checks(['site', 'infra', 'audit']), browser, sql], shown('site', 'browser', 'sql', 'infra', 'audit')],
    ['a full run without accounts', { scope: full, accounts: 'false' }, [checks(['site', 'infra', 'audit']), browser], shown('site', 'browser', 'infra', 'audit')],
    ['a full run of a catalog site', { scope: full, catalog: 'true' }, [checks(['site', 'infra', 'audit'], true), browser, sql], shown('site', 'browser', 'sql', 'infra', 'audit')],
    ['a site change', { scope: partial('site') }, [checks(['site']), browser], shown('site', 'browser')],
    ['a site change of a catalog site', { scope: partial('site'), catalog: 'true' }, [checks(['site'], true), browser], shown('site', 'browser')],
    ['an SQL change', { scope: partial('sql') }, [sql], shown('sql')],
    ['an SQL change without accounts', { scope: partial('sql'), accounts: 'false' }, [], shown()],
    ['an infrastructure change', { scope: partial('infra') }, [checks(['infra'])], shown('infra')],
    ['an infrastructure change of a catalog site', { scope: partial('infra'), catalog: 'true' }, [checks(['infra'])], shown('infra')],
    ['a change of the site and SQL', { scope: partial('site', 'sql') }, [checks(['site']), browser, sql], shown('site', 'browser', 'sql')],
    ['a change that needs no test', { scope: docsOnly }, [], shown()],
  ]) {
    test(`${label} starts ${parts.map((item) => item.part).join(', ') || 'no part'}`, () => {
      const { status, stderr, outputs, parts: chosen } = select(options)
      assert.equal(status, 0, stderr)
      assert.deepEqual(chosen, parts)
      assert.deepEqual([outputs.full, outputs['display-segments'], outputs['audit-only'], outputs.reason],
        [options.scope.full, display, 'false', options.scope.reason + always])
      assert.equal(jobCondition(workflowPath, 'site', { needs: { scope: { outputs } } }), parts.length > 0)
    })
  }

  for (const heavy of ['ubuntu-26.04', 'ubuntu-26.04-arm', 'ubuntu-slim']) {
    test(`a heavy class that names ${heavy} keeps the three parts`, () => {
      assert.deepEqual(select({ scope: full, heavy }).parts.map((item) => item.part), ['checks', 'browser', 'sql'])
    })
  }
})

describe('a provider machine runs every stage in one part', () => {
  const heavy = 'machine/cpu=8/tenancy=spot'
  const site = (stages, options) => [part('site', stages, options)]

  for (const [label, options, parts] of [
    ['a full run', { scope: full }, site(['site', 'browser', 'sql', 'infra', 'audit'], { browser: true, sql: true })],
    ['a full run without accounts', { scope: full, accounts: 'false' }, site(['site', 'browser', 'infra', 'audit'], { browser: true })],
    ['a site change of a catalog site', { scope: partial('site'), catalog: 'true' }, site(['site', 'browser'], { browser: true })],
    ['an SQL change', { scope: partial('sql') }, site(['sql'], { sql: true, packages: false })],
    ['an infrastructure change of a catalog site', { scope: partial('infra'), catalog: 'true' }, site(['infra'])],
    ['a change that needs no test', { scope: docsOnly }, []],
  ]) {
    test(label, () => {
      const { status, stderr, parts: chosen } = select({ ...options, heavy })
      assert.equal(status, 0, stderr)
      assert.deepEqual(chosen, parts)
    })
  }
})

describe('a tree that already passed is not tested again', () => {
  const reused = `${passed.reason}. Reusing ${passed['run-url']}.${always}`

  test('a push reuses the run and names it', () => {
    const { outputs, parts } = select({ event: 'push', scope: full, tested: passed })
    assert.deepEqual(parts, [])
    assert.deepEqual([outputs.full, outputs['audit-only'], outputs['display-segments'], outputs.reason], ['false', 'false', shown(), reused])
  })

  test('a night reuses the run and only audits the dependencies', () => {
    const { outputs, parts } = select({ event: 'schedule', scope: { ...full, changed: '' }, tested: passed })
    assert.deepEqual(parts, [])
    assert.deepEqual([outputs.full, outputs['audit-only'], outputs['display-segments'], outputs.reason], ['false', 'true', shown('audit'), reused])
    // The audit step of the Scope job reads exactly this output.
    assert.match(stepBlock(workflowPath, 'scope', "'Test: audit'"), /steps\.selection\.outputs\.audit-only == 'true'/u)
  })

  for (const [label, event, scope, tested] of [
    ['a pull request', 'pull_request', full, passed],
    ['a manual run', 'workflow_dispatch', full, passed],
    ['a push with nothing to compare with', 'push', { ...full, changed: '' }, passed],
    ['a push whose tree has no full pass', 'push', full, { ...passed, reuse: 'false' }],
    ['a push told to reuse a run without a link', 'push', full, { ...passed, 'run-url': '' }],
    ['a night whose tree has no full pass', 'schedule', full, { ...passed, reuse: 'false' }],
    ['a night told to reuse a run without a link', 'schedule', full, { ...passed, 'run-url': '' }],
  ]) {
    test(`${label} reuses nothing`, () => {
      const { outputs, parts } = select({ event, scope, tested })
      assert.deepEqual([outputs.full, outputs['audit-only'], outputs.reason], ['true', 'false', full.reason + always])
      assert.equal(parts.length, 3)
    })
  }
})

describe('the Scope job fails without a usable decision', () => {
  for (const [label, scope] of [
    ['no answer at all', {}],
    ['an unknown full value', { ...full, full: 'maybe' }],
    ['no reason', { ...full, reason: '' }],
    ['an unknown segment', { ...partial('site'), segments: '["site","docs"]' }],
    ['no segments', { ...partial('site'), segments: '' }],
    ['segments that are not a list', { ...partial('site'), segments: '"site"' }],
  ]) {
    test(`it writes no output on ${label}, not even for a tree that passed`, () => {
      for (const options of [{ scope }, { scope, event: 'schedule', tested: passed }]) {
        const { status, outputs } = select(options)
        assert.notEqual(status, 0)
        assert.deepEqual(outputs, {})
      }
    })
  }
})

describe('the Scope job passes on the choice of any other caller', () => {
  for (const [label, inputs, wantFull, names, display] of [
    ['a full run', { select: false, full: true, segments: '[]' }, 'true', ['checks', 'browser', 'sql'], shown('site', 'browser', 'sql', 'infra', 'audit')],
    ['a partial run', { select: false, full: false, segments: '["sql"]' }, 'false', ['sql'], shown('sql')],
    ['no test', { select: false, full: false, segments: '[]' }, 'false', [], shown()],
  ]) {
    test(label, () => {
      // What the actions would say is not read, and nothing is reused.
      for (const event of ['push', 'schedule']) {
        const { status, stderr, outputs, parts } = select({ inputs, event, scope: partial('site'), tested: passed })
        assert.equal(status, 0, stderr)
        assert.deepEqual(parts.map((item) => item.part), names)
        assert.deepEqual([outputs.full, outputs['audit-only'], outputs['display-segments'], outputs.reason],
          [wantFull, 'false', display, `The caller chose the tests.${always}`])
      }
    })
  }

  test('an unknown segment fails instead of selecting nothing', () => {
    assert.notEqual(select({ inputs: { select: false, full: false, segments: '["docs"]' } }).status, 0)
  })
})
