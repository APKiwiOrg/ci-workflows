import assert from 'node:assert/strict'
import { execFile, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { jobBlock, stepBlock, stepScript } from './workflow-steps.mjs'

const workflowPath = fileURLToPath(new URL('../../.github/workflows/site-catalog-refresh.yml', import.meta.url))
const stepName = 'Dispatch catalog refresh'
const origin = 'https://site.example'
const repository = 'APKiwiOrg/site'
const sha = '1234567890abcdef1234567890abcdef12345678'
const snapshot = { source: 'live', deployedSha: sha, snapshot: {} }

function runsPage(...statuses) {
  return JSON.stringify({ workflow_runs: statuses.map((status) => ({ status, conclusion: status === 'completed' ? 'success' : null })) })
}

// Use the real jq and workflow script. Only network commands are replaced.
function runRefresh(env = {}) {
  assert.ok(existsSync(workflowPath), 'the reusable catalog refresh workflow exists')
  const script = [
    'curl() {',
    '  printf "%s\\n" "$@" >&2',
    '  local output= format= body=$TEST_SNAPSHOT',
    '  if [[ "${!#}" = */api/catalog/snapshot ]]; then body=$TEST_LIVE_SNAPSHOT; fi',
    '  while [ "$#" -gt 0 ]; do',
    '    case "$1" in',
    '      --output) output=$2; shift ;;',
    '      --write-out) format=$2; shift ;;',
    '    esac',
    '    shift',
    '  done',
    '  if [ -n "$output" ]; then printf "%s\\n" "$body" > "$output"; else printf "%s\\n" "$body"; fi',
    '  if [ "$format" = "%{http_code}" ]; then printf "%s" "$TEST_HTTP_STATUS"; fi',
    '  if [ -n "$TEST_DEPLOY_DURING_FETCH" ]; then : > "$TEST_DEPLOY_DURING_FETCH"; fi',
    '  return "$TEST_CURL_EXIT"',
    '}',
    'gh() {',
    '  if [ "$1" = api ]; then',
    '    [ "$2" = "--method" ] && [ "$3" = GET ] && [ "$4" = "repos/$GH_REPO/actions/workflows/deploy.yml/runs" ] || return 3',
    '    if [ "$TEST_LIST_EXIT" != 0 ]; then return "$TEST_LIST_EXIT"; fi',
    '    printf "%s\\n" "$@" "@@" >&3',
    '    local page=$TEST_DEPLOY_RUNS filter_status= query=',
    '    if [ -f "$TEST_DEPLOY_DURING_FETCH" ]; then page=$TEST_RUNS_AFTER_FETCH; fi',
    '    while [ "$#" -gt 0 ]; do',
    '      case "$1" in',
    '        status=*) filter_status=${1#status=} ;;',
    '        --jq) query=$2; shift ;;',
    '      esac',
    '      shift',
    '    done',
    "    jq --arg status \"$filter_status\" '.workflow_runs |= map(select($status == \"\" or .status == $status))' <<< \"$page\" | jq -r \"$query\"",
    '  else',
    '    if [ "$TEST_DISPATCH_EXIT" != 0 ]; then return "$TEST_DISPATCH_EXIT"; fi',
    '    printf "%s\\n" "$@"',
    '  fi',
    '}',
    stepScript(workflowPath, 'refresh', stepName),
  ].join('\n')
  const result = spawnSync('bash', ['-e', '-c', script], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
    env: {
      PATH: process.env.PATH, ENABLED: 'true', SITE_ORIGIN: origin,
      WHEN_CHANGED: 'false', GH_REPO: repository, TEST_DEPLOY_DURING_FETCH: '', TEST_LIST_EXIT: '0', TEST_DISPATCH_EXIT: '0',
      TEST_DEPLOY_RUNS: runsPage('completed'), TEST_RUNS_AFTER_FETCH: runsPage('pending'),
      TEST_SNAPSHOT: JSON.stringify(snapshot), TEST_LIVE_SNAPSHOT: '', TEST_CURL_EXIT: '0', TEST_HTTP_STATUS: '200', ...env,
    },
  })
  const requests = result.output[3].split('@@\n').slice(0, -1).map((request) => request.trim().split('\n'))
  return { ...result, requests }
}

