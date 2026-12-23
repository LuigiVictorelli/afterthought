import { copyFileSync } from 'node:fs'
import { build } from 'esbuild'

for (const name of ['main', 'import-worker']) await build({
  entryPoints: [`src/${name}.ts`], outfile: `build/${name}.js`, bundle: true,
  platform: 'node', target: 'node24', external: ['electron']
})
await build({
  entryPoints: ['src/renderer.js'], outfile: 'build/renderer.js',
  platform: 'browser', bundle: true, target: 'es2023'
})
copyFileSync('node_modules/cm-chessboard/assets/pieces/standard.svg', 'build/pieces.svg')
