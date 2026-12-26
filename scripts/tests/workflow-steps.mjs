// Reads jobs, steps and scripts out of a workflow or action file by indentation, so a test can assert on one
// job and run one step's shell with stubs. Node built-ins only, because this repository has no Node toolchain.
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'

const indent = (line) => line.length - line.trimStart().length
const blank = (line) => line.trim() === ''

// The lines after lines[start] up to the first non-blank line indented no deeper than it.
function children(lines, start) {
  const depth = indent(lines[start])
  const body = []
  for (const line of lines.slice(start + 1)) {
    if (!blank(line) && indent(line) <= depth) break
    body.push(line)
  }
  while (body.length > 0 && blank(body.at(-1))) body.pop()
  return body
}

// The body of one job under jobs:, header excluded, with its original indentation.
export function jobBlock(workflowPath, jobId) {
  const lines = readFileSync(workflowPath, 'utf8').split('\n')
  const jobs = lines.indexOf('jobs:')
  if (jobs < 0) throw new Error(`${workflowPath} has no top-level jobs:`)
  const section = children(lines, jobs)
  const depth = Math.min(...section.filter((line) => !blank(line)).map(indent))
  const header = section.findIndex((line) => indent(line) === depth && line.trim() === `${jobId}:`)
  if (header < 0) throw new Error(`${workflowPath} has no job ${jobId}`)
  return `${children(section, header).join('\n')}\n`
}

// Each step of one job as its own block, from the text after its dash.
export function jobSteps(workflowPath, jobId) {
  return jobBlock(workflowPath, jobId).split(/^ {4}steps:\n/mu)[1].split(/^ {6}- /mu).slice(1)
}

// An expression for these contexts, with fromJSON failing on a missing value as it does on GitHub.
export const evaluate = (source, contexts) => runInNewContext(source.replace(/\.([A-Za-z_]\w*(?:-\w+)+)/gu, "['$1']"), {
  contains: (list, item) => list.includes(item), fromJSON: JSON.parse, ...contexts,
})

export function stepBlock(workflowPath, jobId, stepName) {
  const lines = jobBlock(workflowPath, jobId).split('\n')
  const start = lines.findIndex((line) => line.trim() === `- name: ${stepName}`)
  if (start < 0) throw new Error(`job ${jobId} has no step ${stepName}`)
  return `${children(lines, start).join('\n')}\n`
}

// The script of a `run: |` line, dedented to column zero.
function blockScript(lines, run) {
  const script = children(lines, run)
  const depth = Math.min(...script.filter((line) => !blank(line)).map(indent))
  return `${script.map((line) => line.slice(depth)).join('\n')}\n`
}

// The run: | script of the named step in one job.
export function stepScript(workflowPath, jobId, stepName) {
  const lines = jobBlock(workflowPath, jobId).split('\n')
  const start = lines.findIndex((line) => line.trim() === `- name: ${stepName}`)
  if (start < 0) throw new Error(`job ${jobId} has no step ${stepName}`)
  const step = children(lines, start)
  const run = step.findIndex((line) => /^run: \|-?$/u.test(line.trim()))
  if (run < 0) throw new Error(`step ${stepName} has no run: | block`)
  return blockScript(step, run)
}

// The script of the one run step of a composite action.
export function actionScript(actionPath) {
  const lines = readFileSync(actionPath, 'utf8').split('\n')
  const runs = lines.flatMap((line, index) => /^ +run: /u.test(line) ? [index] : [])
  if (runs.length !== 1) throw new Error(`${actionPath} has ${runs.length} run steps`)
  const inline = lines[runs[0]].trim().slice('run: '.length)
  return /^\|-?$/u.test(inline) ? blockScript(lines, runs[0]) : `${inline}\n`
}

// The steps of a composite action in order. `with` and `env` hold the values that stand on one line.
export function actionSteps(actionPath) {
  const source = readFileSync(actionPath, 'utf8').split(/^ {2}steps:\n/mu)[1]
  return source.split(/^ {4}- /mu).slice(1).map((block) => {
    const text = `      ${block}`
    const key = (name) => new RegExp(`^ {6}${name}: (?!\\||>)(.+)$`, 'mu').exec(text)?.[1]
    const map = (name) => Object.fromEntries([...(new RegExp(`^ {6}${name}:\\n((?: {8}.*\\n)+)`, 'mu').exec(text)?.[1] ?? '')
      .matchAll(/^ {8}([\w-]+): (?![|>])(.+)$/gmu)].map(([, item, value]) => [item, value.replace(/^'([^']*)'$/u, '$1')]))
    const condition = key('if') ?? /^ {6}if: >-\n((?: {8}.+\n)+)/mu.exec(text)?.[1].trim().replace(/\n +/gu, ' ')
    const lines = text.split('\n')
    const run = lines.findIndex((line) => /^ {6}run: \|$/u.test(line))
    return {
      text, id: key('id'), name: key('name')?.replace(/^'(.*)'$/u, '$1'), uses: key('uses'), with: map('with'), env: map('env'),
      if: condition?.replace(/^\$\{\{ (.+) \}\}$/u, '$1'), run: run < 0 ? key('run') : blockScript(lines, run),
    }
  })
}

// The names under inputs: or outputs: of a composite action, each with its own lines.
export function actionEntries(actionPath, section) {
  const lines = readFileSync(actionPath, 'utf8').split('\n')
  const start = lines.indexOf(`${section}:`)
  if (start < 0) return {}
  const body = children(lines, start)
  return Object.fromEntries(body.flatMap((line, index) =>
    indent(line) === 2 && !blank(line) ? [[line.trim().replace(/:$/u, ''), children(body, index).join('\n')]] : []))
}
