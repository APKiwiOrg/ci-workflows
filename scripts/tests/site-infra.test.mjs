// Run the infra stage of the site-checks action with a local compiler and checker to verify its file and process boundaries.
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { afterEach, test } from 'node:test'
import { fixtureSite, removeFixtures, runAction } from './site-checks-run.mjs'
import { stubFolder } from './stubs.mjs'

const primary = 'infra/params/primary/settings.bicepparam'
const secondary = 'infra/params/secondary/settings.bicepparam'
const third = 'infra/params/third/settings.bicepparam'

const bin = stubFolder({
  az: [`#!${process.execPath}`, String.raw`import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
const args = process.argv.slice(2)
if (args[0] !== 'bicep') process.exit(2)
const path = args[args.indexOf('--file') + 1]
if (!path || path.startsWith('-')) {
  console.error('--file: expected one argument')
  process.exit(2)
}
if (args[1] === 'build') {
  appendFileSync(process.env.INFRA_LOG, JSON.stringify({ kind: 'template', args }) + '\n')
  if (process.env.TEMPLATE_FAIL) process.exit(4)
  writeFileSync(args[args.indexOf('--outfile') + 1], JSON.stringify({ resources: [] }))
} else if (args[1] === 'build-params') {
  appendFileSync(process.env.INFRA_LOG, JSON.stringify({ kind: 'compile', args }) + '\n')
  if (path === process.env.COMPILE_FAIL) process.exit(3)
  const parameters = {
    $schema: 'deploymentParameters.json#', contentVersion: '1.0.0.0',
    ...JSON.parse(readFileSync(path, 'utf8')),
  }
  const wrapper = { parametersJson: JSON.stringify(parameters), templateJson: '{}', templateSpecId: null }
  let output = JSON.stringify(parameters)
  if (path === process.env.INVALID_FILE) {
    const shape = process.env.INVALID_SHAPE
    if (shape === 'wrapper') output = JSON.stringify(wrapper)
    else if (shape === 'invalid-json') output = '{'
    else if (shape === 'missing') output = '{}'
    else if (shape === 'root-null') output = 'null'
    else output = JSON.stringify({ parameters: JSON.parse(shape) })
  }
  if (args.includes('--stdout')) process.stdout.write(JSON.stringify(wrapper))
  else if (args.includes('--outfile')) writeFileSync(args[args.indexOf('--outfile') + 1], output)
  else process.exit(2)
} else process.exit(2)`],
})
const checker = String.raw`
import { appendFileSync, readFileSync } from 'node:fs'
const args = process.argv.slice(2)
const template = JSON.parse(readFileSync(args[0], 'utf8'))
const parameters = args[1] ? JSON.parse(readFileSync(args[1], 'utf8')) : null
appendFileSync(process.env.INFRA_LOG, JSON.stringify({ kind: 'check', args, template, parameters }) + '\n')
if (args.length !== 2) process.exit(9)
if (String(parameters.parameters.fixture.value) === process.env.POLICY_FAIL) process.exit(7)
`

function runInfra(paths = ['infra/params/site.bicepparam'], options = {}) {
  const template = options.template ?? 'infra/main.bicep'
  const fixture = fixtureSite({ [template]: '', 'scripts/check-infra.mjs': checker })
  const { base, site: folder } = fixture
  const log = join(base, 'calls.jsonl')
  const temp = join(base, 'tmp')
  mkdirSync(temp)
  writeFileSync(log, '')
  for (const [index, path] of paths.entries()) {
    if (path === options.missing) continue
    mkdirSync(dirname(join(folder, path)), { recursive: true })
    const target = path === options.symlink ? join(base, 'outside.bicepparam') : join(folder, path)
    writeFileSync(target, JSON.stringify({ parameters: { fixture: { value: index } } }))
    if (path === options.symlink) symlinkSync(target, join(folder, path))
  }
  const result = runAction(fixture, { stages: '["infra"]', 'bicep-file': template, 'infra-params': JSON.stringify(paths) }, {
    bin,
    env: {
      TMPDIR: temp, INFRA_LOG: log, TEMPLATE_FAIL: options.templateFail ? '1' : '',
      COMPILE_FAIL: options.compileFail ? join(folder, options.compileFail) : '', POLICY_FAIL: String(options.policyFail ?? ''),
      INVALID_FILE: options.invalidFile ? join(folder, options.invalidFile) : '', INVALID_SHAPE: options.invalidShape ?? '',
    },
  })
  const compiled = readdirSync(temp).map((name) => join(temp, name))
  const calls = readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
  return { ...result, folder, compiled: compiled[0], compiledFolders: compiled.length, calls }
}

// The params file or the template of each call, in the order of the calls.
const trail = (result) => result.calls.map(({ kind, args, parameters }) =>
  kind === 'compile' ? `compile ${args[3].slice(result.folder.length + 1)}` : kind === 'check' ? `check ${parameters.parameters.fixture.value}` : kind)

afterEach(removeFixtures)

