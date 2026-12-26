// Stub commands for the process boundary, written once for a test file, since macOS scans each new script on its first run.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** A folder of these commands to put ahead on PATH. Each stub takes what differs between tests from the environment. */
export function stubFolder(commands) {
  const folder = mkdtempSync(join(tmpdir(), 'ciwf-stubs-'))
  process.on('exit', () => rmSync(folder, { recursive: true, force: true }))
  for (const [name, lines] of Object.entries(commands)) writeFileSync(join(folder, name), `${lines.join('\n')}\n`, { mode: 0o700 })
  return folder
}
