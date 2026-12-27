// Runs the site-checks action for real against a fixture site, with npm, sh and docker replaced at the process boundary.
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { actionPath, fixtureSite, removeFixtures, runAction } from './site-checks-run.mjs'
import { stubFolder } from './stubs.mjs'
import { actionEntries, actionScript } from './workflow-steps.mjs'

const sqlScript = fileURLToPath(new URL('../../.github/actions/site-sql/sql.sh', import.meta.url))
const checksScript = fileURLToPath(new URL('../../.github/actions/site-checks/checks.mjs', import.meta.url))
const connection = 'Server=127.0.0.1,1433;User Id=sa;Password=fixture;Encrypt=false;TrustServerCertificate=true'
const apart = { typegen: 'react-router typegen', prelint: 'react-router typegen', pretypecheck: 'npm run typegen' }

// Each records its call with what it got through env, and fails when the call is one of $FAILING.
const bin = stubFolder(Object.fromEntries(['npm', 'sh', 'docker'].map((name) => [name, [
  '#!/bin/bash',
  `printf '%s\\t%s\\t%s\\t%s\\t%s\\n' "${name} $*" "\${VITE_CLOUDFLARE_ANALYTICS_TOKEN-unset}" "\${E2E_WORKERS-unset}" \\`,
  '  "${ACCOUNTS_SQL_TEST_SERVER-unset}" "${MEDIA_BLOB_TEST_CONNECTION-unset}" >> "$CALLS"',
  `while IFS= read -r call; do [ "$call" != "${name} $*" ] || exit 1; done <<< "$FAILING"`,
]])))

afterEach(removeFixtures)

/**
 * A site with the packages it has, and one run of the action on it. `failing` holds the calls that fail. `servers` is the
 * status that the servers of site-sql ended with.
 */
function runChecks({
  stages = ['site'], packages = ['api', 'importer'], scripts = {}, shellTests = ['b.test.sh', 'a.test.sh'], theme = 'true', catalog = 'false',
  built = 'true', token = 'fixture', chromium = '/action/chromium.sh', failing = [], servers = '0', env = {}, inputs = {}, files = {}, read,
} = {}) {
  const fixture = fixtureSite({
    'package.json': JSON.stringify({ type: 'module', scripts: { lint: 'eslint .', typecheck: 'tsc', ...scripts } }),
    ...Object.fromEntries(packages.map((name) => [`${name}/package.json`, '{}'])),
    ...Object.fromEntries(shellTests.map((name) => [`scripts/tests/${name}`, ''])),
    ...files,
  })
  const { base } = fixture
  const calls = join(base, 'calls')
  writeFileSync(calls, '')
  const temp = join(base, 'temp')
  mkdirSync(join(temp, 'site-sql'), { recursive: true })
  writeFileSync(join(temp, 'site-sql/status'), `${servers}\n`)
  writeFileSync(join(temp, 'site-sql/servers.log'), 'fixture server log\n')
  writeFileSync(join(temp, 'site-sql/connection'), `${connection}\n`)
  const result = runAction(fixture, {
    stages: JSON.stringify(stages), built, 'has-theme': theme, 'has-catalog': catalog, 'analytics-token': token, chromium,
    sql: sqlScript, 'sql-connection': join(temp, 'site-sql/connection'), ...inputs,
  }, { bin, env: { CALLS: calls, FAILING: failing.join('\n'), RUNNER_TEMP: temp, ...env } })
  const lines = readFileSync(calls, 'utf8').split('\n').filter(Boolean).map((line) => line.split('\t'))
  return {
    ...result, lines, calls: lines.map(([call]) => call), site: fixture.site, temp,
    ...(read ? { context: JSON.parse(readFileSync(join(fixture.site, read), 'utf8')) } : {}),
    names: result.steps?.map(({ name }) => name),
    step: (name) => result.steps.find((step) => step.name === name),
    failed: result.steps?.filter((step) => step.result !== 'passed').map(({ name }) => name),
  }
}

