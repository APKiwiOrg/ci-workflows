// Run the site-config action's script against a fixture caller, and check how the site CI and the deploy use the action.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { actionEntries, actionScript, actionSteps, evaluate, jobBlock, jobSteps, stepBlock, stepScript } from './workflow-steps.mjs'

const actionFolder = fileURLToPath(new URL('../../.github/actions/site-config', import.meta.url))
const actionPath = join(actionFolder, 'action.yml')
const ciSteps = actionSteps(fileURLToPath(new URL('../../.github/actions/site-ci/action.yml', import.meta.url)))
const deployPath = fileURLToPath(new URL('../../.github/workflows/site-deploy.yml', import.meta.url))
const use = /uses: APKiwiOrg\/ci-workflows\/\.github\/actions\/site-config@([a-f0-9]{40}) # .+$/mu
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

describe('the site CI and the deploy read the config with the action', () => {
  for (const [label, steps] of [['the site CI', ciSteps.map(({ text }) => text)], ['the deploy guard', jobSteps(deployPath, 'guard')]]) {
    test(`${label} uses it after a checkout and a Node setup`, () => {
      const at = steps.findIndex((step) => use.test(step))
      assert.ok(at > 0, 'it uses the action')
      assert.match(steps[at], /^ *id: config$/mu)
      const checkout = steps.findIndex((step) => /^ *uses: actions\/checkout@/mu.test(step))
      const node = steps.findIndex((step) => /^ *uses: actions\/setup-node@/mu.test(step))
      assert.ok(checkout >= 0 && checkout < node && node < at)
      assert.match(steps[checkout], /^ +persist-credentials: false$/mu)
      assert.doesNotMatch(steps[checkout], /repository:/u)
      assert.match(steps[node], /^ +node-version-file: \.nvmrc$/mu)
      assert.match(steps[node], /^ +package-manager-cache: false$/mu)
      assert.doesNotMatch(steps.slice(0, at).join(''), /npm ci|cache: npm/u)
      assert.doesNotMatch(steps.join(''), /node scripts\/site-config\.mjs/u)
    })
  }

  test('the deploy reads the config of its selected SHA, and only once one is selected', () => {
    const steps = jobSteps(deployPath, 'guard')
    const selected = steps.findIndex((step) => /^ {8}id: ci$/mu.test(step))
    const reading = steps.slice(selected + 1)
    assert.equal(reading.length, 3)
    for (const step of reading) assert.match(step, /^ {8}if: steps\.ci\.outputs\.sha != ''$/mu)
    assert.match(reading[0], /^ {10}ref: \$\{\{ steps\.ci\.outputs\.sha \}\}$/mu)
    assert.doesNotMatch(ciSteps.map(({ text }) => text).join(''), /^ +ref:/mu)
  })

  test('the deploy guard passes on what the later jobs read', () => {
    for (const key of ['app-location', 'has-catalog', 'analytics']) {
      assert.ok(jobBlock(deployPath, 'guard').includes(`\n      ${key}: \${{ steps.config.outputs.${key} }}\n`), key)
    }
  })
})

describe('capabilities control the consumer steps', () => {
  test('nothing is selected without validated config, and the selection reads the accounts capability from it', () => {
    const [config, selection] = ['config', 'selection'].map((id) => ciSteps.findIndex((step) => step.id === id))
    assert.ok(config >= 0 && config < selection)
    // Without a status function GitHub runs the selection only after a config step that succeeded.
    for (const at of [config, selection]) assert.equal(ciSteps[at].if, undefined)
    assert.equal(ciSteps[selection].env.HAS_ACCOUNTS, '${{ steps.config.outputs.has-accounts }}')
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
