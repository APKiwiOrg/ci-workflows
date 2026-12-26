// Run the site-config action's script against a fixture caller, and check how both site workflows use the action.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { actionEntries, actionScript, evaluate, jobBlock, jobSteps, stepBlock, stepScript } from './workflow-steps.mjs'

const actionFolder = fileURLToPath(new URL('../../.github/actions/site-config', import.meta.url))
const actionPath = join(actionFolder, 'action.yml')
const ciPath = fileURLToPath(new URL('../../.github/workflows/site-ci.yml', import.meta.url))
const deployPath = fileURLToPath(new URL('../../.github/workflows/site-deploy.yml', import.meta.url))
// Each workflow, the job that reads the config, and the step that publishes its outputs.
const workflows = [[ciPath, 'scope'], [deployPath, 'guard']]
const use = /^ {8}uses: APKiwiOrg\/ci-workflows\/\.github\/actions\/site-config@([a-f0-9]{40}) # .+$/mu
const folders = []
const values = {
  'app-location': 'out', 'has-form': 'false', 'has-theme': 'false', 'has-accounts': 'false', 'has-catalog': 'false', analytics: 'none',
  'infra-params': '["infra/params/site.bicepparam","infra/params/preview.bicepparam"]',
}

function fixture() {
  const folder = mkdtempSync(join(tmpdir(), 'ciwf-example-site-'))
  folders.push(folder)
  mkdirSync(join(folder, 'scripts'))
  writeFileSync(join(folder, 'output'), '')
  return folder
}

function run(folder, script, env = {}) {
  return spawnSync('bash', ['-e', '-c', script], {
    cwd: folder, encoding: 'utf8',
    env: { PATH: process.env.PATH, GITHUB_OUTPUT: join(folder, 'output'), ...env },
  })
}

function readConfig(output = values, options = {}) {
  const folder = fixture()
  if (!options.missing) {
    writeFileSync(join(folder, 'scripts/site-config.mjs'), [
      "import { appendFileSync } from 'node:fs'",
      "if (process.argv.slice(2).join(' ') !== '--github-output') process.exit(2)",
      `appendFileSync(process.env.GITHUB_OUTPUT, ${JSON.stringify(Object.entries(output).map(([key, value]) => `${key}=${value}\n`).join('') + (options.extra ?? ''))})`,
      `process.exit(${options.exit ?? 0})`,
    ].join('\n'))
  }
  const result = run(folder, actionScript(actionPath), { GITHUB_ACTION_PATH: actionFolder })
  return { ...result, output: readFileSync(join(folder, 'output'), 'utf8') }
}

function condition(path, jobId, name, outputs) {
  const source = stepBlock(path, jobId, name).match(/^ {8}if: (.+)$/mu)?.[1]
  assert.ok(source, `${name} has a capability condition`)
  return evaluate(source, { needs: { guard: { outputs } } })
}

function fixtureOutputs(config) {
  const result = readConfig(config)
  assert.equal(result.status, 0, result.stderr)
  return Object.fromEntries(result.output.trim().split('\n').map((line) => {
    const separator = line.indexOf('=')
    return [line.slice(0, separator), line.slice(separator + 1)]
  }))
}

afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true })
})

