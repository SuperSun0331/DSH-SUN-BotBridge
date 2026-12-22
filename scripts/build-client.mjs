import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

// The bundle is a single concatenation, not a module graph. The client source is
// a plain script whose `module.exports` stays in place: the factory wrapper below
// provides `module`, `exports` and `require`, so the source evaluates as the
// plugin's own module body.
const sourcePath = new URL('../client/client-source.cjs', import.meta.url)
const outputPath = new URL('../lib/client.js', import.meta.url)
const source = await readFile(sourcePath, 'utf8')

const header = [
  'window.__ModuleLoader__.load({',
  '  id: "dsh-sun-botbridge",',
  '  factory: (require) => {',
  '    var module = { exports: {} };',
  '    var exports = module.exports;',
  '',
].join('\n')

const footer = [
  '',
  '    return module.exports;',
  '  },',
  '});',
  '',
].join('\n')

await mkdir(fileURLToPath(new URL('../lib/', import.meta.url)), { recursive: true })
const bundle = `${header}${source}${footer}`
await writeFile(outputPath, bundle, 'utf8')

// A CSS comment inside the `ensureStyles` template literal that happens to
// contain a backtick silently ends the literal and leaves an unparsable bundle
// that only shows up as "import failed" in the browser console. Parse it here
// so a broken build fails at build time.
try {
  new Function(bundle)
} catch (error) {
  console.error(`client bundle does not parse: ${error.message}`)
  process.exit(1)
}

console.log(`built client bundle: ${fileURLToPath(outputPath)}`)
