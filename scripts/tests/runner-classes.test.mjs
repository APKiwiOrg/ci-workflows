// Checks that every job on a caller's runner class waits for a runner check that covers its class.
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { jobBlock, stepBlock, stepScript } from './workflow-steps.mjs'

const folder = fileURLToPath(new URL('../../.github/workflows/', import.meta.url))
const siteConfig = join(folder, 'site-config.yml')
const configCall = /^ {4}uses: \.\/\.github\/workflows\/site-config\.yml$/mu
const checkStep = /^ {6}- name: Check runners$/mu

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
    test(`${name} ${id} needs a job that runs the runner check`, () => {
      assert.ok(runnerClass, `${name} ${id} reads one class with a fallback`)
      const { jobs } = workflows.find((workflow) => workflow.path === path)
      const checks = needs(block).filter((need) => configCall.test(jobs[need] ?? '') || checkStep.test(jobs[need] ?? ''))
      assert.ok(checks.length > 0, `${name} ${id} needs ${needs(block).join(', ') || 'nothing'}`)
    })
  }

  test('the two runner checks run the same script', () => {
    assert.equal(stepScript(siteConfig, 'config', 'Check runners'), stepScript(join(folder, 'stress-test.yml'), 'runners', 'Check runners'))
  })

  test('each runner check names every class the jobs behind it read', () => {
    const behindConfig = classJobs.filter(({ path }) =>
      Object.values(workflows.find((workflow) => workflow.path === path).jobs).some((block) => configCall.test(block)))
    const configClasses = checkedClasses(siteConfig, 'config')
    for (const { name, id, runnerClass } of behindConfig) assert.ok(configClasses.includes(runnerClass), `site-config checks ${name} ${id}`)
    assert.ok(behindConfig.length > 0)

    for (const { path, jobs } of workflows) {
      for (const [checkJob, block] of Object.entries(jobs).filter(([, block]) => checkStep.test(block))) {
        if (path === siteConfig) continue
        const classes = checkedClasses(path, checkJob)
        for (const { id, runnerClass } of classJobs.filter((job) => job.path === path && needs(job.block).includes(checkJob))) {
          assert.ok(classes.includes(runnerClass), `${path} ${checkJob} checks ${id}`)
        }
      }
    }
  })
})