test('the reusable workflow passes inputs and caller credentials through env without checkout', () => {
  assert.ok(existsSync(workflowPath), 'the reusable catalog refresh workflow exists')
  const workflow = readFileSync(workflowPath, 'utf8')
  const job = jobBlock(workflowPath, 'refresh')
  const step = stepBlock(workflowPath, 'refresh', stepName)
  assert.match(workflow, /^on:\n {2}workflow_call:\n {4}inputs:/mu)
  assert.match(workflow, /^ {6}enabled:\n(?: {8}.+\n)* {8}type: boolean$/mu)
  assert.match(workflow, /^ {6}site-origin:\n(?: {8}.+\n)* {8}type: string$/mu)
  assert.match(workflow, /^ {6}when-changed:\n(?: {8}.+\n)* {8}default: false\n {8}type: boolean$/mu)
  assert.match(job, /^ {4}if: inputs\.enabled && inputs\.site-origin != ''$/mu)
  assert.match(job, /^ {4}runs-on: ubuntu-26\.04$/mu)
  assert.match(job, /^ {4}timeout-minutes: [1-9]\d*$/mu)
  assert.match(job, /^ {4}permissions:\n {6}actions: write$/mu)
  assert.doesNotMatch(job, /actions\/checkout|secrets\./u)
  assert.match(step, /^ {10}ENABLED: \$\{\{ inputs\.enabled \}\}$/mu)
  assert.match(step, /^ {10}SITE_ORIGIN: \$\{\{ inputs\.site-origin \}\}$/mu)
  assert.match(step, /^ {10}WHEN_CHANGED: \$\{\{ inputs\.when-changed \}\}$/mu)
  assert.match(step, /^ {10}GH_REPO: \$\{\{ github\.repository \}\}$/mu)
  assert.match(step, /^ {10}GH_TOKEN: \$\{\{ github\.token \}\}$/mu)
  assert.doesNotMatch(stepScript(workflowPath, 'refresh', stepName), /\$\{\{/u)
})

for (const [label, env] of [
  ['disabled', { ENABLED: 'false' }],
  ['the origin is empty', { SITE_ORIGIN: '' }],
]) {
  test('skips before fetching or dispatching when ' + label, () => {
    const result = runRefresh({ ...env, TEST_LIST_EXIT: '7' })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stderr, '')
    assert.match(result.stdout, /^::notice::[^\n]+\n$/u)
  })
}

for (const [label, value] of [
  ['http', 'http://example.test'],
  ['credentials', 'https://member:sample-password@example.test'],
  ['empty userinfo', 'https://@example.test'],
  ['a path', 'https://example.test/catalog'],
  ['a dot path', 'https://example.test/.'],
  ['a query', 'https://example.test?key=value'],
  ['an empty query', 'https://example.test?'],
  ['a fragment', 'https://example.test#catalog'],
  ['an empty fragment', 'https://example.test#'],
  ['a missing host', 'https:///example.test'],
  ['an invalid port', 'https://example.test:65536'],
  ['a hexadecimal host', 'https://0xc0000201'],
  ['a decimal host', 'https://3221225985'],
  ['an explicit default port', 'https://example.test:443'],
  ['an internationalized host', 'https://münich.example'],
  ['a Unicode case rewrite', 'https://K.example.test'],
  ['a percent-encoded host', 'https://%65xample.test'],
  ['a line break', 'https://example.test\n'],
]) {
  test('the refresh refuses invalid SITE_ORIGIN with ' + label + ' before any request', () => {
    const result = runRefresh({ SITE_ORIGIN: value })
    assert.equal(result.status, 1)
    assert.deepEqual(result.requests, [])
    assert.equal(result.stdout, '')
    assert.match(result.stderr, /^::error::SITE_ORIGIN must be the site's https origin as the browser shows it\b[^\n]*\n$/u)
    assert.ok(!result.stderr.includes(value))
  })
}

for (const status of ['requested', 'queued', 'pending', 'waiting', 'in_progress']) {
  test('skips the refresh when a deploy is ' + status, () => {
    const result = runRefresh({ TEST_DEPLOY_RUNS: runsPage(status) })
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /^::notice::[^\n]+\n$/u)
  })
}

test('skips when an active deploy is behind completed runs on the page', () => {
  const result = runRefresh({ TEST_DEPLOY_RUNS: runsPage(...Array(99).fill('completed'), 'queued') })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /^::notice::[^\n]+\n$/u)
})

