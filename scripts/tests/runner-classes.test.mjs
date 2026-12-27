// Checks that every job on a caller's runner class starts with the runner check or waits for it, that the site CI starts with it
// too, and runs that check.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { actionSteps, jobBlock, jobSteps, stepBlock, stepScript } from './workflow-steps.mjs'

const folder = fileURLToPath(new URL('../../.github/workflows/', import.meta.url))
const checkStep = /^ {6}- name: Check runners$/mu
// Every job that checks the runners, with the classes it has to name.
const checkers = [
  ['site-deploy.yml', 'guard', ['build', 'deploy']],
  ['stress-test.yml', 'runners', ['stress']],
]

// The calling job reads the class, so the action is told its value and checks it as its first step.
const siteCiCheck = actionSteps(fileURLToPath(new URL('../../.github/actions/site-ci/action.yml', import.meta.url)))[0]

function jobIds(path) {
  const lines = readFileSync(path, 'utf8').split('\n')
  return lines.slice(lines.indexOf('jobs:') + 1)
    .map((line) => /^ {2}([\w-]+):$/u.exec(line)?.[1])
    .filter(Boolean)
}

function needs(block) {
  const value = /^ {4}needs: (.+)$/mu.exec(block)?.[1] ?? ''
  return value.replace(/^\[|\]$/gu, '').split(',').map((id) => id.trim()).filter(Boolean)
}

const workflows = readdirSync(folder).filter((name) => name.endsWith('.yml')).map((name) => {
  const path = join(folder, name)
  const jobs = Object.fromEntries(jobIds(path).map((id) => [id, jobBlock(path, id)]))
  return { name, path, jobs }
})

