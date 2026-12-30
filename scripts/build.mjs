import { readFileSync, writeFileSync } from 'node:fs'
import { build } from 'esbuild'

for (const name of ['main', 'import-worker']) await build({
  entryPoints: [`src/${name}.ts`], outfile: `build/${name}.js`, bundle: true,
  platform: 'node', target: 'node24', external: ['electron']
})
await build({
  entryPoints: ['src/renderer.ts'], outfile: 'build/renderer.js',
  platform: 'browser', bundle: true, target: 'es2023', loader: { '.wav': 'binary' }
})
const html = readFileSync('src/index.html', 'utf8')
const pieces = readFileSync('node_modules/cm-chessboard/assets/pieces/standard.svg', 'utf8')
writeFileSync('build/index.html', html.replace('{{pieces.svg}}', () => pieces))
