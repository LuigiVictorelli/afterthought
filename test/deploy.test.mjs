import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { closeSync, copyFileSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { makeTemp } from '../scripts/temp.mjs'

const engine = 'stockfish-windows-x86-64-universal.exe'
const powershell = ['-NoProfile', '-ExecutionPolicy', 'Bypass']
const quote = path => `'${path.replaceAll("'", "''")}'`

function write(root, files) {
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(join(root, file, '..'), { recursive: true })
    writeFileSync(join(root, file), text)
  }
}

// Stands in for the new app. It opens its profile, stays open and leaves its process ID there.
const opens = `
  const { mkdirSync, writeFileSync } = require('node:fs')
  mkdirSync('../data')
  writeFileSync('../data/drill.sqlite', String(process.pid))
  setInterval(() => {}, 1000)`

function setUp(t, start = opens) {
  const dir = makeTemp('deploy')
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 8 }))
  const pc = join(dir, "pc [1] ~ o'k")
  const app = join(pc, 'Afterthought')
  const data = join(pc, 'data')
  const shortcut = join(dir, 'Afterthought.lnk')
  const zip = join(dir, 'sent/Afterthought-0123456789ab.zip')
  write(app, { 'Afterthought.exe': 'old', 'resources/app/package.json': 'old', [engine]: 'engine' })
  write(data, { 'games.sqlite': 'games', 'Local Storage/settings': 'settings' })
  write(join(dir, 'build'), { 'resources/app/package.json': '{}', 'resources/app/start.js': start })
  copyFileSync(process.execPath, join(dir, 'build/Afterthought.exe'))
  write(join(dir, 'sent'), { 'Afterthought-0123456789ab.ps1': '', 'Afterthought-ba9876543210.zip': 'older', 'notes.zip': 'mine' })
  execFileSync(join(process.env.SystemRoot, 'System32/tar.exe'),
    ['--format=zip', '-cf', zip, 'Afterthought.exe', 'resources'], { cwd: join(dir, 'build') })
  execFileSync('powershell', [...powershell, '-Command',
    `$link = (New-Object -ComObject WScript.Shell).CreateShortcut(${quote(shortcut)}); ` +
    `$link.TargetPath = ${quote(join(app, 'Afterthought.exe'))}; $link.Arguments = ${quote(`--user-data-dir="${data}"`)}; $link.Save()`])

  // Every file on the made-up PC, so a leftover or a backup shows up too.
  const files = () => Object.fromEntries(readdirSync(pc, { recursive: true }).sort()
    .filter(file => statSync(join(pc, file)).isFile())
    .map(file => [file.replaceAll('\\', '/'), readFileSync(join(pc, file)).toString('latin1').slice(0, 20)]))
  const pack = readFileSync(zip)
  const install = (hash = createHash('sha256').update(readFileSync(zip)).digest('hex'), newest = 'built') =>
    spawnSync('powershell', [...powershell, '-Command', `./scripts/deploy.ps1 -Shortcut ${quote(shortcut)} ` +
      `-Zip ${quote(zip)} -Hash ${hash} -Commit built -Newest { '${newest}' } -Open { Start-Process $exe resources/app/start.js -WorkingDirectory ([WildcardPattern]::Escape($app)) -WindowStyle Hidden }`
    ], { encoding: 'utf8' })
  return { app, data, shortcut, zip, pack, files, install }
}

const options = { skip: process.platform !== 'win32' && 'Windows only' }

test('an install replaces the app, keeps Stockfish, opens like a first install and leaves no backup', options, t => {
  const { data, zip, pack, files, install } = setUp(t)
  const before = files()
  for (let run = 0; run < 2; run++) {
    writeFileSync(zip, pack)
    const { status, stderr } = install()
    assert.equal(status, 0, stderr)
    const { 'data/drill.sqlite': pid, 'Afterthought/Afterthought.exe': exe, ...rest } = files()
    process.kill(Number(pid))
    assert.notEqual(exe, before['Afterthought/Afterthought.exe'])
    assert.deepEqual(rest, {
      'Afterthought/resources/app/package.json': '{}', 'Afterthought/resources/app/start.js': opens.slice(0, 20),
      [`Afterthought/${engine}`]: 'engine'
    })
    assert.deepEqual(readdirSync(join(zip, '..')), ['notes.zip'])
    write(data, { 'games.sqlite': 'games' })
  }
})