const siteNames = ['lint and types', 'unit', 'api types', 'api unit', 'theme', 'importer', 'shell tests']
const unitCall = 'npm test -- --maxWorkers=4'
const apiUnitCall = 'npm test --prefix api -- --maxWorkers=4'
const siteCalls = [
  'npm run lint', 'npm run typecheck', unitCall, 'npm run typecheck --prefix api', apiUnitCall, 'npm run check:theme',
  // Site issue 96: the importer installs with scripts off before its tests run.
  'npm ci --prefix importer --ignore-scripts', 'npm test --prefix importer',
  'sh scripts/tests/a.test.sh', 'sh scripts/tests/b.test.sh',
]
const audits = (prefix) => [
  `npm audit --omit=dev --audit-level=high${prefix ? ` --prefix ${prefix}` : ''}`,
  `npm audit --audit-level=critical${prefix ? ` --prefix ${prefix}` : ''}`,
]

describe('the action hands its inputs to checks.mjs', () => {
  test('every input reaches the script through env', () => {
    const source = readFileSync(actionPath, 'utf8')
    const env = Object.fromEntries([...source.matchAll(/^ {8}([A-Z0-9_]+): \$\{\{ inputs\.([\w-]+) \}\}$/gmu)].map(([, name, input]) => [name, input]))
    assert.deepEqual(env, {
      STAGES: 'stages', BUILT: 'built', HAS_THEME: 'has-theme', HAS_CATALOG: 'has-catalog', ANALYTICS_TEST_TOKEN: 'analytics-token',
      TEMPLATE_CHECKS: 'template-checks', INFRA_PARAMS: 'infra-params', CHROMIUM: 'chromium', SQL: 'sql', SQL_CONNECTION: 'sql-connection',
    })
    assert.deepEqual(Object.keys(actionEntries(actionPath, 'inputs')), Object.values(env))
    assert.equal(actionScript(actionPath), 'node "$GITHUB_ACTION_PATH/checks.mjs"\n')
  })

  test('only the stages are required, and every switch is off by default', () => {
    const inputs = actionEntries(actionPath, 'inputs')
    assert.match(inputs.stages, /^ {4}required: true$/mu)
    for (const [name, value] of [['built', "'false'"], ['has-theme', "'false'"], ['has-catalog', "'false'"], ['analytics-token', "''"], ['template-checks', "'[]'"], ['infra-params', "'[]'"]]) {
      assert.ok(inputs[name].includes(`    required: false\n    default: ${value}`), name)
    }
  })
})

