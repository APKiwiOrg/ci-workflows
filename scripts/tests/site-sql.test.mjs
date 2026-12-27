// Runs sql.sh of the site-sql action with docker and curl replaced at the process boundary and sleep replaced in its shell, so
// no container starts and nothing waits out a delay.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { stubFolder } from './stubs.mjs'
import { actionEntries, actionScript } from './workflow-steps.mjs'

const actionFolder = fileURLToPath(new URL('../../.github/actions/site-sql', import.meta.url))
const script = join(actionFolder, 'sql.sh')
const folders = []

// The start of SQL Server waits on a pipe until Azurite has started, so starts that take turns leave a `took-turns` file.
// With HOLD it also waits until the test lets it go.
const bin = stubFolder({
  docker: [
    '#!/bin/bash',
    'sql=false',
    'for arg in "$@"; do [ "$arg" != accounts-sql ] || sql=true; done',
    `(IFS=$'\\x1f'; printf '%s\\t%s\\t%s\\t%s\\n' "$sql" "\${MSSQL_SA_PASSWORD-}" "\${SQLCMDPASSWORD-}" "$*") >> "$STUB/docker-log"`,
    'if [ "$1" = run ]; then',
    '  exec 3<> "$STUB/azurite-gate"',
    '  if [ "$sql" = false ]; then',
    '    : > "$STUB/azurite-started"',
    '    echo >&3',
    '    exit "$BLOB_EXIT"',
    '  fi',
    '  [ -e "$STUB/azurite-started" ] || read -r -t 10 -u 3 _ || : > "$STUB/took-turns"',
    '  if [ -n "${HOLD-}" ]; then',
    '    exec 4<> "$STUB/release-gate"',
    '    [ -e "$STUB/released" ] || read -r -t 10 -u 4 _ || : > "$STUB/held-too-long"',
    '  fi',
    '  exit "$SQL_EXIT"',
    'fi',
    '[ "$1" = exec ] || exit 2',
    'read -r logins < "$STUB/logins"',
    'echo $((logins + 1)) > "$STUB/logins"',
    '[ $((logins + 1)) -ge "$SQL_READY_AFTER" ]',
  ],
  curl: [
    '#!/bin/bash',
    `(IFS=$'\\x1f'; echo "$*") >> "$STUB/probes"`,
    'read -r probes < "$STUB/probe-count"',
    'echo $((probes + 1)) > "$STUB/probe-count"',
    'if [ $((probes + 1)) -lt "$BLOB_READY_AFTER" ]; then printf 000; exit 7; fi',
    `printf '%s' "$BLOB_CODE"`,
  ],
  // Read through BASH_ENV, so the hundreds of ticks of a long wait start no process. NAP gives each tick a real length.
  'shell-env': ['sleep() {', '  echo "$*" >> "$STUB/waits"', '  [ -z "${NAP-}" ] || command sleep "$NAP"', '}'],
})

afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true })
})

/** A job's runner folders and what the stubs answer. `sql` runs one command of sql.sh in it. */
function job({ sqlReadyAfter = 1, blobReadyAfter = 1, blobCode = '400', sqlExit = 0, blobExit = 0, env = {} } = {}) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'ciwf-site-sql-')))
  folders.push(base)
  const temp = join(base, 'temp')
  mkdirSync(temp)
  assert.equal(spawnSync('mkfifo', [join(base, 'azurite-gate'), join(base, 'release-gate')]).status, 0)
  for (const name of ['docker-log', 'probes', 'waits', 'github-env', 'github-output']) writeFileSync(join(base, name), '')
  for (const name of ['logins', 'probe-count']) writeFileSync(join(base, name), '0\n')
  const environment = {
    PATH: `${bin}:${process.env.PATH}`, BASH_ENV: join(bin, 'shell-env'), STUB: base, RUNNER_TEMP: temp, GITHUB_ENV: join(base, 'github-env'),
    GITHUB_OUTPUT: join(base, 'github-output'), SQL_READY_AFTER: String(sqlReadyAfter), BLOB_READY_AFTER: String(blobReadyAfter),
    BLOB_CODE: blobCode, SQL_EXIT: String(sqlExit), BLOB_EXIT: String(blobExit), ...env,
  }
  const run = (args, { extra = {}, background = false } = {}) => spawnSync('bash', args, {
    cwd: base, encoding: 'utf8', env: { ...environment, ...extra }, timeout: 30_000,
    // The servers in the background inherit this fourth pipe, so the call returns only once they have ended.
    stdio: ['pipe', 'pipe', 'pipe', ...(background ? ['pipe'] : [])],
  })
  const read = (name) => readFileSync(join(base, name), 'utf8')
  const lines = (name) => read(name).split('\n').filter(Boolean)
  return {
    base, temp, read, run,
    folder: join(temp, 'site-sql'),
    sql: (command, options) => run([script, command], options),
    exists: (name) => existsSync(join(base, name)),
    docker: () => lines('docker-log').map((line) => {
      const [sql, password, loginPassword, args] = line.split('\t')
      return { sql: sql === 'true', password, loginPassword, args: args.split('\x1f') }
    }),
    probes: () => lines('probes').map((line) => line.split('\x1f')),
    waits: (seconds) => lines('waits').filter((wait) => wait === seconds).length,
  }
}

