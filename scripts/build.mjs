import { build } from 'esbuild'
import fs from 'node:fs/promises'
import path from 'node:path'
import { createRequire } from 'node:module'
import postcss from 'postcss'
import tailwind from '@tailwindcss/postcss'
import ts from 'typescript'

const root = path.resolve(import.meta.dirname, '..')
const backend = await build({
  absWorkingDir: root, entryPoints: { index: 'src/index.ts', api: 'src/api.ts' }, outdir: 'lib', bundle: true, splitting: true,
  format: 'esm', platform: 'node', target: 'node22', sourcemap: true, metafile: true,
  external: ['cordis', 'cosmokit', 'schemastery', '@luckylillia-dev/plugin-sdk', '@luckylillia-dev/plugin-sdk/*', '@luckylillia-dev/plugin-nt-protocol/*'],
  banner: { js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);" },
})
// OneBot owns its actions/converters. NTQQ public APIs and helpers stay in the running NT plugin so module state is shared.
const forbidden = Object.keys(backend.metafile.inputs).filter(file =>
  /(?:^|[/\\])(?:native|qqProtocol|direct-lib)(?:[/\\])/.test(file) || /LuckyLillia\.Bot[/\\]src/.test(file)
  || /(?:@luckylillia-dev[/\\]plugin-nt-protocol|lucky-lillia-plugin-ntqq-protocol)(?:[/\\]|$)/.test(file))
if (forbidden.length) throw new Error(`OneBot must import NTQQ public modules externally instead of bundling them: ${forbidden.join(', ')}`)
// Remove obsolete hashed chunks left by earlier builds before packing.
const outputs = new Set(Object.keys(backend.metafile.outputs).map(file => path.resolve(root, file)))
for (const entry of await fs.readdir(path.join(root, 'lib'), { withFileTypes: true })) {
  if (!entry.isFile() || !/^chunk-[\w-]+\.js(?:\.map)?$/.test(entry.name)) continue
  const file = path.join(root, 'lib', entry.name)
  if (!outputs.has(file)) await fs.unlink(file)
}
await build({
  absWorkingDir: root, entryPoints: ['src/client/index.tsx'], outfile: 'lib/client/module.js', bundle: true,
  format: 'esm', platform: 'browser', target: 'es2022', jsx: 'automatic',
  external: ['react', 'react/*', 'react-dom', 'react-dom/*', '@luckylillia-dev/plugin-sdk/webui'],
})
const require = createRequire(import.meta.url)
const tw = path.dirname(require.resolve('tailwindcss/package.json')).split(path.sep).join('/')
const css = '@import "' + tw + '/theme.css" layer(theme);\n'
  + '@import "' + tw + '/utilities.css" layer(utilities) source(none);\n'
  + '@source "' + path.join(root, 'src/client').split(path.sep).join('/') + '";\n'
  + '@custom-variant dark (&:where(.dark, .dark *));\n'
const styled = await postcss([tailwind({ base: root, optimize: true })]).process(css, { from: path.join(root, 'client.css') })
await fs.writeFile(path.join(root, 'lib/client/style.css'), styled.css)
await fs.writeFile(path.join(root, 'lib/client/index.js'), `import apply from './module.js'
export default function(ctx) {
  if (ctx.style) { ctx.style('utilities', ${JSON.stringify(styled.css)}, { scope: 'plugin', when: 'loaded' }); return apply(ctx) }
  const style = document.createElement('link')
  style.rel = 'stylesheet'
  style.href = new URL('./style.css', import.meta.url).href
  document.head.append(style)
  try { const stop = apply(ctx); return () => { if (typeof stop === 'function') stop(); style.remove() } }
  catch (error) { style.remove(); throw error }
}
`)
await fs.mkdir(path.join(root, 'lib/types'), { recursive: true })
const config = ts.readConfigFile(path.join(root, 'tsconfig.json'), ts.sys.readFile)
const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, root)
const program = ts.createProgram(parsed.fileNames.filter(file => !file.includes('/client/')), {
  ...parsed.options, declaration: true, emitDeclarationOnly: true, noEmit: false,
  rootDir: path.join(root, 'src'), outDir: path.join(root, 'lib/types'),
})
const emitted = program.emit()
const errors = [...ts.getPreEmitDiagnostics(program), ...emitted.diagnostics].filter(d => d.category === ts.DiagnosticCategory.Error)
if (errors.length) throw new Error(ts.formatDiagnosticsWithColorAndContext(errors, {
  getCanonicalFileName: name => name, getCurrentDirectory: () => root, getNewLine: () => '\n',
}))
console.log('Built OneBot 11 adapter and WebUI')