describe('each stage brings its own steps', () => {
  for (const [stage, names] of [
    ['site', siteNames], ['browser', ['browser packages', 'browser']], ['sql', ['sql']], ['infra', ['infra']], ['audit', ['audit']],
  ]) {
    test(`the ${stage} stage alone runs ${names.join(', ')}`, () => {
      assert.deepEqual(runChecks({ stages: [stage] }).names, names)
    })
  }

  test('every stage together runs every step once', () => {
    const result = runChecks({ stages: ['site', 'browser', 'sql', 'infra', 'audit'], packages: ['api', 'importer', 'catalog-mcp'] })
    assert.deepEqual(result.names, ['browser packages', ...siteNames.toSpliced(-1, 0, 'catalog mcp'), 'browser', 'sql', 'infra', 'audit'])
  })

  for (const [label, options, names, calls] of [
    ['without an api', { packages: ['importer'] }, ['api types', 'api unit'], / --prefix api\b/u],
    ['without an importer', { packages: ['api'] }, ['importer'], / --prefix importer/u],
    ['with an importer folder that is no package', { packages: ['api'], files: { 'importer/notes.md': '' } }, ['importer'], / --prefix importer/u],
    ['without a theme', { theme: 'false' }, ['theme'], /check:theme$/u],
  ]) {
    test(`a site ${label} leaves out that check alone`, () => {
      const result = runChecks(options)
      assert.equal(result.status, 0, result.stderr)
      assert.deepEqual(result.names, siteNames.filter((name) => !names.includes(name)))
      assert.deepEqual(result.calls, siteCalls.filter((call) => !calls.test(call)))
    })
  }

  test('a full site runs the whole list through the runner of the site', () => {
    const result = runChecks()
    assert.equal(result.status, 0, result.stderr)
    assert.deepEqual(result.calls, siteCalls)
    assert.equal(result.title, 'Site checks')
  })

  // Its tests load the packages of the importer.
  test('the tests of the catalog MCP server run after those of the importer', () => {
    const result = runChecks({ packages: ['importer', 'catalog-mcp'] })
    assert.equal(result.status, 0, result.stderr)
    assert.deepEqual(result.step('catalog mcp').needs, ['importer'])
    assert.deepEqual(result.calls.filter((call) => call.endsWith('--prefix catalog-mcp') || call.includes('--prefix catalog-mcp ')),
      ['npm ci --prefix catalog-mcp --ignore-scripts', 'npm test --prefix catalog-mcp'])
  })

  test('the unit tests of a catalog wait for the system packages', () => {
    const result = runChecks({ catalog: 'true' })
    assert.deepEqual(result.names, ['browser packages', ...siteNames])
    assert.deepEqual(result.step('unit').needs, ['browser packages'])
    assert.ok(result.calls.includes('sh /action/chromium.sh wait'))
    assert.ok(result.calls.indexOf('sh /action/chromium.sh wait') < result.calls.indexOf(unitCall))
    const without = runChecks()
    assert.deepEqual(without.step('unit').needs, [])
    assert.ok(!without.calls.some((call) => call.includes('chromium')))
  })

  test('the unit tests of a catalog do not start without the system packages', () => {
    const result = runChecks({ catalog: 'true', failing: ['sh /action/chromium.sh wait'] })
    assert.equal(result.status, 1)
    assert.deepEqual(result.failed, ['browser packages', 'unit'])
    assert.ok(!result.calls.some((call) => call.startsWith('npm test -- ')))
  })

  test('the wait for the system packages takes no core, so it never holds the unit tests back', () => {
    const { step } = runChecks({ catalog: 'true' })
    assert.deepEqual([step('browser packages').cores, step('browser packages').leastCores], [0, 0])
  })

  // As an option, since the tests of a site start a Vitest of their own that a variable would reach too.
  test('each unit suite starts a worker for each core it was given', () => {
    for (const [env, workers] of [[{}, 4], [{ STUB_GRANT: '2' }, 2]]) {
      const { calls } = runChecks({ env })
      assert.deepEqual(calls.filter((call) => call.includes('--maxWorkers')), [`npm test -- --maxWorkers=${workers}`, `npm test --prefix api -- --maxWorkers=${workers}`])
    }
  })

  test('a site without scripts/side-by-side.mjs fails and runs nothing', () => {
    const fixture = fixtureSite()
    rmSync(join(fixture.site, 'scripts/side-by-side.mjs'))
    const result = runAction(fixture, { stages: '["site"]' })
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /side-by-side\.mjs/u)
  })
})

