import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, openAsBlob, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import pkg from '../package.json' with { type: 'json' }

assert.equal(process.platform, 'win32')
assert.equal(process.arch, 'x64')
const zip = resolve('dist/Afterthought-win32-x64.zip')
const tar = join(process.env.SystemRoot, 'System32', 'tar.exe')
const runtime = 'node_modules/electron/dist'
assert.equal(readFileSync(`${runtime}/version`, 'utf8').trim(), pkg.devDependencies.electron)
const { name, productName, version, main, license } = pkg
const manifest = Buffer.from(JSON.stringify({ name, productName, version, main, license }))
const files = new Map([
  ['Afterthought.exe', `${runtime}/electron.exe`],
  ['resources/app/package.json', manifest],
  ['resources/app/LICENSE', 'LICENSE'],
  ['resources/app/build/main.js', 'build/main.js'],
  ['resources/app/build/import-worker.js', 'build/import-worker.js'],
  ['resources/app/build/preload.js', 'build/preload.js'],
  ['resources/app/build/renderer.js', 'build/renderer.js'],
  ['resources/app/build/pieces.svg', 'build/pieces.svg'],
  ['resources/app/LICENSE-chess.js.txt', 'node_modules/chess.js/LICENSE'],
  ['resources/app/LICENSE-cm-chessboard.txt', 'node_modules/cm-chessboard/LICENSE'],
  ['resources/app/src/index.html', 'src/index.html'],
  ['resources/app/src/style.css', 'src/style.css']
])
for (const file of [
  'LICENSE', 'LICENSES.chromium.html', 'chrome_100_percent.pak', 'chrome_200_percent.pak',
  'd3dcompiler_47.dll', 'dxcompiler.dll', 'electron_wer.dll', 'ffmpeg.dll', 'icudtl.dat',
  'locales/en-US.pak', 'resources.pak', 'snapshot_blob.bin', 'v8_context_snapshot.bin',
  'vk_swiftshader.dll', 'vk_swiftshader_icd.json', 'vulkan-1.dll', 'version'
]) files.set(file, `${runtime}/${file}`)

function pack(dir) {
  for (const [file, source] of files) {
    const target = join(dir, file)
    mkdirSync(dirname(target), { recursive: true })
    if (Buffer.isBuffer(source)) writeFileSync(target, source)
    else copyFileSync(source, target)
  }
  mkdirSync(dirname(zip), { recursive: true })
  execFileSync(tar, ['--format=zip', '-cf', zip, ...files.keys()], { cwd: dir })
  console.log('Created dist/Afterthought-win32-x64.zip')
}

async function verify(dir) {
  const archive = await openAsBlob(zip)
  assert.equal(await archive.slice(0, 4).text(), 'PK\x03\x04', 'Expected a ZIP file')
  const listing = execFileSync(tar, ['-tf', zip], { encoding: 'utf8' }).trimEnd().split(/\r?\n/)
  assert.deepEqual(listing.sort(), [...files.keys()].sort())
  execFileSync(tar, ['-xf', zip, '-C', dir])
  for (const [file, source] of files) {
    const expected = Buffer.isBuffer(source) ? source : readFileSync(source)
    assert.ok(readFileSync(join(dir, file)).equals(expected), `Unexpected bytes in ${file}`)
  }
  console.log(`Verified ${files.size} ZIP entries. Launching extracted Afterthought.exe`)
  const result = spawnSync(process.execPath, ['--test', 'test/window.test.mjs'], {
    env: { ...process.env, AFTERTHOUGHT_EXE: join(dir, 'Afterthought.exe') },
    stdio: 'inherit'
  })
  if (result.error) throw result.error
  process.exitCode = result.status ?? 1
}

const root = mkdtempSync(join(tmpdir(), 'afterthought-zip-'))
try {
  if (process.argv[2] === '--verify') {
    const dir = join(root, 'Afterthought [1] ~')
    mkdirSync(dir)
    await verify(dir)
  } else pack(root)
} finally {
  rmSync(root, { recursive: true, force: true, maxRetries: 8 })
}
