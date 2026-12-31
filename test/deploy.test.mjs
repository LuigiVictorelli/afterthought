import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { assertTested } from '../scripts/github.mjs'
import { makeTemp } from '../scripts/temp.mjs'

const script = readFileSync('scripts/deploy.ps1')
const wrong = '0'.repeat(64)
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

// Folders the player made. No install may take them for its own.
const mine = { 'Afterthought.old/notes': 'mine', 'Afterthought.new/notes': 'mine', 'data.old/games.sqlite': 'backup' }

function setUp(t, start = opens) {
  const dir = makeTemp('deploy')
  let holder
  t.after(() => {
    holder?.kill()
    rmSync(dir, { recursive: true, force: true, maxRetries: 8 })
  })
  const pc = join(dir, "pc [1] ~ o'k")
  const app = join(pc, 'Afterthought')
  const data = join(pc, 'data')
  const shortcut = join(dir, 'Afterthought.lnk')
  const zip = join(dir, 'sent/Afterthought-0123456789ab.zip')
  write(app, { 'Afterthought.exe': 'old', 'resources/app/package.json': 'old', [engine]: 'engine' })
  write(data, { 'games.sqlite': 'games', 'Local Storage/settings': 'settings' })
  write(pc, mine)
  write(join(dir, 'build'), { 'resources/app/package.json': '{}', 'resources/app/start.js': start })
  copyFileSync(process.execPath, join(dir, 'build/Afterthought.exe'))
  write(join(dir, 'sent'), { 'Afterthought-0123456789ab.ps1': script, 'Afterthought-ba9876543210.zip': 'older', 'notes.zip': 'mine' })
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
  const command = (hash = createHash('sha256').update(readFileSync(zip)).digest('hex'), newest = 'built') =>
    `& ${quote(zip.replace(/zip$/, 'ps1'))} -Shortcut ${quote(shortcut)} -Zip ${quote(zip)} -Hash ${hash} -Commit built -Newest { '${newest}' } ` +
    '-Open { Start-Process $exe resources/app/start.js -WorkingDirectory ([WildcardPattern]::Escape($app)) -WindowStyle Hidden }'
  const install = (...args) => spawnSync('powershell', [...powershell, '-Command', command(...args)], { encoding: 'utf8' })
  // Another program that reads a file, so nothing can delete it. Returns a function that lets go of it.
  const hold = async file => {
    holder = spawn('powershell', [...powershell, '-Command',
      `$file = [IO.File]::Open(${quote(file)}, 'Open', 'Read', 'Read'); 'held'; [void][Console]::In.ReadLine(); $file.Close()`])
    await once(holder.stdout, 'data')
    return async () => {
      holder.stdin.end('\n')
      await once(holder, 'exit')
    }
  }
  return { app, data, shortcut, zip, pack, files, command, install, hold }
}

const options = { skip: process.platform !== 'win32' && 'Windows only' }