const classOf = (block) => /^ {4}runs-on: \$\{\{ vars\.CI_RUNNER_([A-Z]+) \|\| /mu.exec(block)?.[1]
const classJobs = workflows.flatMap(({ name, path, jobs }) =>
  Object.entries(jobs).filter(([, block]) => /vars\.CI_RUNNER_/u.test(block.match(/^ {4}runs-on: .+$/mu)?.[0] ?? ''))
    .map(([id, block]) => ({ name, path, id, block, runnerClass: classOf(block) })))

function checkedClasses(path, jobId) {
  const block = stepBlock(path, jobId, 'Check runners')
  const classes = /^ {10}CLASSES: (.+)$/mu.exec(block)?.[1].split(' ').map((name) => name.toUpperCase()) ?? []
  for (const name of classes) {
    assert.ok(block.includes(`\n          CI_RUNNER_${name}: \${{ vars.CI_RUNNER_${name} }}\n`), `${path} passes CI_RUNNER_${name}`)
  }
  return classes
}

describe('runner classes', () => {
  test('some jobs read a runner class', () => {
    assert.ok(classJobs.length > 0)
  })

  for (const { name, id, block, runnerClass, path } of classJobs) {
    test(`${name} ${id} starts with the runner check or needs a job that runs it`, () => {
      assert.ok(runnerClass, `${name} ${id} reads one class with a fallback`)
      if (/^name: Check runners\n/u.test(jobSteps(path, id)[0])) return
      const { jobs } = workflows.find((workflow) => workflow.path === path)
      const checks = needs(block).filter((need) => checkStep.test(jobs[need] ?? ''))
      assert.ok(checks.length > 0, `${name} ${id} needs ${needs(block).join(', ') || 'nothing'}`)
      // A status function would start the job after a check that failed.
      assert.doesNotMatch(block.match(/^ {4}if: .+$/mu)?.[0] ?? '', /always\(|failure\(|cancelled\(/u)
    })
  }

  test('every workflow with a runner check is listed here with its classes', () => {
    const found = workflows.flatMap(({ name, jobs }) => Object.entries(jobs).filter(([, block]) => checkStep.test(block)).map(([id]) => `${name} ${id}`))
    assert.deepEqual(found.sort(), checkers.map(([name, id]) => `${name} ${id}`).sort())
  })

  for (const [name, id, classes] of checkers) {
    const path = join(folder, name)
    test(`the runner check of ${name} names its classes, reading each variable only through env`, () => {
      assert.deepEqual(checkedClasses(path, id), classes.map((item) => item.toUpperCase()))
      const block = stepBlock(path, id, 'Check runners')
      assert.match(block, /^ {10}GH_TOKEN: \$\{\{ github\.token \}\}$/mu)
      assert.doesNotMatch(block, /^ {8}(?:if|continue-on-error):/mu)
      assert.doesNotMatch(stepScript(path, id, 'Check runners'), /\$\{\{/u)
      assert.doesNotMatch(readFileSync(path, 'utf8'), /^ {6}runner:$/mu)
    })
  }

  test('each runner check names the class of its own job and of every job behind it', () => {
    let covered = 0
    for (const [name, checkJob] of checkers) {
      const path = join(folder, name)
      const classes = checkedClasses(path, checkJob)
      for (const { id, runnerClass } of classJobs.filter((job) => job.path === path && (job.id === checkJob || needs(job.block).includes(checkJob)))) {
        assert.ok(classes.includes(runnerClass), `${name} ${checkJob} checks ${id}`)
        covered += 1
      }
    }
    assert.equal(covered, classJobs.length)
  })

  test('the deploy guard stays hosted, so the check comes before every runner a deploy uses', () => {
    assert.match(jobBlock(join(folder, 'site-deploy.yml'), 'guard'), /^ {4}runs-on: ubuntu-slim$/mu)
  })

  test('the site CI starts with the check of the class that its caller names', () => {
    assert.equal(siteCiCheck.name, 'Check runners')
    assert.equal(siteCiCheck.if, undefined)
    assert.deepEqual(siteCiCheck.env, { GH_TOKEN: '${{ github.token }}', CLASSES: 'heavy', CI_RUNNER_HEAVY: '${{ inputs.runner }}' })
  })

  test('each runner check runs the same script', () => {
    const [first, ...others] = [siteCiCheck.run, ...checkers.map(([name, id]) => stepScript(join(folder, name), id, 'Check runners'))]
    assert.equal(others.length, 2)
    for (const other of others) assert.equal(other, first)
  })

  test('the check runs before anything else a runners job does, and before the deploy picks a commit', () => {
    for (const [name, id] of checkers.filter(([, id]) => id !== 'guard')) {
      assert.match(jobSteps(join(folder, name), id)[0], /^name: Check runners\n/u, name)
    }
    const guard = jobSteps(join(folder, 'site-deploy.yml'), 'guard').map((step) => step.split('\n')[0])
    assert.deepEqual(guard.slice(0, 3), ['name: Refuse unless explicitly enabled', 'name: Check runners', 'name: Select the green main SHA to deploy'])
  })
})

describe('the runner check', () => {
  const bin = mkdtempSync(join(tmpdir(), 'ciwf-runners-'))
  writeFileSync(join(bin, 'gh'), '#!/bin/sh\necho "$VISIBILITY"\n', { mode: 0o755 })
  after(() => rmSync(bin, { recursive: true, force: true }))
  const check = (value, visibility, variable = 'CI_RUNNER_BUILD') =>
    spawnSync('bash', ['-e', '-c', siteCiCheck.run], {
      encoding: 'utf8',
      env: { PATH: `${bin}:${process.env.PATH}`, VISIBILITY: visibility, GITHUB_REPOSITORY: 'owner/site', CLASSES: 'light build database heavy deploy', [variable]: value },
    })

  for (const value of ['', 'ubuntu-26.04', 'ubuntu-26.04-arm', 'ubuntu-slim']) {
    test(`accepts ${JSON.stringify(value)} from a public caller`, () => {
      assert.equal(check(value, 'public').status, 0)
    })
  }

  for (const visibility of ['private', 'internal']) {
    test(`accepts a packed provider label from a ${visibility} caller`, () => {
      assert.equal(check('machine/cpu=2/tenancy=spot', visibility).status, 0)
    })
  }

  test('refuses a packed provider label from a public caller', () => {
    const result = check('machine/cpu=2/tenancy=spot', 'public')
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /CI_RUNNER_BUILD names a paid runner/u)
  })

  for (const value of ['self-hosted', 'light', 'linux', '[self-hosted]', 'machine', 'machine/cpu=2/tenancy=spot extra', 'ubuntu-latest', 'ubuntu-slim-arm']) {
    test(`refuses ${JSON.stringify(value)} from a private caller`, () => {
      const result = check(value, 'private')
      assert.notEqual(result.status, 0)
      assert.match(result.stderr, /CI_RUNNER_BUILD must be empty/u)
    })
  }

  for (const item of ['LIGHT', 'BUILD', 'DATABASE', 'HEAVY', 'DEPLOY']) {
    test(`checks CI_RUNNER_${item}`, () => {
      assert.notEqual(check('self-hosted', 'private', `CI_RUNNER_${item}`).status, 0)
    })
  }
})