test('requests one unfiltered page of 100 runs from the caller deploy workflow', () => {
  const result = runRefresh()
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.requests.length, 1)
  const [request] = result.requests
  assert.deepEqual(request.slice(0, 6), [
    'api', '--method', 'GET', `repos/${repository}/actions/workflows/deploy.yml/runs`,
    '-f', 'per_page=100',
  ])
  assert.ok(request.every((argument) => !argument.startsWith('status=')))
})

test('skips without dispatching when a deploy becomes pending during the snapshot fetch', (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'ciwf-refresh-deploy-'))
  t.after(() => rmSync(folder, { recursive: true, force: true }))
  const result = runRefresh({ TEST_DEPLOY_DURING_FETCH: join(folder, 'pending') })

  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /^::notice::[^\n]+\n$/u)
})

for (const [label, env, status] of [
  ['the deploy runs cannot be listed', { TEST_LIST_EXIT: '7' }, 7],
  ['the deploy cannot be started', { TEST_DISPATCH_EXIT: '4' }, 4],
  ['SITE_ORIGIN holds a path', { SITE_ORIGIN: 'https://example.test/catalog' }, 1],
]) {
  test('only an unconditional run fails when ' + label, () => {
    const unconditional = runRefresh(env)
    assert.equal(unconditional.status, status)
    assert.equal(unconditional.stdout, '')
    assert.match(unconditional.stderr, /^::error::[^\n]+$/mu)

    const changed = { ...snapshot, snapshot: { brands: [] } }
    const repeated = runRefresh({ ...env, WHEN_CHANGED: 'true', TEST_SNAPSHOT: JSON.stringify(changed), TEST_LIVE_SNAPSHOT: '{"brands":[{"hash":"b","series":[]}]}' })
    assert.equal(repeated.status, 0, repeated.stderr)
    assert.match(repeated.stdout, /^::notice::[^\n]+\n$/u)
  })
}

for (const [label, deployedSha] of [
  ['short', sha.slice(0, 7)],
  ['missing', undefined],
  ['uppercase', sha.toUpperCase()],
  ['followed by a newline', sha + '\n'],
]) {
  test('refuses to dispatch when the published SHA is ' + label, () => {
    const result = runRefresh({ TEST_SNAPSHOT: JSON.stringify({ ...snapshot, deployedSha }) })
    assert.equal(result.status, 1, result.stderr)
    assert.equal(result.stdout, '')
  })
}

for (const status of ['302', '206', '404']) {
  test('the refresh refuses HTTP ' + status + ' with a valid body', () => {
    const result = runRefresh({ TEST_HTTP_STATUS: status })
    assert.equal(result.status, 1)
    assert.equal(result.stdout, '')
    assert.match(result.stderr, new RegExp(`\\bHTTP ${status}\\b`, 'u'))
  })
}

test('a transport error prevents a dispatch even if a body was written', () => {
  const result = runRefresh({ TEST_CURL_EXIT: '7' })
  assert.equal(result.status, 7)
  assert.equal(result.stdout, '')
})

for (const [value, expectedOrigin] of [
  ['https://example.test', 'https://example.test'],
  ['https://Example.TEST', 'https://example.test'],
  ['https://example.test/', 'https://example.test'],
  ['https://example.test:8443', 'https://example.test:8443'],
  ['https://[2001:db8::1]:8443/', 'https://[2001:db8::1]:8443'],
]) {
  test('an all-completed page dispatches deploy.yml with origin ' + value, () => {
    const result = runRefresh({
      SITE_ORIGIN: value, TEST_DEPLOY_RUNS: runsPage('completed', 'completed'),
    })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout, 'workflow\nrun\ndeploy.yml\n--ref\nmain\n-f\nsha=' + sha + '\n-f\nrefresh=true\n')
    const curlArgs = result.stderr.trim().split('\n')
    assert.equal(curlArgs.at(-1), expectedOrigin + '/_catalog/snapshot.json')
    assert.equal(curlArgs[curlArgs.indexOf('--max-time') + 1], '30')
    assert.ok(!curlArgs.includes('--location'))
    assert.ok(!curlArgs.includes('-L'))
  })
}

