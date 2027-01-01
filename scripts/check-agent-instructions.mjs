// Template-managed: canonical copy is game-template/scripts/check-agent-instructions.mjs.
// Keeps root instructions within 16 KiB, leaving room under Codex's default 32 KiB budget for global
// guidance and directory-specific rules, and keeps every topic doc within two hops of AGENTS.md.
// The Routing table follows ICM: https://github.com/RinDig/Interpretable-Context-Methodology
// Default: staged index bytes. --tree: working-tree bytes for CI, including CRLF and UTF-8 bytes.
// Both modes take tracked paths from the index, so letter case counts on every filesystem.
import { statSync } from 'node:fs';
import { posix } from 'node:path';
import { enterRoot, gitText, indexLines, isFile, mode, paths, readTree, runCheck, stderr } from './repo-checks.mjs';

const roots = ['AGENTS.md', 'AGENTS.override.md', 'CLAUDE.md'];
const files = new Set(), folders = new Set(), symlinks = new Set();
const external = /^(?:[a-z][a-z\d+.-]*:|\/\/)/i;
const codeSpan = /(?<![`\\])(`+)(?!`)([\s\S]*?)(?<!`)\1(?!`)/g;
const linkTarget = /\]\(\s*(?:<([^<>\n]*)>|([^\s()<]*(?:\([^\s()]*\)[^\s()]*)*))(?:\s+(?:"[^"]*"|'[^']*'|\([^()]*\)))?\s*\)/g;

const httpsTarget = /(?:^|[\s(<])https:\/\/[a-z\d][\w-]*(?:\.[\w-]+)+/i;

// Lines with fenced code and HTML comments emptied, which also ends a table, and reference links written inline.
function prose(text) {
  let fence = '';
  const unfenced = text.split(/\r?\n/).map(line => {
    if (fence) {
      if (/^[\s>]*(`+|~+)\s*$/.exec(line)?.[1].startsWith(fence)) fence = '';
      return '';
    }
    fence = /^[\s>]*(?:(?:[-*+]|\d+[.)])\s+)*(`{3,}(?=[^`]*$)|~{3,})/.exec(line)?.[1] ?? '';
    return fence ? '' : line;
  }).join('\n');
  const lines = unfenced.replace(/`[^`\n]*`|<!--[\s\S]*?-->/g,
    match => match.startsWith('<!--') ? match.replace(/[^\n]+/g, '') : match).split('\n');
  const definitions = new Map();
  for (const line of lines) {
    const definition = /^\s{0,3}\[([^\]^][^\]]*)\]:\s*(?:<([^<>]+)>|([^\s<>]+))/.exec(line);
    const id = definition?.[1].toLowerCase();
    if (definition && !definitions.has(id)) definitions.set(id, definition[2] ?? definition[3]);
  }
  return lines.join('\n').replace(/\[([^[\]]+)\](?:\[([^[\]]*)\])?(?![[(:])/g, (all, label, id) => {
    const target = definitions.get((id || label).toLowerCase());
    return target ? `[${label}](<${target}>)` : all;
  }).split('\n');
}

// Relative links and backticked paths. Code that labels a link is skipped, because the link is the target.
function targets(lines) {
  const links = [], code = [];
  for (const block of lines.join('\n').split(/\n[ \t]*\n/)) {
    for (const span of block.matchAll(codeSpan)) {
      const isLabel = /^[^[\]]*\]\(/.test(block.slice(span.index + span[0].length));
      if (!isLabel && !/[\s*<{]/.test(span[2]) && !external.test(span[2])) code.push(span[2]);
    }
    for (const link of block.replace(codeSpan, '').matchAll(linkTarget)) {
      const target = link[1] ?? link[2];
      if (target && !external.test(target)) links.push(target);
    }
  }
  return { links, code };
}

function cells(line) {
  return line.trim().replace(/^\||(?<!\\)\|$/g, '').split(/(?<!\\)\|/).map(cell => cell.replaceAll('\\|', '|').trim());
}

function routing(lines) {
  const start = lines.findIndex(line => /^\s{0,3}##\s+Routing\s*#*\s*$/.test(line));
  if (start === -1) return { rows: [], problem: 'has no "## Routing" heading' };
  const tables = [];
  for (let i = start + 1; i < lines.length && !/^\s{0,3}#{1,2}(?:\s|$)/.test(lines[i]); i++) {
    if (!lines[i].includes('|') || !/^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/.test(lines[i + 1] ?? '')) continue;
    const table = { header: cells(lines[i]), rows: [] };
    if (table.header.length !== cells(lines[i + 1]).length) continue;
    for (i += 2; lines[i]?.includes('|'); i++) table.rows.push(cells(lines[i]));
    tables.push(table);
    i--;
  }
  if (!tables.length) return { rows: [], problem: 'has no table under "## Routing"' };
  const valid = tables.filter(({ header }) => /^task$/i.test(header[0]) && /^go to$/i.test(header[1]));
  if (valid.length) {
    const rows = valid.flatMap(table => table.rows);
    return { rows, problem: rows.length ? '' : 'has a Routing table with no rows' };
  }
  // A misnamed table still has its rows checked, so one run shows every break.
  const { header: [first, second = ''], rows } = tables[0];
  return { rows, problem: `has a Routing table headed "${first}" and "${second}", not "Task" and "Go To"` };
}

const withoutSection = target => target.replace(/#.*/s, '');
function fromFile(path, from) {
  return path ? posix.join(path.startsWith('/') ? '.' : posix.dirname(from), path).replace(/\/$/, '') : from;
}
const repoPath = (target, from) => fromFile(withoutSection(target), from);
function linkPath(link, from) {
  const path = withoutSection(link);
  try { return fromFile(decodeURIComponent(path), from); }
  catch { return fromFile(path, from); }
}
function caseHint(path) {
  const actual = [...files, ...folders].find(name => name.toLowerCase() === path.toLowerCase());
  return actual ? `, letter case differs from ${actual}` : '';
}

// A folder stands for its own README.md or INDEX.md, never for the other files in it.
function filesNamed(text, from) {
  const { links, code } = targets(prose(text));
  return [...links.map(link => linkPath(link, from)), ...code.flatMap(path => [repoPath(path, '.'), repoPath(path, from)])]
    .flatMap(path => folders.has(path) ? [posix.join(path, 'README.md'), posix.join(path, 'INDEX.md')] : path)
    .filter(path => files.has(path));
}

runCheck('check-agent-instructions', () => {
  const tree = mode(['staged', '--tree'], 'expected staged or --tree') === '--tree';
  enterRoot();
  for (const entry of paths(['ls-files', '-z', '--stage'])) {
    const [, type, stage, path] = /^(\d+) [0-9a-f]+ (\d)\t([\s\S]+)$/.exec(entry);
    if (!tree && stage !== '0') continue;
    (type === '160000' ? folders : files).add(path);
    if (type === '120000') symlinks.add(path);
    for (let folder = posix.dirname(path); !folders.has(folder); folder = posix.dirname(folder)) folders.add(folder);
  }
  // The index holds a symlink's destination, not its content, so neither mode reads through one.
  const read = file => {
    if (!files.has(file) || symlinks.has(file) || (tree && !isFile(file))) return null;
    return tree ? readTree(file) : [...indexLines(file)].join('\n');
  };
  let broken = false;
  const report = (found, fix) => {
    if (!found.length) return;
    for (const line of found) stderr(`check-agent-instructions: ${line}`);
    stderr(fix);
    broken = true;
  };

  let total = 0;
  for (const file of roots) {
    if (tree) total += isFile(file) ? statSync(file).size : 0;
    else if (files.has(file)) total += Number(gitText(['cat-file', '-s', `:${file}`]).trim());
  }
  if (total > 16384) report([`root guidance is ${total} bytes, limit 16384.`],
    'Move task-specific reference material to linked docs and keep binding rules in the root.');

  const agents = read('AGENTS.md'), claude = read('CLAUDE.md');
  if (agents === null) {
    report(['AGENTS.md: is missing, or not tracked under exactly that name'],
      'Keep the shared instructions in a tracked AGENTS.md at the repository root, with a "## Routing" table.');
    return 1;
  }
  if (claude !== null && !prose(claude).some(line => /^\s{0,3}@(?:\.\/)?AGENTS\.md\s*$/.test(line))) {
    report(['CLAUDE.md: has no line "@AGENTS.md"'],
      'Add that line on its own. Claude Code reads only CLAUDE.md when both files exist.');
  }

  const lines = prose(agents);
  const { rows, problem } = routing(lines);
  const routes = rows.map(([task, goTo = '']) => ({ task, goTo, ...targets([goTo]) }));
  const unrouted = routes.filter(({ goTo, links, code }) => !links.length && !code.length && !httpsTarget.test(goTo.replace(codeSpan, '')));
  report([...problem ? [`AGENTS.md: ${problem}`] : [],
    ...unrouted.map(({ task }) => `AGENTS.md: Routing row "${task}" has no target`)],
  'Use a "## Routing" heading, a "| Task | Go To |" table, and in each row a link, a backticked repository path or an https link. See https://github.com/RinDig/Interpretable-Context-Methodology');

  const dead = new Set();
  const collect = (kind, target, path) => {
    if (!files.has(path) && !folders.has(path)) {
      dead.add(`AGENTS.md: ${kind} ${target} is not a tracked file or folder${caseHint(path)}`);
    }
  };
  for (const link of targets(lines).links) collect('link', link, linkPath(link, 'AGENTS.md'));
  for (const path of routes.flatMap(route => route.code)) collect('Routing path', path, repoPath(path, 'AGENTS.md'));
  report([...dead], 'Correct the path, or git add the file. Backticks in the Go To column hold only repository paths.');

  const docs = [...files].filter(file => /^docs\/[^/]+\.md$/.test(file));
  const named = new Set(filesNamed(agents, 'AGENTS.md')), reached = new Set(named);
  for (const file of named) {
    if (docs.every(doc => reached.has(doc))) break;
    if (/\.md$/i.test(file)) for (const next of filesNamed(read(file) ?? '', file)) reached.add(next);
  }
  report(docs.filter(doc => !reached.has(doc))
    .map(doc => `${doc}: is named neither in AGENTS.md nor in a Markdown file AGENTS.md names`),
  'Add each doc to the Routing table, or link it from a doc that AGENTS.md links.');

  if (broken) return 1;
  console.log(`check-agent-instructions: ${total} / 16384 bytes`);
});
