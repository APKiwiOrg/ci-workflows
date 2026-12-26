// Refuses what the site's config CLI wrote to GITHUB_OUTPUT unless every key is there once with a value the workflows know.
import { appendFileSync, readFileSync } from 'node:fs'

const fail = (reason) => {
  console.error(`Invalid site config output: ${reason}`)
  process.exit(1)
}
const outputFile = process.env.GITHUB_OUTPUT
const rawOutput = readFileSync(outputFile, 'utf8')
const outputs = new Map()
for (const line of rawOutput.split('\n')) {
  if (line === '') continue
  const match = /^([a-z][a-z-]*)=(.*)$/u.exec(line)
  if (!match) fail('expected key=value lines')
  if (outputs.has(match[1])) fail(`duplicate ${match[1]}`)
  outputs.set(match[1], match[2])
}
// Older CLIs reject the catalog profile before emitting outputs. Current CLIs always emit this key.
const missingCatalogOutput = !outputs.has('has-catalog')
if (missingCatalogOutput) outputs.set('has-catalog', 'false')
for (const [key, allowed] of Object.entries({
  'app-location': ['build/client', 'out'],
  'has-form': ['true', 'false'],
  'has-theme': ['true', 'false'],
  'has-accounts': ['true', 'false'],
  'has-catalog': ['true', 'false'],
  analytics: ['cloudflare', 'none'],
})) {
  if (!allowed.includes(outputs.get(key))) fail(`${key} must be one of ${allowed.join(', ')}`)
}
const raw = outputs.get('infra-params')
let params
try {
  params = JSON.parse(raw)
} catch {
  fail('infra-params must be a compact JSON array of repo-relative params paths')
}
if (!Array.isArray(params) || params.length === 0 || JSON.stringify(params) !== raw ||
    !params.every((path) => typeof path === 'string' && path.endsWith('.bicepparam') &&
      !/[\u0000-\u001f\u007f\\:]/u.test(path) &&
      path.split('/').every((part) => part !== '' && part !== '.' && part !== '..'))) {
  fail('infra-params must be a nonempty compact JSON array of repo-relative .bicepparam paths')
}
if (missingCatalogOutput) {
  const separator = rawOutput.endsWith('\n') ? '' : '\n'
  appendFileSync(outputFile, `${separator}has-catalog=false\n`)
}
