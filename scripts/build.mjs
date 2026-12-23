import { copyFileSync } from 'node:fs'
import { build } from 'esbuild'

await build({
  entryPoints: ['src/main.ts'], outfile: 'build/main.js', bundle: true,
  platform: 'node', target: 'node24', external: ['electron']
})
await build({
  entryPoints: ['src/renderer.js'], outfile: 'build/renderer.js',
  platform: 'browser', bundle: true, target: 'es2023'
})
copyFileSync('node_modules/cm-chessboard/assets/pieces/standard.svg', 'build/pieces.svg')