test('an install replaces the app, keeps Stockfish, opens like a first install and leaves no backup', options, t => {
  const { data, zip, pack, files, install } = setUp(t)
  const before = files()
  for (let run = 0; run < 2; run++) {
    writeFileSync(zip, pack)
    writeFileSync(zip.replace(/zip$/, 'ps1'), script)
    const { status, stderr } = install()
    assert.equal(status, 0, stderr)
    const { 'data/drill.sqlite': pid, 'Afterthought/Afterthought.exe': exe, ...rest } = files()
    process.kill(Number(pid))
    assert.notEqual(exe, before['Afterthought/Afterthought.exe'])
    assert.deepEqual(rest, {
      'Afterthought/resources/app/package.json': '{}', 'Afterthought/resources/app/start.js': opens.slice(0, 20),
      [`Afterthought/${engine}`]: 'engine', ...mine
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
  fails(/The ZIP changed on its way here/, wrong)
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
  // Even a build that could be installed only undoes the earlier one, so the games are never lost right after they come back.
  const settle = () => {
    const { status, stderr } = install()
    assert.equal(status, 1)
    assert.match(stderr, /did not finish, so it was undone/)
  }

  renameSync(data, data + '.deploy-old')
  write(app + '.deploy-new', { 'Afterthought.exe': 'new' })
  settle()
  assert.deepEqual(files(), before)

  renameSync(data, data + '.deploy-old')
  renameSync(app, app + '.deploy-old')
  settle()
  assert.deepEqual(files(), before)

  renameSync(data, data + '.deploy-old')
  renameSync(app, app + '.deploy-old')
  write(app, { 'Afterthought.exe': 'new' })
  // Windows holds a program's file like this before the program shows up as running. The old data must stay out of its reach.
  const halfway = files()
  const held = openSync(join(app, 'Afterthought.exe'))
  // PowerShell breaks long lines anywhere.
  try { assert.match(install().stderr.replaceAll(/\r?\n/g, ''), /not fully back yet.*Afterthought\.deploy-old.*data\.deploy-old/) } finally { closeSync(held) }
  assert.deepEqual(files(), halfway)
  settle()
  assert.deepEqual(files(), before)

  renameSync(data, data + '.deploy-old')
  renameSync(app, app + '.deploy-done-ba9876543210')
  write(app, { 'Afterthought.exe': 'new' })
  assert.match(install(wrong).stderr, /The ZIP changed on its way here/)
  assert.deepEqual(files(), { 'Afterthought/Afterthought.exe': 'new', ...mine })
})

test('the printed command finds the ZIP beside the script', options, t => {
  const { shortcut, zip, files } = setUp(t)
  const before = files()
  const { stderr } = spawnSync('powershell', [...powershell, '-File', zip.replace(/zip$/, 'ps1'),
    '-Shortcut', shortcut, '-Hash', wrong, '-Commit', 'built'], { encoding: 'utf8' })
  assert.match(stderr, /The ZIP changed on its way here/)
  assert.deepEqual(files(), before)
})

// Presses Ctrl+C while the new version opens, and returns the install's exit code.
function interrupt({ data, zip, command }) {
  // Like the printed command, this runs a file. Windows PowerShell reports other exit codes for a command.
  const file = join(zip, '../../install.ps1')
  writeFileSync(file, command())
  // The install gets a console of its own, and a second PowerShell joins it to press Ctrl+C there.
  const encode = script => Buffer.from(script, 'utf16le').toString('base64')
  const press = `
    $name = '[DllImport("kernel32")] public static extern bool '
    Add-Type -Namespace Win -Name Console -MemberDefinition ($name + 'FreeConsole();' + $name + 'AttachConsole(uint id);' +
      $name + 'SetConsoleCtrlHandler(System.IntPtr handler, bool ignore);' + $name + 'GenerateConsoleCtrlEvent(uint key, uint group);')
    [void][Win.Console]::FreeConsole()
    if (-not [Win.Console]::AttachConsole(ID)) { exit 3 }
    [void][Win.Console]::SetConsoleCtrlHandler([IntPtr]::Zero, $true)
    if (-not [Win.Console]::GenerateConsoleCtrlEvent(0, 0)) { exit 4 }
    Start-Sleep -Milliseconds 300`
  // Whoever started the tests may have turned Ctrl+C off, and the install would inherit that.
  const { status, stdout, stderr } = spawnSync('powershell', [...powershell, '-Command', `
    Add-Type -Namespace Win -Name Keys -MemberDefinition '[DllImport("kernel32")] public static extern bool SetConsoleCtrlHandler(System.IntPtr handler, bool ignore);'
    [void][Win.Keys]::SetConsoleCtrlHandler([IntPtr]::Zero, $false)
    $install = Start-Process powershell '${powershell.join(' ')} -File "${file}"' -PassThru -WindowStyle Hidden
    # Windows PowerShell only knows the exit code later if the handle was opened now.
    [void]$install.Handle
    $limit = (Get-Date).AddSeconds(60)
    while (-not (Test-Path -LiteralPath ${quote(join(data, 'drill.sqlite'))})) {
      if ((Get-Date) -gt $limit) { exit 2 }
      Start-Sleep -Milliseconds 100
    }
    $press = [Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('${encode(press)}')).Replace('ID', $install.Id)
    powershell ${powershell.join(' ')} -EncodedCommand ([Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($press)))
    if ($LASTEXITCODE) { exit $LASTEXITCODE }
    if (-not $install.WaitForExit(60000)) { $install.Kill(); exit 5 }
    $install.ExitCode`], { encoding: 'utf8' })
  assert.equal(status, 0, stderr)
  return Number(stdout)
}

// The stand-in also starts a program that works in the folder, so Windows cannot move or delete it.
// It leaves both process IDs in the new profile.
const opensAndHolds = folder => opens.replace('String(process.pid)', `process.pid + ' ' + require('node:child_process')
  .spawn(require('node:path').resolve('../holder.exe'), ['-e', 'setInterval(() => {}, 1000)'],
    { cwd: '${folder}', detached: true, stdio: 'ignore' }).pid`)

test('Ctrl+C while the new version opens brings back the old version', options, t => {
  const pc = setUp(t)
  const before = pc.files()
  interrupt(pc)
  assert.deepEqual(pc.files(), before)
})

test('Ctrl+C reports a failure if the old games cannot go back yet, and the same command brings them back', options, t => {
  const pc = setUp(t, opensAndHolds('../data'))
  copyFileSync(process.execPath, join(pc.data, '../holder.exe'))
  const before = pc.files()
  const code = interrupt(pc)
  process.kill(Number(readFileSync(join(pc.data, 'drill.sqlite'), 'utf8').split(' ')[1]))
  assert.equal(code, 1)
  assert.equal(pc.files()['data.deploy-old/games.sqlite'], 'games')
  assert.match(pc.install().stderr, /did not finish, so it was undone/)
  assert.deepEqual(pc.files(), before)
})

test('files still in use never fail a finished install, and the same command deletes them later', options, async t => {
  let app
  t.after(() => app && process.kill(app))
  const { data, zip, files, install, hold } = setUp(t, opensAndHolds('../data.deploy-old/Local Storage'))
  copyFileSync(process.execPath, join(data, '../holder.exe'))
  const release = await hold(zip)

  const first = install()
  const ids = readFileSync(join(data, 'drill.sqlite'), 'utf8').split(' ').map(Number)
  app = ids[0]
  assert.equal(first.status, 0, first.stderr)
  assert.match(first.stdout, /Installed and opened built/)
  for (const name of ['data.deploy-old', 'Afterthought-0123456789ab.zip']) assert.ok(first.stdout.includes(name), first.stdout)

  process.kill(ids[1])
  await release()
  write(data, { 'games.sqlite': 'played since' })
  // A newer build can arrive before the cleanup.
  const newer = ['Afterthought-cdef01234567.ps1', 'Afterthought-cdef01234567.zip']
  write(join(zip, '..'), Object.fromEntries(newer.map(name => [name, 'newer'])))
  const second = install()
  assert.equal(second.status, 0, second.stderr)
  assert.match(second.stdout, /already installed/)
  assert.deepEqual(readdirSync(join(zip, '..')), [...newer, 'notes.zip'])
  const left = files()
  assert.equal(left['data/games.sqlite'], 'played since')
  assert.deepEqual(Object.keys(left).filter(file => file.includes('deploy-')), [])
})

test('the same command still finishes the cleanup if only its own script was in use', options, async t => {
  const { data, zip, files, install, hold } = setUp(t)
  const hash = createHash('sha256').update(readFileSync(zip)).digest('hex')
  const release = await hold(zip.replace(/zip$/, 'ps1'))
  const first = install(hash)
  process.kill(Number(readFileSync(join(data, 'drill.sqlite'), 'utf8')))
  assert.equal(first.status, 0, first.stderr)
  assert.match(first.stdout, /Afterthought-0123456789ab\.ps1/)
  await release()
  write(data, { 'games.sqlite': 'played since' })
  const second = install(hash)
  assert.equal(second.status, 0, second.stderr)
  assert.deepEqual(readdirSync(join(zip, '..')), ['notes.zip'])
  assert.equal(files()['data/games.sqlite'], 'played since')
  assert.deepEqual(Object.keys(files()).filter(file => file.includes('deploy-')), [])
})

const suites = (drill, review) => [
  { name: 'source', conclusion: 'success' }, { name: 'drill', conclusion: drill }, { name: 'review', conclusion: review }
]
const passed = { runs: [{ id: 7, conclusion: 'success', html_url: 'run 7' }], jobs: suites('success', 'success') }
const failed = { runs: [{ id: 7, conclusion: 'failure', html_url: 'run 7' }], jobs: suites('failure', 'success') }
const running = { runs: [{ id: 7, conclusion: null, html_url: 'run 7' }], jobs: suites('success', null) }

test('only a commit that passed the tests on GitHub can be built', async t => {
  let answer
  t.mock.method(globalThis, 'fetch', async address => {
    const { pathname, searchParams } = new URL(address)
    if (pathname.endsWith('/runs/7/jobs')) return Response.json({ jobs: answer.jobs })
    assert.deepEqual(Object.fromEntries(searchParams), { branch: 'main', event: 'push', head_sha: 'abc' })
    return answer.runs ? Response.json({ workflow_runs: answer.runs }) : new Response('', { status: 403 })
  })
  const refuses = async (next, ...lines) => {
    answer = next
    await assert.rejects(assertTested('abc'), { message: lines.join('\n') })
  }
  const reason = "GitHub's tests have not passed on abc, so nothing was built."
  await refuses(failed, reason, 'drill: failure', 'run 7')
  await refuses(running, reason, 'review: still running', 'run 7')
  await refuses({ runs: [] }, reason, 'They have not started.')
  await refuses({}, 'GitHub answered 403 when asked about its tests.')
  answer = passed
  await assertTested('abc')
})

test('the laptop sends only a tested build, and prints the install command even if it cannot delete its files yet', options, t => {
  const dir = makeTemp('deploy')
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 8 }))
  const checkout = join(dir, 'checkout')
  for (const name of ['clean.mjs', 'deploy.mjs', 'deploy.ps1', 'github.mjs', 'temp.mjs']) {
    write(checkout, { [`scripts/${name}`]: readFileSync(join('scripts', name)) })
  }
  // Made-up npm and Tailscale. Tailscale is Node, which runs the file its first argument names.
  write(dir, { 'npm.cjs': `
    const { mkdirSync, writeFileSync } = require('node:fs')
    if (process.argv[3] !== 'package') process.exit()
    mkdirSync('dist')
    writeFileSync('dist/Afterthought-win32-x64.zip', 'build')` })
  write(checkout, { 'ping.js': '', 'file.js': `
    const { spawn } = require('node:child_process')
    const { dirname } = require('node:path')
    const cwd = dirname(process.argv[3])
    const { pid } = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { cwd, detached: true, stdio: 'ignore' })
    require('node:fs').writeFileSync('../holder', String(pid))
    process.exit()` })
  copyFileSync(process.execPath, join(dir, 'tailscale.exe'))
  const git = (...args) => execFileSync('git', ['-c', 'user.name=player', '-c', 'user.email=player@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: checkout })
  git('init', '--quiet', '--initial-branch=main')
  git('add', '--all')
  git('commit', '--quiet', '--message=made-up')
  git('remote', 'add', 'origin', checkout)

  const github = join(dir, 'github.mjs')
  const answer = ({ runs, jobs }) => writeFileSync(github, `globalThis.fetch = async address =>
    Response.json(address.endsWith('/jobs') ? ${JSON.stringify({ jobs })} : ${JSON.stringify({ workflow_runs: runs })})`)
  // Windows may spell it Path or PATH, and only one of the two would count.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^path$/i.test(key)))
  Object.assign(env, { PATH: `${dir};${process.env.PATH}`, TEMP: dir, TMP: dir, npm_execpath: join(dir, 'npm.cjs'), NODE_OPTIONS: `--import=${pathToFileURL(github)}` })
  const deploy = () => spawnSync(process.execPath, ['scripts/deploy.mjs', 'other-pc'], { cwd: checkout, env, encoding: 'utf8' })

  for (const [result, reason] of [[failed, /drill: failure/], [running, /review: still running/]]) {
    answer(result)
    const { status, stdout, stderr } = deploy()
    assert.equal(status, 1)
    assert.match(stderr, reason)
    assert.doesNotMatch(stdout, /Building|WARNING/)
    assert.ok(!existsSync(join(dir, 'holder')))
  }

  answer(passed)
  const { status, stdout, stderr } = deploy()
  process.kill(Number(readFileSync(join(dir, 'holder'), 'utf8')))
  assert.equal(status, 0, stderr)
  assert.match(stderr, /Could not delete .*test-deploy yet/)
  assert.match(stdout, /WARNING: .* permanently deletes all games, results and settings .*\n.*\npowershell .*-Commit [0-9a-f]{40}\n$/)
})
