import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, openAsBlob, readFileSync, readSync, rmSync, writeFileSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import pkg from '../package.json' with { type: 'json' }
import { runTests } from './test.mjs'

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
  ['resources/app/LICENSE-chess.js.txt', 'node_modules/chess.js/LICENSE'],
  ['resources/app/LICENSE-cm-chessboard.txt', 'node_modules/cm-chessboard/LICENSE']
])
for (const file of [
  'LICENSE', 'build/main.js', 'build/import-worker.js', 'build/preload.js', 'build/renderer.js',
  'build/index.html', 'src/style.css'
]) files.set(`resources/app/${file}`, file)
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
  const expected = Buffer.alloc(1024 * 1024)
  const actual = Buffer.alloc(expected.length)
  for (const [file, source] of files) {
    const target = join(dir, file)
    const mismatch = `Unexpected bytes in ${file}`
    if (Buffer.isBuffer(source)) {
      assert.ok(readFileSync(target).equals(source), mismatch)
      continue
    }
    await using original = await open(source)
    await using extracted = await open(target)
    for (;;) {
      const size = readSync(original.fd, expected)
      assert.equal(readSync(extracted.fd, actual), size, mismatch)
      if (!size) break
      assert.ok(expected.subarray(0, size).equals(actual.subarray(0, size)), mismatch)
    }
  }
  console.log(`Verified ${files.size} ZIP entries. Launching extracted Afterthought.exe`)
  await runTests(join(dir, 'Afterthought.exe'))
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