/** Starts both servers, lets them end, and then waits for them. */
function runServers(options) {
  const it = job(options)
  const start = it.sql('start', { background: true })
  assert.equal(start.status, 0, start.stderr)
  const wait = it.sql('wait')
  const calls = it.docker()
  const [sqlStart, azuriteStart] = [true, false].map((sql) => calls.find((call) => call.args[0] === 'run' && call.sql === sql))
  return {
    ...it, start, wait, sqlStart, azuriteStart, calls,
    logins: calls.filter(({ args }) => args[0] === 'exec'),
    password: sqlStart?.password,
  }
}

const filesUnder = (folder) => readdirSync(folder, { recursive: true }).map((name) => join(folder, name)).filter((path) => statSync(path).isFile())

describe('SQL Server for the accounts tests', () => {
  test('is digest-pinned, on loopback and gets a strong random password that it is asked with', () => {
    const { wait, sqlStart, logins, password } = runServers({ sqlReadyAfter: 3 })
    assert.equal(wait.status, 0, wait.stderr)
    assert.ok(sqlStart.args.includes('-d'))
    assert.ok(sqlStart.args.includes('ACCEPT_EULA=Y'))
    assert.ok(sqlStart.args.includes('127.0.0.1:1433:1433'))
    assert.match(sqlStart.args.at(-1), /^mcr\.microsoft\.com\/mssql\/server@sha256:[a-f0-9]{64}$/u)
    const source = readFileSync(script, 'utf8')
    assert.match(source, /mcr\.microsoft\.com\/mssql\/server@sha256:[a-f0-9]{64} \|\| return 1 # 2022-CU[0-9]+(?:-GDR[0-9]+)?-ubuntu-22\.04$/mu)
    assert.match(source, /openssl rand/u)
    assert.ok(password.length >= 8 && password.length <= 128)
    for (const pattern of [/[A-Z]/u, /[a-z]/u, /[0-9]/u, /[^A-Za-z0-9]/u]) assert.match(password, pattern)
    assert.equal(logins.length, 3)
    for (const { args, loginPassword } of logins) {
      for (const wanted of ['/opt/mssql-tools18/bin/sqlcmd', '-C', '-b', 'SQLCMDPASSWORD']) assert.ok(args.includes(wanted), wanted)
      assert.equal(loginPassword, password)
    }
  })

  test('the password is masked first and no argument, log or environment file shows it', () => {
    const { start, wait, calls, probes, password, temp, folder, read } = runServers({ sqlReadyAfter: 2 })
    // The mask stands before anything that could print it.
    assert.equal(start.stdout, `::add-mask::${password}\n`)
    assert.equal(start.stderr, '')
    assert.ok(!`${wait.stdout}${wait.stderr}`.includes(password))
    assert.ok(calls.length > 0)
    for (const args of [...calls.map((call) => call.args), ...probes()]) assert.ok(!args.some((arg) => arg.includes(password)))
    const files = filesUnder(temp)
    assert.ok(files.includes(join(folder, 'servers.log')))
    assert.deepEqual(files.filter((path) => readFileSync(path, 'utf8').includes(password)), [join(folder, 'connection')])
    assert.equal(read('github-env') + read('github-output'), '')
  })

  test('the connection file holds the connection string and only this user reads it', () => {
    const { folder, password } = runServers()
    assert.equal(readFileSync(join(folder, 'connection'), 'utf8'),
      `Server=127.0.0.1,1433;User Id=sa;Password=${password};Encrypt=false;TrustServerCertificate=true\n`)
    assert.equal(statSync(join(folder, 'connection')).mode & 0o777, 0o600)
    assert.equal(statSync(folder).mode & 0o777, 0o700)
  })

  test('the memory of the server and of its data has a limit, so the tests keep the rest of 8 GB', () => {
    const { args } = runServers().sqlStart
    const [, data] = /^\/var\/opt\/mssql\/data:uid=10001,gid=0,mode=0770,size=(\d+)g$/u.exec(args[args.indexOf('--tmpfs') + 1]) ?? []
    const [, server] = /^MSSQL_MEMORY_LIMIT_MB=(\d+)$/u.exec(args.find((arg) => arg.startsWith('MSSQL_MEMORY_LIMIT_MB='))) ?? []
    // SQL Server does not start with less than 2 GB, and the tests, Azurite and the system take about 2.
    assert.ok(Number(server) >= 2048)
    assert.ok(Number(data) * 1024 + Number(server) <= 6 * 1024)
  })
})

describe('Azurite for the accounts tests', () => {
  test('is digest-pinned, on loopback, and serves blobs only', () => {
    const { wait, azuriteStart: { args }, probes } = runServers({ blobReadyAfter: 3 })
    assert.equal(wait.status, 0, wait.stderr)
    assert.deepEqual(args.slice(0, 2), ['run', '-d'])
    assert.equal(args[args.indexOf('-p') + 1], '127.0.0.1:10000:10000')
    const image = args.findIndex((arg) => arg.startsWith('mcr.microsoft.com/azure-storage/azurite'))
    assert.match(args[image], /^mcr\.microsoft\.com\/azure-storage\/azurite@sha256:[a-f0-9]{64}$/u)
    assert.deepEqual(args.slice(image + 1), ['azurite-blob', '--blobHost', '0.0.0.0', '--blobPort', '10000', '--skipApiVersionCheck'])
    assert.match(readFileSync(script, 'utf8'), /mcr\.microsoft\.com\/azure-storage\/azurite@sha256:[a-f0-9]{64} # \d+\.\d+\.\d+$/mu)
    assert.equal(probes().length, 3)
    for (const probe of probes()) {
      assert.equal(probe.at(-1), 'http://127.0.0.1:10000/devstoreaccount1')
      assert.equal(probe[probe.indexOf('-o') + 1], '/dev/null')
      assert.equal(probe[probe.indexOf('-w') + 1], '%{http_code}')
    }
  })

  for (const code of ['200', '403', '500']) {
    test(`an HTTP ${code} answer counts as ready`, () => {
      const { wait, probes, waits } = runServers({ blobCode: code })
      assert.equal(wait.status, 0, wait.stderr)
      assert.equal(probes().length, 1)
      assert.equal(waits('2'), 0)
    })
  }

  test('starts while SQL Server is still starting', () => {
    const { wait, exists } = runServers()
    assert.equal(wait.status, 0, wait.stderr)
    assert.ok(exists('azurite-started'))
    assert.ok(!exists('took-turns'), 'the start of SQL Server had to give up on Azurite')
  })
})

describe('start and wait', () => {
  test('start returns while the servers still start, and wait reports once both answer', () => {
    const it = job({ env: { HOLD: '1' } })
    // A status from an earlier start must not answer for this one.
    mkdirSync(it.folder, { recursive: true })
    writeFileSync(join(it.folder, 'status'), '0\n')
    const start = it.sql('start')
    assert.equal(start.status, 0, start.stderr)
    assert.ok(!existsSync(join(it.folder, 'status')))
    assert.ok(!it.exists('held-too-long'), 'start waited for the server')
    assert.equal(it.run(['-c', ': > released; exec 4<> release-gate; echo >&4']).status, 0)
    const wait = it.sql('wait', { extra: { NAP: '0.05' } })
    assert.equal(wait.status, 0, wait.stderr)
    assert.equal(readFileSync(join(it.folder, 'status'), 'utf8'), '0\n')
    assert.ok(!it.exists('held-too-long'))
  })

  for (const [label, options, message, started] of [
    ['a server that never answers a login', { sqlReadyAfter: 31 }, /SQL Server did not become ready after 30 login attempts/u, { logins: 30, probes: 1, waits: 29 }],
    ['an emulator that never answers', { blobReadyAfter: 31 }, /Azurite did not answer .+ after 30 attempts/u, { logins: 1, probes: 30, waits: 29 }],
    ['a server that does not start', { sqlExit: 7 }, /not both ready/u, { logins: 0, probes: 1, waits: 0 }],
    ['an emulator that does not start', { blobExit: 7 }, /not both ready/u, { logins: 1, probes: 0, waits: 0 }],
  ]) {
    test(`${label} fails the wait after a bounded number of attempts`, () => {
      const { wait, logins, probes, waits, password } = runServers(options)
      assert.equal(wait.status, 1)
      // Each attempt is two seconds after the one before.
      assert.deepEqual({ logins: logins.length, probes: probes().length, waits: waits('2') }, started)
      assert.match(wait.stderr, message)
      assert.ok(!wait.stderr.includes(password))
    })
  }

  test('a failure of both names both', () => {
    const { wait } = runServers({ sqlReadyAfter: 31, blobReadyAfter: 31 })
    assert.equal(wait.status, 1)
    assert.match(wait.stderr, /SQL Server did not become ready/u)
    assert.match(wait.stderr, /Azurite did not answer/u)
  })

  test('wait fails at once when nothing was started', () => {
    const it = job()
    const wait = it.sql('wait')
    assert.equal(wait.status, 1)
    assert.match(wait.stderr, /has not run/u)
    assert.equal(it.waits('1'), 0)
  })

  test('wait gives up on servers that never end, later than their attempts take, and shows their log', () => {
    const it = job()
    mkdirSync(it.folder, { recursive: true })
    writeFileSync(join(it.folder, 'servers.log'), 'fixture server log\n')
    const wait = it.sql('wait')
    assert.equal(wait.status, 1)
    assert.ok(it.waits('1') > 30 * 2, String(it.waits('1')))
    assert.match(wait.stderr, /fixture server log/u)
  })

  test('the action starts the servers and names the script and the connection file', () => {
    const it = job()
    const action = join(actionFolder, 'action.yml')
    const result = it.run(['-e', '-c', actionScript(action)], { extra: { GITHUB_ACTION_PATH: actionFolder }, background: true })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(it.read('github-output'), `script=${script}\nconnection=${join(it.folder, 'connection')}\n`)
    assert.ok(existsSync(join(it.folder, 'connection')))
    assert.deepEqual(Object.keys(actionEntries(action, 'outputs')), ['script', 'connection'])
    for (const [name, lines] of Object.entries(actionEntries(action, 'outputs'))) {
      assert.ok(lines.includes(`value: \${{ steps.start.outputs.${name} }}`), name)
    }
  })
})

test('stop removes both servers with their data', () => {
  const it = job()
  // The stub answers any call but run and exec with 2, as docker does for a server that is not there.
  it.sql('stop')
  assert.deepEqual(it.docker().map(({ args }) => args), [['rm', '--force', '--volumes', 'accounts-sql', 'media-blob']])
})

describe('the look at SQL Server', () => {
  // Against a docker that prints the log. `up` is false for a stopped server and null for none.
  const lookBin = stubFolder({
    docker: [
      '#!/bin/sh', '[ "$SQL_UP" != null ] || { echo "No such container: accounts-sql" >&2; exit 1; }',
      'case "$1" in', '  logs) printf "%s\\n" "$SQL_LOG" ;;', '  exec) [ "$SQL_UP" = true ] ;;', '  *) echo "$*" ;;', 'esac',
    ],
  })
  const look = (log, up) => job().sql('look', { extra: { PATH: `${lookBin}:${process.env.PATH}`, SQL_LOG: log, SQL_UP: String(up) } })

  test('a server that stopped while it started shows its state and its log', () => {
    const { status, stdout, stderr } = look('This program has encountered a fatal error and cannot continue running.', false)
    assert.equal(status, 0, stderr)
    assert.match(stdout, /OOMKilled/u)
    assert.match(stdout, /^This program has encountered a fatal error/mu)
  })

  test('a server that was never made leaves the failure to what waited for it', () => {
    const { status, stdout, stderr } = look('', null)
    assert.equal(status, 0, stderr)
    assert.doesNotMatch(stdout, /::error::/u)
  })

  for (const [label, log, full] of [
    ['a file that cannot grow', 'Error: 5149, Severity: 16, State: 3.', true],
    ['a full filegroup', '2026-01-01 spid51 Error: 1105, Severity: 17, State: 2.', true],
    ['a new database without room', 'CREATE FILE encountered operating system error 112(There is not enough space on the disk.)', true],
    ['another failure', 'Error: 1205, Severity: 13, State: 51.', false],
  ]) {
    test(`after a failed run ${label} ${full ? 'is named as a full memory disk' : 'is left to its test'}`, () => {
      const result = look(log, true)
      assert.equal(result.status, 0, result.stderr)
      assert.match(result.stdout, /OOMKilled/u)
      assert.equal(result.stdout.includes('::error::SQL Server ran out of room'), full)
    })
  }
})