const figure = { id: 'f1', slug: 'little-comet', name: 'Little Comet', number: 1, kind: 'regular', notes: null, photo: null }
const catalog = (...figures) => ({
  format: 1, generatedAt: '2026-01-01T00:00:00.000Z',
  brands: [{ id: 'b1', slug: 'toys', name: 'Toys', hash: 'b', series: [{ id: 's1', slug: 'sky', name: 'Sky', hash: 's', figures }] }],
})
const second = { ...figure, id: 'f2', slug: 'bright-star', name: 'Bright Star' }
const published = { source: 'live', deployedSha: sha, snapshot: catalog(figure, second) }
const later = (value) => ({ ...value, generatedAt: '2026-01-02T00:00:00.000Z' })
const dispatched = 'workflow\nrun\ndeploy.yml\n--ref\nmain\n-f\nsha=' + sha + '\n-f\nrefresh=true\n'

// The workflow's own script and the real curl read both snapshots over http. Only the site's address and gh are replaced.
async function runAgainstSite(t, files, { whenChanged = true, runs = [{ status: 'completed', conclusion: 'success' }], liveStatus = 200 } = {}) {
  const reads = []
  const server = createServer((request, response) => {
    reads.push(request.url)
    const body = files[request.url]
    response.writeHead(body === undefined ? 404 : request.url.startsWith('/api/') ? liveStatus : 200, { 'Content-Type': 'application/json' })
    response.end(typeof body === 'string' ? body : JSON.stringify(body ?? { code: 'missing' }))
  })
  await new Promise((ready) => { server.listen(0, '127.0.0.1', ready) })
  t.after(() => { server.close() })
  const script = [
    `curl() { local url="\${!#}"; command curl "\${@:1:$#-1}" "http://127.0.0.1:${String(server.address().port)}\${url#${origin}}"; }`,
    'gh() { if [ "$1" = api ]; then jq -r "${@: -1}" <<< "$TEST_DEPLOY_RUNS"; else printf "%s\\n" "$@"; fi; }',
    stepScript(workflowPath, 'refresh', stepName),
  ].join('\n')
  const { stdout } = await promisify(execFile)('bash', ['-e', '-c', script], { env: {
    PATH: process.env.PATH, ENABLED: 'true', SITE_ORIGIN: origin, WHEN_CHANGED: String(whenChanged), GH_REPO: repository,
    TEST_DEPLOY_RUNS: JSON.stringify({ workflow_runs: runs }),
  } })
  return { stdout, reads }
}

const site = (live, wrapper = published) => ({ '/_catalog/snapshot.json': wrapper, '/api/catalog/snapshot': live })
const nicknamed = later(catalog({ ...figure, name: 'Comet', officialName: figure.name }, second))

for (const [label, live] of [
  ['a nickname was added', nicknamed],
  ['an entry was removed', later(catalog(figure))],
]) {
  test('a when-changed run dispatches the live SHA when ' + label, async (t) => {
    const { stdout } = await runAgainstSite(t, site(live))
    assert.equal(stdout, dispatched)
  })
}

for (const [label, files, answers] of [
  ['only generatedAt differs', site(later(published.snapshot))],
  ['the live snapshot is not valid', site({ ...nicknamed, brands: [{ name: 'Toys' }] })],
  ['the live snapshot is cut short', site(JSON.stringify(nicknamed).slice(0, -20))],
  ['the live snapshot answers 503', site(nicknamed), { liveStatus: 503 }],
  ['the published snapshot cannot be read', { '/api/catalog/snapshot': nicknamed }],
  ['the published SHA is short', site(nicknamed, { ...published, deployedSha: sha.slice(0, 7) })],
  ['the last deploy could not use the live catalog', site(nicknamed, { ...published, source: 'published' })],
  ['a deploy is active', site(nicknamed), { runs: [{ status: 'queued', conclusion: null }] }],
  ['the last deploy failed', site(nicknamed), {
    runs: [{ status: 'completed', conclusion: 'skipped' }, { status: 'completed', conclusion: 'failure' }],
  }],
]) {
  test('a when-changed run passes with a notice and no dispatch when ' + label, async (t) => {
    const { stdout } = await runAgainstSite(t, files, answers)
    assert.match(stdout, /^::notice::[^\n]+\n$/u)
  })
}

test('an unconditional run dispatches an equal catalog without reading the live one', async (t) => {
  const { stdout, reads } = await runAgainstSite(t, site(later(published.snapshot)), { whenChanged: false })
  assert.equal(stdout, dispatched)
  assert.deepEqual(reads, ['/_catalog/snapshot.json'])
})
