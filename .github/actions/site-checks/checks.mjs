// The checks of a site by stage, run side by side by the site's own scripts/side-by-side.mjs. One failure never hides another.
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const BICEP_FILE = 'infra/main.bicep'

const npm = (...args) => ({ command: 'npm', args })
const runs = (...args) => ({ exec }) => exec(npm(...args))
// Ahead of the number in the config, which suits a machine that the suite has to itself. An option and not
// VITEST_MAX_WORKERS, which would also reach every Vitest that a test starts.
const workers = (cores) => ['--', `--maxWorkers=${cores}`]

/** How many cores each kind of step takes. A step counts what it really starts, or the steps beside it starve and run into their time limits. */
function shares(cores) {
  // Each `single` step fills one core and holds up to 4 GB, which is all that a machine with two cores has for it.
  if (cores < 8) {
    const single = { cores: 2, leastCores: 2 }
    // The longest estimate goes first, so the memory of SQL Server is free again before lint needs it.
    return { single, lint: single, suite: { cores: 4, leastCores: 2 }, sql: { cores: 4, leastCores: 2, seconds: 600 }, browser: { cores, leastCores: 2 } }
  }
  return {
    single: {},
    // A site lints in up to three processes, two of them with a type program of the whole site.
    lint: { cores: 5, leastCores: 5 },
    suite: { cores: 4, leastCores: 2 },
    // Six workers of the suite beside SQL Server.
    sql: { cores: 6, leastCores: 4 },
    browser: { cores, leastCores: cores },
  }
}

/** Runs each command even when one before it failed, and then names every failure. */
async function each(commands, { exec, log }) {
  const failed = []
  for (const [name, command] of commands) {
    await exec(command).catch((error) => { failed.push(name); log(error.message) })
  }
  if (failed.length > 0) throw new Error(`Failed: ${failed.join(', ')}`)
}

function lintAndTypes({ scripts, share }) {
  // `lint` and `typecheck` write the route types into one folder. They run beside each other only where `typegen` is
  // all that their pre scripts do, because --ignore-scripts passes over every pre and post script, nested ones too.
  const onlyTypegen = (name) => ['npm run typegen', scripts.typegen].includes(scripts[name])
  const typesApart = 'typegen' in scripts && onlyTypegen('prelint') && onlyTypegen('pretypecheck')
    && !('postlint' in scripts) && !('posttypecheck' in scripts) && !/\b(?:npm|typegen)\b/u.test(`${scripts.lint} ${scripts.typecheck}`)
  if (!typesApart) {
    return [{
      name: 'lint and types', seconds: 115, ...share.lint,
      run: (context) => each([['lint', npm('run', 'lint')], ['typecheck', npm('run', 'typecheck')]], context),
    }]
  }
  return [
    { name: 'route types', seconds: 3, run: runs('run', 'typegen') },
    { name: 'lint', needs: ['route types'], seconds: 90, ...share.lint, run: runs('run', '--ignore-scripts', 'lint') },
    { name: 'types', needs: ['route types'], seconds: 25, ...share.single, run: runs('run', '--ignore-scripts', 'typecheck') },
  ]
}

function shellTests(root) {
  return async (context) => {
    const folder = join(root, 'scripts/tests')
    const tests = existsSync(folder) ? readdirSync(folder).filter((name) => name.endsWith('.test.sh')).sort() : []
    if (tests.length === 0) throw new Error('scripts/tests holds no *.test.sh')
    await each(tests.map((name) => [name, { command: 'sh', args: [`scripts/tests/${name}`] }]), context)
  }
}

