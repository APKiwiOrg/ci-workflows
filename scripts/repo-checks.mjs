// Template-managed: canonical copy is game-template/scripts/repo-checks.mjs.
// Shared Git, index and diagnostic plumbing for dependency-free Node.js 22+ repository checks.
import { spawnSync } from 'node:child_process';
import { closeSync, mkdtempSync, openSync, readFileSync, readSync, rmSync, statSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const activeSpools = new Set();
const filenameDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

// A signal ends the process without running finally blocks, which would leave a spool holding a whole
// staged patch in the temp folder. Remove every active spool, then die by the same signal so the hook
// and the shell still see an interrupted run rather than a clean one.
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.once(signal, () => {
    for (const directory of activeSpools) {
      try { dispose(directory); } catch { /* best effort, the process is going down either way */ }
    }
    process.kill(process.pid, signal);
  });
}

// Both pipes go to disk before scanning. A child exit or a reader that stops early must not hide a
// Git failure, and neither output stream may acquire spawnSync's fixed in-memory pipe limit.
function spoolGit(args, { allowed = [0], quiet = false } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'repo-checks-'));
  activeSpools.add(directory);
  const output = join(directory, 'stdout'), error = join(directory, 'stderr');
  const descriptors = [];
  try {
    descriptors.push(openSync(output, 'wx', 0o600));
    descriptors.push(openSync(error, 'wx', 0o600));
    const env = { ...process.env };
    // Git exports these to hooks. Our wildcard and magic pathspecs must keep their own meaning.
    for (const key of ['GIT_LITERAL_PATHSPECS', 'GIT_GLOB_PATHSPECS', 'GIT_NOGLOB_PATHSPECS', 'GIT_ICASE_PATHSPECS']) delete env[key];
    const result = spawnSync('git', ['-c', 'core.quotePath=false', ...args], {
      env, stdio: ['ignore', descriptors[0], descriptors[1]],
    });
    if (result.error || !allowed.includes(result.status)) {
      if (!quiet) for (const chunk of fileChunks(error)) writeSync(2, chunk);
      throw new Error(result.error?.message || `git ${args[0]} failed`);
    }
    return { output, dispose: () => dispose(directory) };
  } catch (error) {
    // Close descriptors before removing files, including on Windows.
    for (const descriptor of descriptors.splice(0)) closeSync(descriptor);
    dispose(directory);
    throw error;
  } finally {
    for (const descriptor of descriptors) closeSync(descriptor);
  }
}
function dispose(directory) {
  rmSync(directory, { recursive: true, force: true });
  activeSpools.delete(directory);
}
function* fileChunks(file) {
  const descriptor = openSync(file, 'r');
  try {
    while (true) {
      const chunk = Buffer.allocUnsafe(64 * 1024);
      const length = readSync(descriptor, chunk);
      if (!length) return;
      yield chunk.subarray(0, length);
    }
  } finally { closeSync(descriptor); }
}
// Retain the current record, not a complete patch/blob. Bytes are joined before decoding so both
// UTF-8 characters and record delimiters can cross disk-read boundaries without corruption.
function* records(file, delimiter) {
  let pieces = [];
  for (const chunk of fileChunks(file)) {
    let start = 0, end;
    while ((end = chunk.indexOf(delimiter, start)) !== -1) {
      const tail = chunk.subarray(start, end);
      yield pieces.length ? Buffer.concat([...pieces, tail]) : tail;
      pieces = [];
      start = end + 1;
    }
    if (start < chunk.length) pieces.push(chunk.subarray(start));
  }
  if (pieces.length) yield Buffer.concat(pieces);
}
export function* treeLines(file) {
  for (const record of records(file, 10)) yield record.toString('utf8');
}
export function* gitLines(args, options) {
  const spool = spoolGit(args, options);
  try { yield* treeLines(spool.output); }
  finally { spool.dispose(); }
}
// Only fixed-size Git metadata uses a string result. Content scans use the iterators above.
export function gitText(args, options) { return [...gitLines(args, options)].join('\n'); }
export function lines(text) {
  const result = text.split('\n');
  if (result.at(-1) === '') result.pop();
  return result;
}
function filename(bytes) {
  try { return filenameDecoder.decode(bytes); }
  catch { throw new Error(`unsupported filename encoding, invalid UTF-8 bytes: ${bytes.toString('hex')}`); }
}
export function* paths(args) {
  const spool = spoolGit(args);
  try {
    for (const record of records(spool.output, 0)) if (record.length) yield filename(record);
  } finally { spool.dispose(); }
}
export function isFile(file) {
  try { return statSync(file).isFile(); }
  catch (error) { if (['ENOENT', 'ENOTDIR'].includes(error.code)) return false; throw error; }
}
export function readTree(file) { return readFileSync(file, 'utf8'); }
export function indexLines(file) { return gitLines(['show', `:${file}`], { quiet: true }); }
export function enterRoot() {
  process.chdir(gitText(['rev-parse', '--show-toplevel'], { quiet: true }).trimEnd());
}
export function stderr(text) { writeSync(2, text + '\n'); }
export function mode(choices, usage) {
  const value = process.argv[2] || 'staged';
  if (!choices.includes(value)) throw new Error(usage || `unknown mode '${value}' (expected: ${choices.join(', ')})`);
  return value;
}
// Git's quoted paths use C escapes, not JSON. Decode octal escapes as bytes before decoding UTF-8.
export function gitPath(name) {
  if (!name.startsWith('"')) return name;
  const bytes = [], escapes = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '\\': 92, '"': 34 };
  let literal = '';
  const flush = () => { bytes.push(Buffer.from(literal)); literal = ''; };
  for (let i = 1; i < name.length - 1; i++) {
    if (name[i] !== '\\') { literal += name[i]; continue; }
    flush();
    const escaped = name[++i];
    if (/[0-7]/.test(escaped)) {
      const octal = name.slice(i).match(/^[0-7]{1,3}/)[0];
      bytes.push(Buffer.from([parseInt(octal, 8)]));
      i += octal.length - 1;
    } else if (Object.hasOwn(escapes, escaped)) bytes.push(Buffer.from([escapes[escaped]]));
    else throw new Error('invalid Git C-quoted filename');
  }
  flush();
  return filename(Buffer.concat(bytes));
}
// Preserve added line numbers even when user configuration joins diff hunks.
export function* addedLines(diff) {
  let file = '', number = 0, header = true;
  for (const line of diff) {
    if (line.startsWith('diff --git ')) { header = true; continue; }
    if (header && line.startsWith('+++ ')) {
      file = gitPath(line.slice(4).replace(/\t$/, '')).slice(2);
      continue;
    }
    const hunk = line.match(/^@@ -[0-9,]+ \+(\d+)/);
    if (hunk) { header = false; number = Number(hunk[1]); continue; }
    if (header) continue;
    if (line.startsWith('+')) yield { file, number: number++, text: line.slice(1) };
    else if (line.startsWith(' ')) number++;
  }
}
export function runCheck(prefix, action) {
  try {
    if (Number(process.versions.node.split('.')[0]) < 22) throw new Error('Node.js 22+ is required');
    process.exitCode = action() || 0;
  } catch (error) {
    stderr(`${prefix}: ${error.message}`);
    process.exitCode = 2;
  } finally {
    for (const directory of activeSpools) dispose(directory);
  }
}