describe('lint and types', () => {
  for (const [label, scripts] of [
    ['pre scripts that run the typegen script', apart],
    ['pre scripts that are the typegen command itself', { ...apart, pretypecheck: apart.typegen }],
  ]) {
    test(`run beside each other once the route types are made, with ${label}`, () => {
      const result = runChecks({ scripts })
      assert.deepEqual(result.calls.slice(0, 3), ['npm run typegen', 'npm run --ignore-scripts lint', 'npm run --ignore-scripts typecheck'])
      assert.deepEqual(result.names.slice(0, 3), ['route types', 'lint', 'types'])
      assert.deepEqual([result.step('route types').needs, result.step('lint').needs, result.step('types').needs], [undefined, ['route types'], ['route types']])
    })
  }

  // Beside each other they run with --ignore-scripts, which passes over every pre and post script, those of a nested npm run too.
  for (const [label, scripts] of [
    ['a lint that makes the route types itself', { lint: 'react-router typegen && eslint .' }],
    ['a type check that makes the route types itself', { typecheck: 'react-router typegen && tsc' }],
    ['a prelint with a check of its own', { prelint: 'react-router typegen && node scripts/check-x.mjs' }],
    ['a pretypecheck with a check of its own', { pretypecheck: 'npm run typegen && node scripts/check-x.mjs' }],
    ['a postlint', { postlint: 'node scripts/check-x.mjs' }],
    ['a posttypecheck', { posttypecheck: 'node scripts/check-x.mjs' }],
    ['a lint that runs another script', { lint: 'npm run lint:app' }],
    ['no typegen script', { typegen: undefined }],
    ['no prelint', { prelint: undefined }],
  ]) {
    test(`stay in turn with all their scripts for ${label}`, () => {
      const result = runChecks({ scripts: { ...apart, ...scripts } })
      assert.deepEqual(result.calls.slice(0, 2), ['npm run lint', 'npm run typecheck'])
      assert.deepEqual(result.names.slice(0, 2), ['lint and types', 'unit'])
    })
  }
})

describe('one failure never hides another', () => {
  test('every check still runs and each failed one is named', () => {
    const result = runChecks({ failing: ['npm run lint', apiUnitCall, 'npm test --prefix importer', 'sh scripts/tests/a.test.sh'] })
    assert.equal(result.status, 1)
    assert.deepEqual(result.calls, siteCalls)
    assert.deepEqual(result.failed, ['lint and types', 'api unit', 'importer', 'shell tests'])
    assert.match(result.stdout, /^Failed: lint$/mu)
  })

  test('a failed importer install runs none of its tests', () => {
    const result = runChecks({ failing: ['npm ci --prefix importer --ignore-scripts'] })
    assert.equal(result.status, 1)
    assert.deepEqual(result.calls, siteCalls.filter((call) => call !== 'npm test --prefix importer'))
    assert.deepEqual(result.failed, ['importer'])
  })
})

describe('the browser stage', () => {
  test('runs the whole suite with a worker for each core it was given', () => {
    for (const [env, workers] of [[{}, '16'], [{ STUB_GRANT: '7' }, '7']]) {
      const result = runChecks({ stages: ['browser'], env })
      assert.equal(result.status, 0, result.stderr)
      assert.deepEqual(result.calls, ['sh /action/chromium.sh wait', 'npm run test:e2e'])
      assert.deepEqual(result.lines.at(-1), ['npm run test:e2e', 'fixture', workers, 'unset', 'unset'])
    }
  })

  // Without their fonts every text has another width.
  test('does not start without the system packages, and the other checks still run', () => {
    const result = runChecks({ stages: ['site', 'browser'], failing: ['sh /action/chromium.sh wait'] })
    assert.equal(result.status, 1)
    assert.deepEqual(result.failed, ['browser packages', 'browser'])
    assert.deepEqual(result.calls.filter((call) => !call.includes('chromium')), siteCalls)
  })

  test('comes last and may take longer than other steps', () => {
    const { steps, step } = runChecks({ stages: ['site', 'browser', 'sql', 'infra', 'audit'] })
    const others = steps.filter(({ name }) => name !== 'browser')
    assert.ok(others.length > 0)
    // The runner of a site takes the longest estimate first and stops a step after 600 s, unless told otherwise.
    assert.ok(others.every(({ seconds = 1, timeout = 600 }) => seconds > step('browser').seconds && timeout < step('browser').timeout))
  })

  test('is left out without a build, and the other checks still run', () => {
    const result = runChecks({ stages: ['site', 'browser'], built: 'false' })
    assert.deepEqual(result.names, siteNames)
    assert.ok(!result.calls.includes('npm run test:e2e'))
    assert.match(result.stderr, /browser tests/u)
  })

  test('alone and without a build is a red result', () => {
    const result = runChecks({ stages: ['browser'], built: 'false' })
    assert.equal(result.status, 1)
    assert.match(result.stderr, /browser tests/u)
    assert.deepEqual(result.calls, [])
    assert.equal(result.steps, undefined)
  })

  test('not chosen says nothing about a missing build', () => {
    const result = runChecks({ stages: ['site'], built: 'false' })
    assert.equal(result.status, 0, result.stderr)
    assert.doesNotMatch(result.stderr, /browser tests/u)
  })

  test('the analytics token reaches the unit and browser tests and nothing else', () => {
    const { lines } = runChecks({ stages: ['site', 'browser', 'sql', 'audit'] })
    assert.deepEqual(lines.filter(([, token]) => token !== 'unset').map(([call, token]) => [call, token]), [
      [unitCall, 'fixture'], ['npm run test:e2e', 'fixture'],
    ])
  })
})