function siteSteps({ root, env, scripts, share }) {
  const drawsCards = env.HAS_CATALOG === 'true'
  return [
    ...lintAndTypes({ scripts, share }),
    {
      // The card tests of a catalog draw in Chromium.
      name: 'unit', needs: drawsCards ? ['browser packages'] : [], seconds: 35, ...share.suite,
      run: ({ exec, cores }) => exec({ ...npm('test', ...workers(cores)), env: { VITE_CLOUDFLARE_ANALYTICS_TOKEN: env.ANALYTICS_TEST_TOKEN } }),
    },
    ...(existsSync(join(root, 'api')) ? [
      { name: 'api types', seconds: 15, ...share.single, run: runs('run', 'typecheck', '--prefix', 'api') },
      { name: 'api unit', seconds: 12, ...share.suite, run: ({ exec, cores }) => exec(npm('test', '--prefix', 'api', ...workers(cores))) },
    ] : []),
    ...(env.HAS_THEME === 'true' ? [{ name: 'theme', run: runs('run', 'check:theme') }] : []),
    // A package of its own with its own lockfile, which the weekly import runs.
    ...(existsSync(join(root, 'importer/package.json')) ? [{
      name: 'importer', seconds: 25, ...share.single,
      async run({ exec }) {
        await exec(npm('ci', '--prefix', 'importer', '--ignore-scripts'))
        await exec(npm('test', '--prefix', 'importer'))
      },
    }] : []),
    // Its tests load the packages of the importer.
    ...(existsSync(join(root, 'catalog-mcp/package.json')) ? [{
      name: 'catalog mcp', needs: ['importer'], seconds: 10, ...share.single,
      async run({ exec }) {
        await exec(npm('ci', '--prefix', 'catalog-mcp', '--ignore-scripts'))
        await exec(npm('test', '--prefix', 'catalog-mcp'))
      },
    }] : []),
    { name: 'shell tests', seconds: 20, run: shellTests(root) },
  ]
}

function browserSteps({ env, share }) {
  return [{
    // Less than any other step's estimate, so it comes last. It fills the machine, and would hold back the checks that fail sooner.
    name: 'browser', needs: ['browser packages'], seconds: 0, timeout: 1200, ...share.browser,
    run: ({ exec, cores }) => exec({
      ...npm('run', 'test:e2e'), env: { VITE_CLOUDFLARE_ANALYTICS_TOKEN: env.ANALYTICS_TEST_TOKEN, E2E_WORKERS: String(cores) },
    }),
  }]
}

// The packages bring the fonts that text is measured in. The wait fills no core, and the unit tests start late where it takes one.
const packageSteps = ({ env }) => [
  { name: 'browser packages', seconds: 20, timeout: 330, cores: 0, leastCores: 0, run: ({ exec }) => exec({ command: 'sh', args: [env.CHROMIUM, 'wait'] }) },
]

/** Runs the SQL suite of a site against the servers of site-sql, and gives their memory back. */
const sqlTests = (env) => async ({ exec }) => {
  const servers = (command) => exec({ command: 'bash', args: [env.SQL, command] })
  try {
    await servers('wait')
    await exec({
      ...npm('run', 'test:sql', '--prefix', 'api'),
      // UseDevelopmentStorage=true is the storage SDK's emulator shorthand, so no emulator key is written here.
      env: { ACCOUNTS_SQL_TEST_SERVER: readFileSync(env.SQL_CONNECTION, 'utf8').trim(), MEDIA_BLOB_TEST_CONNECTION: 'UseDevelopmentStorage=true' },
    })
  } catch (error) {
    await servers('look').catch(() => {})
    throw error
  } finally {
    await servers('stop').catch(() => {})
  }
}

const sqlSteps = ({ env, share }) => [{ name: 'sql', seconds: 80, ...share.sql, run: sqlTests(env) }]

function infraSteps({ root, env }) {
  const inside = (path, label) => {
    if (!path.startsWith(`${root}${sep}`)) throw new Error(`${label} resolves outside checkout`)
    return path
  }
  const fileInside = (path, label, missing) => {
    const absolute = inside(resolve(root, path), `${label}: ${path}`)
    if (!existsSync(absolute) || !statSync(absolute).isFile()) throw new Error(`${missing}: ${path}`)
    return inside(realpathSync(absolute), `${label}: ${path}`)
  }
  return [{
    name: 'infra', seconds: 20,
    async run({ exec }) {
      const doing = (what, command) => exec(command).catch((error) => { throw new Error(`${what}\n${error.message}`) })
      const template = fileInside(BICEP_FILE, 'Infrastructure template path', 'Missing infrastructure template')
      const params = JSON.parse(env.INFRA_PARAMS)
      const sources = params.map((path) => fileInside(path, 'Infrastructure params path', 'Missing infrastructure params file'))
      // mkdtemp makes the folder for this user alone.
      const folder = mkdtempSync(join(tmpdir(), 'site-infra-'))
      const main = join(folder, 'main.json')
      await doing(`Infrastructure template compilation failed: ${BICEP_FILE}`,
        { command: 'az', args: ['bicep', 'build', '--file', template, '--outfile', main] })
      for (const [index, path] of params.entries()) {
        const compiled = join(folder, `params-${index}.json`)
        await doing(`Infrastructure params compilation failed: ${path}`,
          { command: 'az', args: ['bicep', 'build-params', '--file', sources[index], '--outfile', compiled] })
        checkCompiled(compiled, path)
        await doing(`Infrastructure policy failed for params file: ${path}`,
          { command: process.execPath, args: ['scripts/check-infra.mjs', main, compiled] })
      }
    },
  }]
}