test('a new version that closes by itself is replaced by the old one', options, t => {
  const { files, install } = setUp(t, opens.replace('setInterval(() => {}, 1000)', ''))
  const before = files()
  const { status, stderr } = install()
  assert.equal(status, 1)
  assert.match(stderr, /closed right after/)
  assert.deepEqual(files(), before)
})

test('an install changes nothing while the app is open', options, async t => {
  const { app, files, install } = setUp(t)
  const exe = join(app, 'Afterthought.exe')
  copyFileSync(process.execPath, exe)
  const before = files()
  const child = spawn(exe, ['-e', 'setInterval(() => {}, 1000)'])
  await once(child, 'spawn')
  const { status, stderr } = install()
  child.kill()
  await once(child, 'exit')
  assert.equal(status, 1)
  assert.match(stderr, /Afterthought is open/)
  assert.deepEqual(files(), before)
})

test('a failed install leaves the old app and its data', options, t => {
  const { app, data, zip, files, install } = setUp(t)
  const before = files()
  const fails = (reason, ...args) => {
    const { status, stderr } = install(...args)
    assert.equal(status, 1)
    assert.match(stderr, reason)
    assert.deepEqual(files(), before)
  }
  fails(/The ZIP changed on its way here/, '0')
  fails(/no longer the newest main/, undefined, 'newer')

  // The data moves first, so a file held in the app's folder fails the install halfway.
  for (const path of [join(app, engine), join(data, 'games.sqlite')]) {
    const held = openSync(path)
    try { fails(/Exception calling "Move"/) } finally { closeSync(held) }
  }

  const notes = join(app, 'notes.txt')
  writeFileSync(notes, 'mine')
  before['Afterthought/notes.txt'] = 'mine'
  fails(/Move these out of the app's folder/)
  rmSync(notes, { recursive: true, maxRetries: 8 })
  delete before['Afterthought/notes.txt']

  writeFileSync(zip, 'damaged')
  fails(/Could not extract the ZIP/)
})

test('the next run undoes or finishes an interrupted install', options, t => {
  const { app, data, files, install } = setUp(t)
  const before = files()
  const settle = () => assert.match(install('0').stderr, /The ZIP changed on its way here/)

  renameSync(data, data + '.old')
  write(app + '.new', { 'Afterthought.exe': 'new' })
  settle()
  assert.deepEqual(files(), before)

  renameSync(data, data + '.old')
  renameSync(app, app + '.old')
  settle()
  assert.deepEqual(files(), before)

  renameSync(data, data + '.old')
  renameSync(app, app + '.old')
  write(app, { 'Afterthought.exe': 'new' })
  settle()
  assert.deepEqual(files(), before)

  renameSync(data, data + '.old')
  renameSync(app, app + '.done')
  write(app, { 'Afterthought.exe': 'new' })
  settle()
  assert.deepEqual(files(), { 'Afterthought/Afterthought.exe': 'new' })
})

test('the printed command finds the ZIP beside the script', options, t => {
  const { shortcut, zip, files } = setUp(t)
  const before = files()
  const script = zip.replace(/zip$/, 'ps1')
  copyFileSync('scripts/deploy.ps1', script)
  const { stderr } = spawnSync('powershell', [...powershell, '-File', script,
    '-Shortcut', shortcut, '-Hash', '0', '-Commit', 'built'], { encoding: 'utf8' })
  assert.match(stderr, /The ZIP changed on its way here/)
  assert.deepEqual(files(), before)
})