test('each params file compiles to its own output and gets its own policy check, one file after another', () => {
  const result = runInfra([primary, secondary])
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.compiledFolders, 1)
  // The compiled files hold parameter values, so their folder is this user's alone.
  assert.equal(statSync(result.compiled).mode & 0o777, 0o700)
  assert.deepEqual(trail(result), ['template', `compile ${primary}`, 'check 0', `compile ${secondary}`, 'check 1'])
  const compiles = result.calls.filter(({ kind }) => kind === 'compile')
  assert.deepEqual(compiles.map(({ args }) => args), [
    ['bicep', 'build-params', '--file', join(result.folder, primary), '--outfile', join(result.compiled, 'params-0.json')],
    ['bicep', 'build-params', '--file', join(result.folder, secondary), '--outfile', join(result.compiled, 'params-1.json')],
  ])
  const checks = result.calls.filter(({ kind }) => kind === 'check')
  assert.equal(checks.length, 2)
  const outputs = checks.map(({ args }) => {
    assert.equal(args.length, 2)
    assert.equal(args[0], join(result.compiled, 'main.json'))
    assert.equal(dirname(args[1]), result.compiled)
    return args[1]
  })
  assert.notEqual(outputs[0], outputs[1])
  assert.equal(readdirSync(result.compiled).length, 3)
  for (const [index, check] of checks.entries()) {
    assert.deepEqual(check.template, { resources: [] })
    assert.deepEqual(check.parameters, { $schema: 'deploymentParameters.json#', contentVersion: '1.0.0.0', parameters: { fixture: { value: index } } })
    assert.deepEqual(JSON.parse(readFileSync(outputs[index], 'utf8')), check.parameters)
  }
})

test('a failing second policy check names its params file and stops before later files', () => {
  const result = runInfra([primary, secondary, third], { policyFail: 1 })
  assert.equal(result.status, 1, result.stderr)
  assert.ok(result.stdout.includes(secondary), result.stdout)
  assert.ok(!result.stdout.includes(third), result.stdout)
  assert.deepEqual(trail(result), ['template', `compile ${primary}`, 'check 0', `compile ${secondary}`, 'check 1'])
})

test('the default single params file is compiled once and checked once with two arguments', () => {
  const result = runInfra()
  assert.equal(result.status, 0, result.stderr)
  const calls = result.calls.filter(({ kind }) => kind !== 'template')
  assert.deepEqual(calls.map(({ kind }) => kind), ['compile', 'check'])
  assert.deepEqual(calls[0].args, ['bicep', 'build-params', '--file', join(result.folder, 'infra/params/site.bicepparam'), '--outfile', join(result.compiled, 'params-0.json')])
  assert.equal(calls[1].args.length, 2)
  assert.equal(calls[1].args[0], join(result.compiled, 'main.json'))
  assert.deepEqual(calls[1].parameters, { $schema: 'deploymentParameters.json#', contentVersion: '1.0.0.0', parameters: { fixture: { value: 0 } } })
})

test('a params compilation failure names the file and stops before later compiles or policy checks', () => {
  const result = runInfra([primary, secondary, third], { compileFail: secondary })
  assert.equal(result.status, 1, result.stderr)
  assert.ok(result.stdout.includes(secondary), result.stdout)
  assert.deepEqual(trail(result), ['template', `compile ${primary}`, 'check 0', `compile ${secondary}`])
})

test('a template compilation failure names the template and compiles no params', () => {
  const result = runInfra([primary], { templateFail: true })
  assert.equal(result.status, 1, result.stderr)
  assert.ok(result.stdout.includes('infra/main.bicep'), result.stdout)
  assert.deepEqual(trail(result), ['template'])
})

test('a missing params file fails before anything compiles', () => {
  const result = runInfra([primary, secondary], { missing: secondary })
  assert.equal(result.status, 1, result.stderr)
  assert.ok(result.stdout.includes(secondary), result.stdout)
  assert.deepEqual(result.calls, [])
})

for (const path of ['-leading.bicepparam', 'infra/params/with spaces.bicepparam']) {
  test(`the params compiler receives an absolute single argument for ${path}`, () => {
    const result = runInfra([path])
    assert.equal(result.status, 0, result.stderr)
    const compile = result.calls.find(({ kind }) => kind === 'compile')
    assert.deepEqual(compile.args, ['bicep', 'build-params', '--file', join(result.folder, path), '--outfile', join(result.compiled, 'params-0.json')])
    assert.deepEqual(result.calls.find(({ kind }) => kind === 'check').parameters, { $schema: 'deploymentParameters.json#', contentVersion: '1.0.0.0', parameters: { fixture: { value: 0 } } })
  })
}

for (const path of ['../outside.bicepparam', '../checkout-sibling/outside.bicepparam', 'linked.bicepparam']) {
  test(`the params compiler refuses a checkout escape through ${path}`, () => {
    const result = runInfra([path], { symlink: path === 'linked.bicepparam' ? path : undefined })
    assert.equal(result.status, 1, result.stderr)
    assert.match(result.stdout, /outside.*checkout/iu)
    assert.deepEqual(result.calls, [])
  })
}

for (const path of ['-leading.bicep', 'infra/with spaces.bicep']) {
  test(`the template compiler receives an absolute single argument for ${path}`, () => {
    const result = runInfra(undefined, { template: path })
    assert.equal(result.status, 0, result.stderr)
    assert.deepEqual(result.calls[0].args, ['bicep', 'build', '--file', join(result.folder, path), '--outfile', join(result.compiled, 'main.json')])
  })
}

test('the template compiler refuses a path outside the checkout before invoking the CLI', () => {
  const result = runInfra(undefined, { template: '../outside.bicep' })
  assert.equal(result.status, 1, result.stderr)
  assert.match(result.stdout, /outside.*checkout/iu)
  assert.deepEqual(result.calls, [])
  assert.equal(result.compiledFolders, 0)
})

for (const shape of ['wrapper', 'invalid-json', 'missing', 'root-null', 'null', '[]', 'false', '"value"']) {
  test(`compiled params with ${shape} shape fail before checking that file or later files`, () => {
    const result = runInfra([primary, secondary, third], { invalidFile: secondary, invalidShape: shape })
    assert.equal(result.status, 1, result.stderr)
    assert.ok(result.stdout.includes(secondary), result.stdout)
    assert.match(result.stdout, /invalid compiled infrastructure params/iu)
    assert.deepEqual(trail(result), ['template', `compile ${primary}`, 'check 0', `compile ${secondary}`])
  })
}