describe('the large steps share the cores of the machine', () => {
  // Each of these fills a core and holds gigabytes, or runs as many workers as it gets cores.
  const single = ['lint', 'types', 'api types', 'importer', 'catalog mcp']
  const large = [...single, 'unit', 'api unit', 'sql', 'browser']
  const planned = (cores) => {
    const result = runChecks({
      stages: ['site', 'browser', 'sql'], packages: ['api', 'importer', 'catalog-mcp'], scripts: apart, catalog: 'true', env: { STUB_CORES: String(cores) },
    })
    assert.deepEqual(result.names.filter((name) => large.includes(name)).sort(), [...large].sort())
    return result
  }

  test('on two cores they take turns, and only the short steps run beside them', () => {
    const { step, steps } = planned(2)
    for (const name of large) assert.equal(step(name).leastCores, 2, name)
    assert.deepEqual(steps.filter(({ leastCores }) => leastCores !== 2).map(({ name }) => name), ['browser packages', 'route types', 'theme', 'shell tests'])
  })

  // SQL Server holds the memory that lint needs there.
  test('on fewer than eight cores the SQL tests come before every other step', () => {
    for (const cores of [2, 4]) {
      const { step, steps } = planned(cores)
      assert.deepEqual(steps.filter(({ seconds = 1 }) => seconds >= step('sql').seconds).map(({ name }) => name), ['sql'], String(cores))
    }
  })

  test('on four cores two of the single ones fit beside each other and the browser tests may fill the machine', () => {
    const { step } = planned(4)
    for (const name of single) assert.ok(step(name).leastCores * 2 <= 4, name)
    assert.equal(step('browser').cores, 4)
  })

  for (const cores of [8, 16]) {
    test(`on ${cores} cores nothing runs beside the browser tests, and every other step fits the machine`, () => {
      const { step, steps } = planned(cores)
      assert.deepEqual([step('browser').cores, step('browser').leastCores], [cores, cores])
      for (const { name, leastCores = 1 } of steps) assert.ok(leastCores <= cores, name)
    })

    // A step that starts more than it counts starves the ones beside it, which then run into their time limits.
    test(`on ${cores} cores lint counts its three processes and the sql suite its six workers`, () => {
      const { step } = planned(cores)
      assert.deepEqual([step('lint').cores, step('lint').leastCores], [5, 5])
      assert.equal(step('sql').cores, 6)
      assert.equal(runChecks({ env: { STUB_CORES: String(cores) } }).step('lint and types').leastCores, 5)
    })
  }

  test('lint and types in turn take turns with the other large steps on two cores', () => {
    assert.equal(runChecks({ env: { STUB_CORES: '2' } }).step('lint and types').leastCores, 2)
  })
})

