// Decides what a run of a site's CI tests, from the answers of ci-scope and ci-tested-tree and the site's own config.
import { appendFileSync, existsSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const SEGMENTS = ['site', 'sql', 'infra']
// The template of the sites checks the sites it generates in the same run. No synced site has these files.
export const TEMPLATE_CHECKS = 'scripts/site-template/ci-checks.mjs'
export const TEMPLATE_MARK = 'template/template-only.txt'

function readScope({ full, segments, reason }) {
  if (!['true', 'false'].includes(full) || !reason) throw new Error('Missing or invalid scope decision')
  const chosen = JSON.parse(segments)
  if (!Array.isArray(chosen) || chosen.some((segment) => !SEGMENTS.includes(segment))) throw new Error('Invalid site test segments')
  return { full: full === 'true', segments: chosen, reason }
}

/**
 * What to run: the stages of site-checks, what they need, and why. `ownChecks` is the template's choice of its own checks, which
 * may need the packages of the API and the build even where no stage of a site does.
 */
export function selectRun({ event, scope, tested, accounts, ownChecks = () => ({ checks: [], needs: [] }) }) {
  let { full, segments, reason } = readScope(scope)
  // A push without a usable comparison still needs a full run, even if an older marker exists. A night compares nothing.
  const comparable = event === 'schedule' || (event === 'push' && scope.changed !== '')
  const reused = comparable && tested.reuse === 'true' && Boolean(tested.runUrl)
  if (reused) [full, segments, reason] = [false, [], `${tested.reason}. Reusing ${tested.runUrl}.`]
  const own = ownChecks({ event, full, segments, reused, changed: scope.changed })
  const wants = (segment) => full || segments.includes(segment)
  const stages = [
    ...(wants('site') ? ['site', 'browser'] : []),
    ...(accounts && wants('sql') ? ['sql'] : []),
    ...(wants('infra') ? ['infra'] : []),
    // A new advisory can fail a tree that passed, so a night that reuses a pass still asks for them.
    ...(full || (reused && event === 'schedule') ? ['audit'] : []),
    ...(own.checks.length > 0 ? ['template'] : []),
  ]
  const has = (...names) => names.some((name) => stages.includes(name))
  const site = has('site', 'template')
  const api = has('site', 'sql') || own.needs.includes('api')
  return {
    full, stages, reason: [reason, own.note].filter(Boolean).join(' '), 'template-checks': own.checks,
    packages: site || api, site, api, build: has('browser') || own.needs.includes('build'), sql: has('sql'),
  }
}

/** The template's choice of its own checks, or undefined in a site. A template that lost it must not pass without them. */
async function templateChoice(root) {
  const file = join(root, TEMPLATE_CHECKS)
  if (!existsSync(file)) {
    if (existsSync(join(root, TEMPLATE_MARK))) throw new Error(`${TEMPLATE_CHECKS} is missing, and ${TEMPLATE_MARK} says that this is the template`)
    return undefined
  }
  const { selectChecks } = await import(pathToFileURL(file))
  if (typeof selectChecks !== 'function') throw new Error(`${TEMPLATE_CHECKS} has no selectChecks`)
  return selectChecks
}

async function main(env) {
  const selectChecks = await templateChoice(realpathSync(process.cwd()))
  const run = selectRun({
    event: env.GITHUB_EVENT_NAME,
    scope: { full: env.SCOPE_FULL, segments: env.SCOPE_SEGMENTS, reason: env.SCOPE_REASON, changed: env.SCOPE_CHANGED ?? '' },
    tested: { reuse: env.TREE_REUSE, reason: env.TREE_REASON, runUrl: env.TREE_RUN_URL },
    accounts: env.HAS_ACCOUNTS === 'true', ownChecks: selectChecks,
  })
  const line = ([name, value]) => `${name}=${typeof value === 'string' ? value.replace(/[\r\n]+/gu, ' ') : JSON.stringify(value)}\n`
  appendFileSync(env.GITHUB_OUTPUT, Object.entries(run).map(line).join(''))
  const told = `${run.reason} Config, repository and history checks always run.`
  const template = run['template-checks'].length > 0 ? `\n\nChecks of the template: ${run['template-checks'].join(', ')}` : ''
  appendFileSync(env.GITHUB_STEP_SUMMARY, `### Scope\n\n${told}\n\nStages: ${run.stages.join(', ') || 'none'}${template}\n\n`)
  console.log(told)
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) await main(process.env)