describe('the config action', () => {
  test('the fixture CLI exports all seven validated outputs', () => {
    const result = readConfig()
    assert.equal(result.status, 0, result.stderr)
    const outputs = actionEntries(actionPath, 'outputs')
    assert.deepEqual(Object.keys(outputs).sort(), Object.keys(values).sort())
    for (const [key, value] of Object.entries(values)) {
      assert.ok(result.output.includes(`${key}=${value}\n`))
      assert.ok(outputs[key].includes(`value: \${{ steps.config.outputs.${key} }}`), key)
    }
    const source = readFileSync(actionPath, 'utf8')
    assert.match(source, /^ {4}- id: config$/mu)
    assert.doesNotMatch(source, /npm ci|cache: npm|secrets\.|environment:/u)
    assert.doesNotMatch(actionScript(actionPath), /\$\{\{/u)
    assert.equal(actionScript(actionPath).match(/node scripts\/site-config\.mjs --github-output/gu)?.length, 1)
  })

  test('accepts the alternate framework and capability values', () => {
    assert.equal(readConfig({
      'app-location': 'build/client', 'has-form': 'true', 'has-theme': 'true', 'has-accounts': 'true', 'has-catalog': 'true', analytics: 'cloudflare',
      'infra-params': '["infra/params/site.bicepparam"]',
    }).status, 0)
  })

  test('a missing CLI fails with its path', () => {
    const result = readConfig(values, { missing: true })
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /scripts\/site-config\.mjs/u)
  })

  test('a failed CLI cannot publish even otherwise valid outputs', () => {
    assert.notEqual(readConfig(values, { exit: 7 }).status, 0)
  })

  for (const key of Object.keys(values).filter((key) => key !== 'has-catalog')) {
    test(`missing ${key} fails with a reason`, () => {
      const output = { ...values }
      delete output[key]
      const result = readConfig(output)
      assert.notEqual(result.status, 0)
      assert.ok(result.stderr.includes(key), result.stderr)
    })
  }

  for (const [key, invalid] of [
    ['app-location', 'dist'], ['has-form', 'TRUE'], ['has-theme', '0'], ['has-accounts', 'TRUE'],
    ['has-catalog', 'TRUE'], ['has-catalog', ''], ['analytics', 'other'],
    ['infra-params', 'not-json'], ['infra-params', '{}'], ['infra-params', '[]'],
    ['infra-params', '[null]'], ['infra-params', '["/tmp/site.bicepparam"]'],
    ['infra-params', '["../site.bicepparam"]'], ['infra-params', '["infra/../site.bicepparam"]'],
    ['infra-params', '["infra/site.json"]'], ['infra-params', '["infra/site.bicepparam", "infra/preview.bicepparam"]'],
  ]) {
    test(`rejects invalid ${key} ${invalid}`, () => {
      const result = readConfig({ ...values, [key]: invalid })
      assert.notEqual(result.status, 0)
      assert.ok(result.stderr.includes(key), result.stderr)
    })
  }

  test('duplicate config values cannot hide an invalid first value', () => {
    const result = readConfig({ ...values, 'app-location': 'dist' }, { extra: 'app-location=out\n' })
    assert.notEqual(result.status, 0)
  })
})

describe('both site workflows read the config with the action', () => {
  for (const [path, jobId] of workflows) {
    test(`${path.split('/').at(-1)} uses it after a checkout and a Node setup`, () => {
      const steps = jobSteps(path, jobId)
      const at = steps.findIndex((step) => use.test(step))
      assert.ok(at > 0, 'the job uses the action')
      assert.match(steps[at], /^ {8}id: config$/mu)
      const checkout = steps.findIndex((step) => /^(?: {8})?uses: actions\/checkout@/mu.test(step))
      const node = steps.findIndex((step) => /^(?: {8})?uses: actions\/setup-node@/mu.test(step))
      assert.ok(checkout >= 0 && checkout < node && node < at)
      assert.match(steps[checkout], /^ {10}persist-credentials: false$/mu)
      assert.doesNotMatch(steps[checkout], /repository:/u)
      assert.match(steps[node], /^ {10}node-version-file: \.nvmrc$/mu)
      assert.match(steps[node], /^ {10}package-manager-cache: false$/mu)
      assert.doesNotMatch(steps.slice(0, at).join(''), /npm ci|cache: npm/u)
      assert.doesNotMatch(readFileSync(path, 'utf8'), /node scripts\/site-config\.mjs/u)
      assert.match(jobBlock(path, jobId), /^ {6}contents: read$/mu)
      assert.match(jobBlock(path, jobId), /^ {4}runs-on: ubuntu-slim$/mu)
    })
  }

  test('both pin the same validation', () => {
    const [ci, deploy] = workflows.map(([path, jobId]) => jobSteps(path, jobId).join('').match(use)?.[1])
    assert.ok(ci)
    assert.equal(deploy, ci)
  })

  test('the deploy reads the config of its selected SHA, and only once one is selected', () => {
    const steps = jobSteps(deployPath, 'guard')
    const selected = steps.findIndex((step) => /^ {8}id: ci$/mu.test(step))
    const reading = steps.slice(selected + 1)
    assert.equal(reading.length, 3)
    for (const step of reading) assert.match(step, /^ {8}if: steps\.ci\.outputs\.sha != ''$/mu)
    assert.match(reading[0], /^ {10}ref: \$\{\{ steps\.ci\.outputs\.sha \}\}$/mu)
    assert.doesNotMatch(jobSteps(ciPath, 'scope').join(''), /^ {10}ref:/mu)
  })

  for (const [path, jobId, keys] of [
    [ciPath, 'scope', ['app-location', 'has-theme', 'has-accounts', 'has-catalog', 'analytics', 'infra-params']],
    [deployPath, 'guard', ['app-location', 'has-catalog', 'analytics']],
  ]) {
    test(`the ${jobId} job passes on ${keys.join(', ')}`, () => {
      for (const key of keys) assert.ok(jobBlock(path, jobId).includes(`\n      ${key}: \${{ steps.config.outputs.${key} }}\n`), key)
    })
  }
})

describe('capabilities control the consumer steps', () => {
  test('no test job starts without validated config', () => {
    assert.match(jobBlock(ciPath, 'site'), /^ {4}needs: scope$/mu)
    // Without a status function GitHub runs the job only after a Scope job that succeeded.
    assert.doesNotMatch(jobBlock(ciPath, 'site').match(/^ {4}if: .+$/mu)?.[0] ?? '', /always\(|failure\(|cancelled\(/u)
    const config = jobSteps(ciPath, 'scope').find((step) => use.test(step))
    assert.doesNotMatch(config, /^ {8}(?:if|continue-on-error):/mu)
    assert.ok(jobBlock(ciPath, 'scope').indexOf('actions/site-config@') < jobBlock(ciPath, 'scope').indexOf('- name: Validate selection\n'))
  })

  test('the selection reads the accounts and catalog capabilities from the config', () => {
    const selection = stepBlock(ciPath, 'scope', 'Validate selection')
    for (const [name, key] of [['HAS_ACCOUNTS', 'has-accounts'], ['HAS_CATALOG', 'has-catalog']]) {
      assert.ok(selection.includes(`\n          ${name}: \${{ steps.config.outputs.${key} }}\n`), name)
    }
  })

  test('a green pre-catalog rollback skips snapshot capture and runs the ordinary build', () => {
    const legacy = { ...values }
    delete legacy['has-catalog']
    const outputs = fixtureOutputs(legacy)
    assert.deepEqual(outputs, { ...legacy, 'has-catalog': 'false' })
    assert.equal(condition(deployPath, 'build', 'Capture catalog snapshot', outputs), false)
    assert.equal(condition(deployPath, 'build', 'Install Chromium', outputs), false)
    assert.equal(condition(deployPath, 'build', 'Build site', outputs), true)

    const folder = fixture()
    writeFileSync(join(folder, 'npm'), '#!/bin/sh\nprintf "%s\\n" "$*"\n', { mode: 0o700 })
    const result = run(folder, stepScript(deployPath, 'build', 'Build site'), {
      PATH: `${folder}:${process.env.PATH}`, BUILD_COMMAND: 'npm run build',
    })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout, 'run build\n')
  })

  test('deploy keeps both analytics capability paths', () => {
    const deploy = fixtureOutputs(values)
    assert.equal(condition(deployPath, 'build', 'Build site with analytics', deploy), false)
    assert.equal(condition(deployPath, 'build', 'Build site with analytics', { ...deploy, analytics: 'cloudflare' }), true)
    assert.equal(condition(deployPath, 'build', 'Build site', deploy), true)
    assert.doesNotMatch(stepBlock(deployPath, 'build', 'Build site'), /inputs\.analytics-token|VITE_CLOUDFLARE_ANALYTICS_TOKEN/u)
  })

  test('deploy discovers an api directory independently of form capability', () => {
    const folder = fixture()
    const script = stepScript(deployPath, 'deploy', 'Detect api')
    assert.equal(run(folder, script).status, 0)
    assert.equal(readFileSync(join(folder, 'output'), 'utf8'), 'location=\n')
    mkdirSync(join(folder, 'api'))
    writeFileSync(join(folder, 'output'), '')
    assert.equal(run(folder, script).status, 0)
    assert.equal(readFileSync(join(folder, 'output'), 'utf8'), 'location=api\n')
  })
})