describe('the audit stage covers every package the site has', () => {
  for (const [label, packages, expected] of [
    ['the root alone', [], audits(null)],
    ['the root and the api', ['api'], [...audits(null), ...audits('api')]],
    ['the root, the api and both packages of a catalog', ['api', 'importer', 'catalog-mcp'], [...audits(null), ...audits('api'), ...audits('importer'), ...audits('catalog-mcp')]],
  ]) {
    test(`audits ${label}, production at high and everything at critical`, () => {
      const result = runChecks({ stages: ['audit'], packages })
      assert.equal(result.status, 0, result.stderr)
      assert.deepEqual(result.calls, expected)
    })
  }

  for (const failing of [audits(null)[0], audits('importer')[0]]) {
    test(`a failing ${failing} is named and hides no other audit`, () => {
      const result = runChecks({ stages: ['audit'], failing: [failing] })
      assert.equal(result.status, 1)
      assert.deepEqual(result.calls, [...audits(null), ...audits('api'), ...audits('importer')])
      assert.ok(result.stdout.includes(`\nFailed: ${failing}\n`), result.stdout)
    })
  }
})

describe('the shell tests of a site', () => {
  test('are every *.test.sh and no other file', () => {
    const result = runChecks({ packages: [], theme: 'false', shellTests: ['c.test.sh', 'a.test.sh', 'helper.sh', 'b.test.mjs'] })
    assert.deepEqual(result.calls.filter((call) => call.startsWith('sh ')), ['sh scripts/tests/a.test.sh', 'sh scripts/tests/c.test.sh'])
  })

  test('all run and each failed one is named', () => {
    const result = runChecks({ shellTests: ['a.test.sh', 'b.test.sh', 'c.test.sh'], failing: ['sh scripts/tests/a.test.sh', 'sh scripts/tests/c.test.sh'] })
    assert.equal(result.status, 1)
    assert.equal(result.calls.filter((call) => call.startsWith('sh ')).length, 3)
    assert.match(result.stdout, /^Failed: a\.test\.sh, c\.test\.sh$/mu)
  })

  for (const [label, shellTests] of [['no scripts/tests folder', []], ['a folder without one', ['helper.sh']]]) {
    test(`fail with ${label}`, () => {
      const result = runChecks({ shellTests })
      assert.equal(result.status, 1)
      assert.deepEqual(result.failed, ['shell tests'])
      assert.match(result.stdout, /scripts\/tests\b/u)
    })
  }
})

describe('the sql stage', () => {
  const suite = 'npm run test:sql --prefix api'
  const looks = (calls) => calls.some((call) => call.startsWith('docker inspect'))

  test('waits for the servers and hands the suite the connection and the emulator shorthand', () => {
    const result = runChecks({ stages: ['sql'] })
    assert.equal(result.status, 0, result.stderr)
    assert.deepEqual(result.lines.filter(([call]) => !call.startsWith('docker')), [[suite, 'unset', 'unset', connection, 'UseDevelopmentStorage=true']])
    // UseDevelopmentStorage=true is the only storage setting, so no emulator key is written anywhere.
    for (const path of [sqlScript, checksScript]) assert.doesNotMatch(readFileSync(path, 'utf8'), /AccountKey|Eby8vdM02/u)
  })

  test('runs no suite when a server is not ready, looks at the server and fails', () => {
    const result = runChecks({ stages: ['sql'], servers: '1' })
    assert.equal(result.status, 1)
    assert.ok(!result.calls.includes(suite))
    assert.ok(looks(result.calls), result.calls.join('\n'))
    assert.match(result.stderr, /fixture server log/u)
  })

  test('looks at the server after a failed suite and still fails', () => {
    const result = runChecks({ stages: ['sql'], failing: [suite] })
    assert.equal(result.status, 1)
    assert.ok(looks(result.calls), result.calls.join('\n'))
    assert.deepEqual(result.failed, ['sql'])
  })

  // Their memory serves the checks that are still to come.
  test('stops the servers after a suite that passed and after one that failed', () => {
    for (const failing of [[], [suite]]) {
      const { calls, status } = runChecks({ stages: ['sql'], failing })
      assert.equal(calls.at(-1), 'docker rm --force --volumes accounts-sql media-blob')
      assert.equal(status, failing.length)
    }
  })

  test('passes when only the servers do not stop', () => {
    assert.equal(runChecks({ stages: ['sql'], failing: ['docker rm --force --volumes accounts-sql media-blob'] }).status, 0)
  })

  test('keeps the failure of the suite when the look fails too', () => {
    const fixtureLook = '#!/bin/bash\n[ "$1" = look ] && exit 9\nexit 0\n'
    const result = runChecks({ stages: ['sql'], failing: [suite], files: { 'look.sh': fixtureLook }, inputs: { sql: 'look.sh' } })
    assert.equal(result.status, 1)
    assert.match(result.stdout, new RegExp(`^${suite}$`, 'mu'))
  })
})

