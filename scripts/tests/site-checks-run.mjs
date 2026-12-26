// Runs the site-checks action against a fixture site, with a stand-in for the site's scripts/side-by-side.mjs.
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { actionEntries, actionScript } from './workflow-steps.mjs'

const actionFolder = fileURLToPath(new URL('../../.github/actions/site-checks', import.meta.url))
export const actionPath = join(actionFolder, 'action.yml')
const folders = []

// Runs the steps in the order listed, each after what it needs, and records what it was asked for.
const sideBySide = `
import { spawnSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
export const machineCores = () => Number(process.env.STUB_CORES || 16)
export async function runSteps(steps, { title, cores }) {
  if (new Set(steps.map(({ name }) => name)).size !== steps.length) throw new Error('two steps have the same name')
  const results = new Map()
  const told = []
  const waiting = [...steps]
  while (waiting.length > 0) {
    const next = waiting.findIndex(({ needs = [] }) => needs.every((need) => results.has(need)))
    if (next < 0) throw new Error('a step waits for no step: ' + waiting.map(({ name }) => name))
    const [{ run, ...step }] = waiting.splice(next, 1)
    const granted = Number(process.env.STUB_GRANT || Math.min(step.cores ?? 1, cores))
    let result = 'not run'
    if ((step.needs ?? []).every((need) => results.get(need) === 'passed')) {
      result = await run({
        cores: granted,
        log: (text) => console.log(text),
        exec: async ({ command, args, env }) => {
          const { status } = spawnSync(command, args, { env: { ...process.env, ...env }, stdio: 'inherit' })
          if (status !== 0) throw new Error([command, ...args].join(' '))
        },
      }).then(() => 'passed', (error) => { console.log(error.message); return 'failed' })
    }
    results.set(step.name, result)
    told.push({ ...step, granted, result })
  }
  writeFileSync(process.env.STEPS, JSON.stringify({ title, cores, steps: told }))
  return told.every(({ result }) => result === 'passed') ? 0 : 1
}
`

/** A scratch folder with an empty site in `site`. */
export function fixtureSite(files = {}) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'ciwf-site-checks-')))
  folders.push(base)
  const site = join(base, 'site')
  mkdirSync(join(site, 'scripts'), { recursive: true })
  for (const [path, content] of Object.entries({ 'package.json': '{"type":"module","scripts":{}}', 'scripts/side-by-side.mjs': sideBySide, ...files })) {
    mkdirSync(dirname(join(site, path)), { recursive: true })
    writeFileSync(join(site, path), content)
  }
  return { base, site }
}

export function removeFixtures() {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true })
}

/** Runs the action as its action.yml wires these inputs, with the stubs of `bin` ahead on PATH. */
export function runAction({ base, site }, inputs, { env = {}, bin } = {}) {
  const declared = actionEntries(actionPath, 'inputs')
  for (const name of Object.keys(inputs)) if (!Object.hasOwn(declared, name)) throw new Error(`site-checks has no input ${name}`)
  const value = (name) => inputs[name] ?? /^ {4}default: (.*)$/mu.exec(declared[name])?.[1].replace(/^'(.*)'$/u, '$1') ?? ''
  const wired = Object.fromEntries([...readFileSync(actionPath, 'utf8').matchAll(/^ {8}([A-Z0-9_]+): \$\{\{ inputs\.([\w-]+) \}\}$/gmu)]
    .map(([, variable, name]) => [variable, value(name)]))
  const steps = join(base, 'steps.json')
  rmSync(steps, { force: true })
  const result = spawnSync('bash', ['-e', '-c', actionScript(actionPath)], {
    cwd: site, encoding: 'utf8',
    env: { PATH: bin ? `${bin}:${process.env.PATH}` : process.env.PATH, GITHUB_ACTION_PATH: actionFolder, STEPS: steps, ...wired, ...env },
  })
  return { ...result, ...(existsSync(steps) ? JSON.parse(readFileSync(steps, 'utf8')) : {}) }
}