function checkCompiled(compiled, path) {
  try {
    const parameters = JSON.parse(readFileSync(compiled, 'utf8'))?.parameters
    if (parameters === null || typeof parameters !== 'object' || Array.isArray(parameters)) throw new Error('Expected a parameters object.')
  } catch (error) {
    throw new Error(`Invalid compiled infrastructure params file for ${path}: ${error.message}`, { cause: error })
  }
}

// Production dependencies fail at high, every dependency at critical. A high advisory in dev tooling alone, such as a ReDoS
// in a build tool's glob matcher fed only repository paths, reaches no deployed code, so it waits for the weekly
// osv-scanner report instead of blocking every site. Critical ones, malware included, still fail here wherever they sit.
// npm audit reads the lockfile, so it needs no install.
function auditSteps({ root }) {
  // A catalog site's importer and MCP server are packages of their own, each with its own lockfile.
  const folders = ['', 'api', 'importer', 'catalog-mcp'].filter((folder) => folder === '' || existsSync(join(root, folder)))
  return [{
    name: 'audit', seconds: 5,
    run: (context) => each(folders.flatMap((folder) => [['--omit=dev', '--audit-level=high'], ['--audit-level=critical']].map((flags) => {
      const args = ['audit', ...flags, ...(folder ? ['--prefix', folder] : [])]
      return [`npm ${args.join(' ')}`, npm(...args)]
    })), context),
  }]
}

/** The template's own checks, from the file that only its checkout has. */
async function templateChecks(root, env, stages) {
  const { planChecks } = await import(pathToFileURL(join(root, 'scripts/site-template/ci-checks.mjs')))
  return planChecks({
    root, stages, checks: JSON.parse(env.TEMPLATE_CHECKS), folder: join(env.RUNNER_TEMP, 'new-sites'), built: env.BUILT === 'true',
    chromium: { command: 'sh', args: [env.CHROMIUM, 'wait'] }, sqlTests: sqlTests(env),
  })
}

const STAGES = { site: siteSteps, browser: browserSteps, sql: sqlSteps, infra: infraSteps, audit: auditSteps, template: ({ template }) => template }

/** Every step of these stages on a machine with this many cores. `template` holds the steps of the template stage. */
export function planSteps(stages, { root, env, cores, template }) {
  if (!Array.isArray(stages) || stages.length === 0 || stages.some((stage) => !Object.hasOwn(STAGES, stage))) {
    throw new Error(`stages must name some of ${Object.keys(STAGES).join(', ')}: ${JSON.stringify(stages)}`)
  }
  const { scripts } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  const measures = stages.includes('browser') || (stages.includes('site') && env.HAS_CATALOG === 'true')
  return [...(measures ? packageSteps({ env }) : []), ...stages.flatMap((stage) => STAGES[stage]({ root, env, scripts, template, share: shares(cores) }))]
}

async function main(env) {
  const root = realpathSync(process.cwd())
  const { machineCores, runSteps } = await import(pathToFileURL(join(root, 'scripts/side-by-side.mjs')))
  const cores = machineCores()
  const chosen = JSON.parse(env.STAGES)
  const stages = env.BUILT === 'true' || !Array.isArray(chosen) ? chosen : chosen.filter((stage) => stage !== 'browser')
  if (stages.length < chosen.length) {
    console.error('The browser tests did not run, because the job has no build for them.')
    if (stages.length === 0) return 1
  }
  const template = Array.isArray(stages) && stages.includes('template') ? await templateChecks(root, env, stages) : []
  return runSteps(planSteps(stages, { root, env, cores, template }), { title: 'Site checks', cores })
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.env)
}