describe('the template stage', () => {
  // The plan of the template tells what it was given, and its steps take turns with those of the site.
  const plan = `import { writeFileSync } from 'node:fs'
export async function planChecks({ sqlTests, ...context }) {
  writeFileSync('context.json', JSON.stringify(context))
  return context.checks.map((name) => ({ group: 'template', name, run: name === 'sql of a site' ? sqlTests : ({ exec }) => exec({ command: 'npm', args: [name] }) }))
}
`
  const runTemplate = (options) => runChecks({ files: { 'scripts/site-template/ci-checks.mjs': plan }, ...options })

  test('runs the steps that the template plans beside those of the site', () => {
    const result = runTemplate({ stages: ['audit', 'template'], packages: [], inputs: { 'template-checks': '["files","tooling"]' } })
    assert.equal(result.status, 0, result.stderr)
    assert.deepEqual(result.names, ['audit', 'files', 'tooling'])
    assert.deepEqual(result.calls, [...audits(null), 'npm files', 'npm tooling'])
  })

  test('tells the plan the checkout, the other stages, the folder for sites, the build and how to wait for Chromium', () => {
    const { context, site, temp } = runTemplate({ stages: ['infra', 'template'], built: 'false', inputs: { 'template-checks': '["files"]' }, read: 'context.json' })
    assert.deepEqual(context, {
      root: site, stages: ['infra', 'template'], checks: ['files'], folder: join(temp, 'new-sites'), built: false,
      chromium: { command: 'sh', args: ['/action/chromium.sh', 'wait'] },
    })
  })

  test('lends it the SQL suite with the servers of the job', () => {
    const { lines } = runTemplate({ stages: ['template'], inputs: { 'template-checks': '["sql of a site"]' } })
    assert.deepEqual(lines[0], ['npm run test:sql --prefix api', 'unset', 'unset', connection, 'UseDevelopmentStorage=true'])
  })

  test('fails a repository without a plan of its own', () => {
    const result = runChecks({ stages: ['template'], inputs: { 'template-checks': '["files"]' } })
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /ci-checks\.mjs/u)
  })
})

describe('the list of stages', () => {
  for (const stages of ['[]', '["docs"]', '["site","docs"]', '"site"', '["toString"]', 'null', '']) {
    test(`fails on ${JSON.stringify(stages)} and runs nothing`, () => {
      const result = runChecks({ inputs: { stages } })
      assert.notEqual(result.status, 0)
      assert.deepEqual(result.calls, [])
      assert.equal(result.steps, undefined)
    })
  }

  test('names the stages there are and the list it was given', () => {
    const { stderr } = runChecks({ stages: ['docs'] })
    for (const part of ['site, browser, sql, infra, audit, template', '["docs"]']) assert.ok(stderr.includes(part), part)
  })
})
