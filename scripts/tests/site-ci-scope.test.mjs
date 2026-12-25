// Runs the selection of site-ci.yml's Scope job as the workflow wires it, from the action outputs or the caller's inputs.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { jobBlock, jobCondition, stepBlock, stepScript } from './workflow-steps.mjs'

const workflowPath = fileURLToPath(new URL('../../.github/workflows/site-ci.yml', import.meta.url))
const scopeJob = jobBlock(workflowPath, 'scope')
const always = ' Config, repository and history checks are always selected.'

/** The outputs of the Scope job for a caller with these inputs, or its failure. */
function select({ inputs = { select: true, full: true, segments: '[]' }, event = 'pull_request', scope = {}, tested = {} }) {
  const folder = mkdtempSync(join(tmpdir(), 'ciwf-scope-'))
  try {
    const output = join(folder, 'output')
    writeFileSync(output, '')
    const env = Object.fromEntries([...stepBlock(workflowPath, 'scope', 'Validate selection').matchAll(/^ {10}([A-Z_]+): \$\{\{ (.+) \}\}$/gmu)]
      .map(([, name, source]) => {
        const [context, key] = /^(inputs|steps\.scope\.outputs|steps\.tested\.outputs)\.([\w-]+)$/u.exec(source)?.slice(1) ?? []
        assert.ok(context, `${name} reads ${source}`)
        return [name, String({ inputs, 'steps.scope.outputs': scope, 'steps.tested.outputs': tested }[context][key] ?? '')]
      }))
    const { status, stderr } = spawnSync('bash', ['-e', '-c', stepScript(workflowPath, 'scope', 'Validate selection')], {
      encoding: 'utf8', env: { PATH: process.env.PATH, GITHUB_EVENT_NAME: event, GITHUB_OUTPUT: output, ...env },
    })
    const written = Object.fromEntries(readFileSync(output, 'utf8').split('\n').filter(Boolean).map((line) => line.split(/=(.*)/su).slice(0, 2)))
    const outputs = Object.fromEntries([...scopeJob.matchAll(/^ {6}([\w-]+): \$\{\{ steps\.selection\.outputs\.([\w-]+) \}\}$/gmu)]
      .map(([, name, key]) => [name, written[key]]))
    return { status, stderr, outputs }
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
}

const everything = '["config","repo","secrets","site","browser","sql","infra","audit"]'
const full = { full: 'true', segments: '["infra","site","sql"]', reason: 'Full run: package.json changes shared files', changed: '3' }
const partial = { full: 'false', segments: '["site"]', reason: '1 file changed. Segments: site', changed: '1' }
const docsOnly = { full: 'false', segments: '[]', reason: '1 file changed. No segment affected', changed: '1' }
const passed = { reuse: 'true', reason: 'Run 41 passed in full on this tree', 'run-url': 'https://github.com/o/r/actions/runs/41' }

describe('the Scope job chooses for a caller that asks for it', () => {
  test('it reads the history without file contents and only when it has to choose', () => {
    const steps = scopeJob.split(/^ {4}steps:\n/mu)[1].split(/^ {6}- /mu).slice(1)
    const conditions = steps.map((step) => step.match(/^ {8}if: (.+)$/mu)?.[1])
    assert.deepEqual(conditions, ['inputs.select', 'inputs.select', "inputs.select && github.event_name == 'push'", undefined])
    assert.match(steps[0], /^ {10}fetch-depth: 0\n {10}filter: blob:none\n {10}sparse-checkout: \.github\/ci-scope\.txt$/mu)
    assert.match(steps[1], /uses: APKiwiOrg\/ci-workflows\/\.github\/actions\/ci-scope@/u)
    assert.match(steps[2], /uses: APKiwiOrg\/ci-workflows\/\.github\/actions\/ci-tested-tree@/u)
  })

  for (const [label, scope, display] of [
    ['a full run', full, everything],
    ['a site change', partial, '["config","repo","secrets","site","browser"]'],
    ['a change that needs no test', docsOnly, '["config","repo","secrets"]'],
  ]) {
    test(`${label} is passed on with its reason and the stages it shows`, () => {
      const { status, stderr, outputs } = select({ scope })
      assert.equal(status, 0, stderr)
      assert.deepEqual(outputs, { full: scope.full, segments: scope.segments, 'display-segments': display, reason: scope.reason + always })
    })
  }

  test('a change that needs no test starts none of the jobs that can be left out', () => {
    const { outputs } = select({ scope: docsOnly })
    const needs = { scope: { outputs }, config: { outputs: { 'has-accounts': 'true' } } }
    for (const id of ['checks', 'browser', 'sql', 'infra']) assert.equal(jobCondition(workflowPath, id, { needs }), false, id)
  })

  test('a push whose tree passed in full reuses that run and names it', () => {
    const { outputs } = select({ event: 'push', scope: full, tested: passed })
    assert.deepEqual([outputs.full, outputs.segments, outputs['display-segments']], ['false', '[]', '["config","repo","secrets"]'])
    assert.equal(outputs.reason, `${passed.reason}. Reusing ${passed['run-url']}.${always}`)
  })

  for (const [label, event, scope, tested] of [
    ['a pull request', 'pull_request', full, passed],
    ['a push with nothing to compare with', 'push', { ...full, changed: '' }, passed],
    ['a push whose tree has no full pass', 'push', full, { ...passed, reuse: 'false' }],
    ['a push told to reuse a run without a link', 'push', full, { ...passed, 'run-url': '' }],
  ]) {
    test(`${label} reuses nothing`, () => {
      const { outputs } = select({ event, scope, tested })
      assert.deepEqual([outputs.full, outputs.reason], ['true', full.reason + always])
    })
  }

  for (const [label, scope] of [
    ['no answer at all', {}],
    ['an unknown full value', { ...full, full: 'maybe' }],
    ['no reason', { ...full, reason: '' }],
    ['an unknown segment', { ...partial, segments: '["site","docs"]' }],
    ['no segments', { ...partial, segments: '' }],
    ['segments that are not a list', { ...partial, segments: '"site"' }],
  ]) {
    test(`it fails without an output on ${label}`, () => {
      const { status, outputs } = select({ scope })
      assert.notEqual(status, 0)
      assert.deepEqual(Object.values(outputs).filter((value) => value !== undefined), [])
    })
  }
})

describe('the Scope job passes on the choice of any other caller', () => {
  for (const [label, inputs, wantFull, display] of [
    ['a full run', { select: false, full: true, segments: '[]' }, 'true', everything],
    ['a partial run', { select: false, full: false, segments: '["sql"]' }, 'false', '["config","repo","secrets","sql"]'],
    ['no test', { select: false, full: false, segments: '[]' }, 'false', '["config","repo","secrets"]'],
  ]) {
    test(label, () => {
      // What the actions would say is not read, on a push as well.
      const { status, stderr, outputs } = select({ inputs, event: 'push', scope: partial, tested: passed })
      assert.equal(status, 0, stderr)
      assert.deepEqual(outputs, { full: wantFull, segments: inputs.segments, 'display-segments': display, reason: `The caller chose the tests.${always}` })
    })
  }

  test('an unknown segment fails instead of selecting nothing', () => {
    assert.notEqual(select({ inputs: { select: false, full: false, segments: '["docs"]' } }).status, 0)
  })
})
