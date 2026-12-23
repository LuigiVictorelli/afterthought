import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { access, constants, copyFile, mkdtemp, rm, unlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, parse } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import electron from 'electron'
import { _electron } from 'playwright-core'

const packagedPath = process.env.AFTERTHOUGHT_EXE
const target = packagedPath ? 'packaged' : 'development'
const screenshot = process.env.AFTERTHOUGHT_SCREENSHOT
const title = 'Afterthought'

function measureExpectedLabelInk(label) {
  const range = document.createRange()
  range.selectNodeContents(label)
  const { x, y, width, height } = range.getBoundingClientRect()
  const { font, letterSpacing } = getComputedStyle(label)
  const pen = Object.assign(new OffscreenCanvas(1, 1).getContext('2d'), { font, letterSpacing })
  const ink = pen.measureText(label.innerText)
  const margin = 6
  return {
    area: {
      x: Math.floor(x) - margin, y: Math.floor(y) - margin,
      width: Math.ceil(width) + 2 * margin, height: Math.ceil(height) + 2 * margin
    },
    ink: [ink.actualBoundingBoxLeft + ink.actualBoundingBoxRight, ink.actualBoundingBoxAscent + ink.actualBoundingBoxDescent]
  }
}

async function capturePaintedLabelInk(window, areas) {
  const image = await window.webContents.capturePage()
  const painted = areas.map(area => {
    const crop = image.crop(area)
    const pixels = crop.toBitmap()
    const stride = crop.getSize().width
    const brightness = i => (pixels[i] + pixels[i + 1] + pixels[i + 2]) / 3
    let left = Infinity, top = Infinity, right = -1, bottom = -1
    for (let i = 0; i < pixels.length; i += 4) {
      if (Math.abs(brightness(i) - brightness(0)) < 64) continue
      const x = i / 4 % stride
      const y = Math.floor(i / 4 / stride)
      left = Math.min(left, x)
      right = Math.max(right, x)
      top = Math.min(top, y)
      bottom = Math.max(bottom, y)
    }
    return right < 0 ? [0, 0] : [right - left + 1, bottom - top + 1]
  })
  return {
    painted, png: image.toPNG().toString('base64'),
    native: {
      content: window.getContentSize(), captured: Object.values(image.getSize()),
      shown: window.isVisible(), minimized: window.isMinimized(), opacity: window.getOpacity()
    }
  }
}

async function launch(t, profile) {
  let child, exited
  t.after(async () => {
    // Playwright starts Electron through a shell, so a failed run must end the whole tree.
    if (child?.exitCode === null) spawnSync('taskkill', ['/pid', String(child.pid), '/t', '/f'])
    await exited
  })
  const app = await _electron.launch({
    executablePath: packagedPath ?? electron,
    // Other display scales round the native frame, so the content misses the requested size by a pixel or two.
    args: [`--user-data-dir=${profile}`, '--force-device-scale-factor=1', ...(packagedPath ? [] : ['.'])],
    cwd: packagedPath ? dirname(packagedPath) : process.cwd(),
    env: Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      !/^(ELECTRON_RUN_AS_NODE|NODE_OPTIONS|AFTERTHOUGHT_ENGINE|AFTERTHOUGHT_VERIFY_ENGINE)$/i.test(key))),
    chromiumSandbox: true
  })
  child = app.process()
  exited = once(child, 'close')
  const page = await app.firstWindow({ timeout: 10000 })
  await page.waitForURL('afterthought://app/', { waitUntil: 'load', timeout: 10000 })
  const nextFrame = () => page.evaluate(() =>
    new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  const window = await app.browserWindow(page)
  page.setDefaultTimeout(8000)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  async function close() {
    await page.close()
    assert.deepEqual(await exited, [0, null])
    assert.deepEqual(errors, [])
  }
  assert.equal(await app.evaluate(() => process.env.AFTERTHOUGHT_ENGINE), undefined)
  return { app, window, page, nextFrame, close, profile }
}

test('the offline window renders, stays isolated and quits on close', { timeout: 60000 }, async t => {
  const profile = await mkdtemp(join(tmpdir(), 'afterthought-'))
  const { app, window, page, nextFrame, close } = await launch(t, profile)
  t.after(() => rm(profile, { recursive: true, force: true, maxRetries: 8 }))
  assert.equal(await page.title(), title)
  const heading = page.getByRole('heading', { name: title, exact: true })
  assert.equal(await heading.evaluate(el => getComputedStyle(el).fontFamily.includes('Georgia')), true)
  // Antialiased side strokes can fall below the brightness cut. Heights follow the font closely.
  const slack = [3, 1]
  const labels = [heading, ...['Chess decision trainer', 'Offline'].map(text => page.getByText(text, { exact: true }))]

  const startup = await window.evaluate(window => window.getContentSize())
  for (const [name, size] of Object.entries({ startup, laptop: [1366, 768], desktop: [1920, 1080] })) {
    if (name === 'startup') await nextFrame()
    else await resize(window, page, size)
    const expected = []
    for (const label of labels) expected.push(await label.evaluate(measureExpectedLabelInk, null, { timeout: 5000 }))
    const { painted, png, native } = await window.evaluate(capturePaintedLabelInk, expected.map(({ area }) => area))
    if (screenshot) {
      const { dir, name: base } = parse(screenshot)
      await writeFile(join(dir, `${base}-${target}-${name}.png`), png, 'base64')
    }
    assert.deepEqual(native, { content: size, captured: size, shown: true, minimized: false, opacity: 1 })
    expected.forEach(({ ink }, i) => assert.ok(
      painted[i].every((length, axis) => length > 0 && Math.abs(length - ink[axis]) <= slack[axis]),
      `${labels[i]} paints ${painted[i].join(' x ')} px of readable ink on ${name}, expected about ${ink.map(Math.round).join(' x ')}`))
  }

  const contents = await window.evaluateHandle(window => window.webContents)
  assert.deepEqual(await app.evaluate(({ app }, contents) => {
    const { sandboxed, integrityLevel } = app.getAppMetrics().find(({ pid }) => pid === contents.getOSProcessId())
    const { contextIsolation, nodeIntegration } = contents.getLastWebPreferences()
    return { sandboxed, integrityLevel, contextIsolation, nodeIntegration }
  }, contents), { sandboxed: true, integrityLevel: 'untrusted', contextIsolation: true, nodeIntegration: false })
  assert.deepEqual(await page.evaluate(() => [typeof require, typeof process, typeof Buffer]),
    ['undefined', 'undefined', 'undefined'])
  assert.equal(await page.evaluate(() => window.open('about:blank') === null), true)
  await page.evaluate(() => { location.href = 'afterthought://app/other' })
  await nextFrame()
  assert.equal(page.url(), 'afterthought://app/')
  assert.equal(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length), 1)
  const violations = await page.evaluate(async () => {
    const blocked = new Promise(resolve => {
      document.addEventListener('securitypolicyviolation', event => resolve(event.effectiveDirective), { once: true })
      setTimeout(() => resolve('no CSP event'), 2000)
    })
    const failed = await fetch('afterthought://app/style.css').then(() => false, () => true)
    return [failed, await blocked]
  })
  assert.deepEqual(violations, [true, 'connect-src'])
  await close()
})

async function resize(window, page, size) {
  await window.evaluate((window, size) => window.setContentSize(...size), size)
  await page.waitForFunction(([width, height]) => innerWidth === width && innerHeight === height, size)
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
}

async function shot(page, name) {
  if (!screenshot) return
  const { dir, name: base } = parse(screenshot)
  await page.screenshot({ path: join(dir, `${base}-${target}-${name}.png`), animations: 'disabled' })
}

function squarePoint(board, square) {
  return [
    board.x + board.width / 8 * ('hgfedcba'.indexOf(square[0]) + 0.5),
    board.y + board.height / 8 * (Number(square[1]) - 0.5)
  ]
}

for (const input of ['click', 'drag']) {
  test(`accepted timed ${input} holds the capture before a clean reset`, async t => {
    const profile = await mkdtemp(join(tmpdir(), 'afterthought-landing-'))
    const { window, page, close } = await launch(t, profile)
    t.after(() => rm(profile, { recursive: true, force: true, maxRetries: 8 }))
    await resize(window, page, [1366, 768])
    await page.locator('#start').click()
    await page.locator('#ring').waitFor()
    const surface = page.locator('#surface')
    const board = await surface.boundingBox()
    const point = square => squarePoint(board, square)
    const position = () => page.locator('.pieces [data-square]').evaluateAll(pieces =>
      pieces.map(p => p.dataset.square + p.dataset.piece).sort())
    const root = await position()
    await shot(page, input + '-before')
    const knight = page.locator('.pieces [data-piece="bn"][data-square="e4"]')
    const visibility = await page.evaluateHandle(() => {
      const result = { blank: false }
      function checkFrame() {
        const piece = document.querySelector('.pieces [data-square="e4"]')
        if (!piece?.getBoundingClientRect().width) result.blank = true
        if (document.getElementById('calculate').hidden) requestAnimationFrame(checkFrame)
      }
      checkFrame()
      return result
    })
    if (input === 'click') {
      await page.mouse.click(...point('f6'))
      await page.mouse.click(...point('e4'))
    } else {
      await page.mouse.move(...point('f6'))
      await page.mouse.down()
      await page.mouse.move(...point('e4'), { steps: 5 })
      await page.mouse.up()
    }
    const calculate = page.locator('#calculate')
    await knight.or(calculate).first().waitFor()
    assert.ok(await knight.isVisible(), 'The black knight must land on e4 before Calculate')
    await knight.evaluate(el => Promise.all(el.getAnimations().map(a => a.finished)))
    const landed = await page.evaluate(() => performance.now())
    const clock = () => page.locator('#remaining').evaluate(el => getComputedStyle(el).strokeDashoffset)
    const stopped = await clock()
    assert.deepEqual(await position(), root.filter(p => p !== 'f6bn' && p !== 'e4wp').concat('e4bn').sort())
    assert.equal(await page.locator('.held').count(), 0)
    assert.deepEqual(await surface.boundingBox(), board)
    await page.mouse.click(...point('c5'))
    assert.equal(await page.locator('.mark.focus').count(), 0)
    await page.mouse.click(...point('c4'))
    await shot(page, input + '-landed')
    await page.waitForFunction(start => performance.now() - start >= 375, landed)
    assert.ok(await knight.isVisible())
    assert.ok(await calculate.isHidden())
    assert.equal(await clock(), stopped)
    assert.deepEqual(await surface.boundingBox(), board)
    await calculate.waitFor()
    assert.equal((await visibility.jsonValue()).blank, false, 'The pieces must stay visible through the reset')
    assert.deepEqual(await position(), root)
    assert.deepEqual(await surface.boundingBox(), board)
    assert.equal(await page.locator('.mark, .held').count(), 0)
    assert.ok(await page.locator('#choice').isHidden())
    assert.equal(await page.locator('#pieces').evaluate(el => el.getAnimations({ subtree: true }).length), 0)
    await close()
  })
}

async function play({ window, page, profile }, timeout) {
  const screen = timeout ? 'desktop' : 'laptop'
  await resize(window, page, timeout ? [1920, 1080] : [1366, 768])
  const surface = page.locator('#surface')
  const box = () => surface.boundingBox()
  const before = await box()
  assert.equal(before.width, 576)
  if (timeout) {
    const grip = page.locator('#grip')
    await grip.press('ArrowRight')
    assert.ok((await box()).width > before.width)
    const handle = await grip.boundingBox()
    await page.mouse.move(handle.x + 8, handle.y + 10)
    await page.mouse.down()
    await page.mouse.move(handle.x + 52, handle.y + 54, { steps: 5 })
    await page.mouse.up()
    assert.ok((await box()).width > before.width + 20)
  }
  const board = await box()
  const point = square => squarePoint(board, square)
  const click = square => page.mouse.click(...point(square))
  const checkBoard = async () => assert.deepEqual(await box(), board)
  const load = () => page.evaluate(() => window.drill.send({ kind: 'load' }))
  assert.deepEqual(await load(), { kind: 'ready' })
  if (timeout) await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.locator('#times button').nth(timeout ? 0 : 2).click()
  await page.locator('#start').click()
  await page.locator('#ring').waitFor()
  await page.locator('.pieces [data-square="f6"]').waitFor()
  await checkBoard()
  const timed = await load()
  assert.equal(timed.kind, 'timed')
  assert.ok(!('game' in timed || 'best' in timed))
  await shot(page, screen + '-timed')
  await click('f6')
  await click('f4')
  assert.equal((await load()).kind, 'timed')
  await page.mouse.move(...point('f6'))
  await page.mouse.down()
  assert.equal(await page.locator('.mark.capture').count(), 1)
  assert.equal(await page.locator('.mark.dot').count(), 5)
  await shot(page, screen + '-press')
  await page.mouse.move(...point('e4'), { steps: 5 })
  await shot(page, screen + '-drag')
  if (timeout) await page.locator('#calculate').waitFor({ timeout: 8000 })
  await page.mouse.up()
  await page.locator('#calculate').waitFor()
  await page.locator('#compare').waitFor()
  await checkBoard()
  await page.locator('.pieces [data-square="f6"]').waitFor()
  assert.equal(await page.locator('.pieces .held').count(), 0)
  const state = await load()
  assert.deepEqual(state, { kind: 'calculate', root: timed.root, moves: timed.moves, timedOut: timeout })
  assert.equal(await page.locator('.mark').count(), 0)
  assert.doesNotMatch(await page.locator('body').innerText(), /Nxe4|cxd4|\bBest\b|\bGame\b/)
  await shot(page, screen + '-calculate')
  await click('c5')
  await click('c4')
  await page.locator('#choice').waitFor()
  assert.ok(await page.locator('#compare').isDisabled())
  await page.locator('#scale button').last().click()
  await page.locator('#change').click()
  assert.ok(await page.locator('#compare').isDisabled())
  assert.equal(await page.locator('#scale [aria-pressed=true]').count(), 0)
  await click('c5')
  await click('c4')
  await page.locator('#scale button').first().click()
  await page.locator('#thoughts summary').click()
  await page.locator('#reason').fill('Synthetic <b>line</b>')
  assert.ok(await page.locator('#compare').isEnabled())
  await shot(page, screen + '-confidence')
  if (!timeout) {
    const db = new DatabaseSync(join(profile, 'drill.sqlite'))
    try {
      db.exec('BEGIN IMMEDIATE')
      await page.locator('#compare').click()
      await page.locator('#writeError').waitFor()
      assert.equal(await page.locator('#chosen').innerText(), 'c4')
      assert.equal(await page.locator('#percent').innerText(), '0%')
      assert.equal(await page.locator('#reason').inputValue(), 'Synthetic <b>line</b>')
      assert.ok(await page.locator('#compare').isEnabled())
      await shot(page, 'storage-retry')
    } finally {
      db.close()
    }
  }
  await page.locator('#compare').click()
  await page.locator('#rows button').first().waitFor({ timeout: 40000 })
  await checkBoard()
  const result = await load()
  assert.equal(result.first?.san ?? null, timeout ? null : 'Nxe4')
  assert.equal(result.second.san, 'c4')
  assert.equal(result.confidence, 0)
  assert.equal(result.note, 'Synthetic <b>line</b>')
  assert.equal(result.game.san, 'cxd4')
  assert.equal(await page.locator('#note b').count(), 0)
  assert.equal(await page.locator('#rows button').first().isDisabled(), timeout)
  await shot(page, screen + '-' + result.kind)
  if (result.kind === 'review') {
    assert.ok(result.best.line.startsWith(result.best.san))
    assert.ok(await page.locator('#explain').isHidden())
    for (const [i, move] of [result.first, result.second, result.game, result.best].entries()) {
      if (!move) continue
      await page.locator('#rows button').nth(i).click()
      const dest = move.uci.slice(2)
      await page.waitForFunction(([from, dest]) =>
        !document.querySelector(`.pieces [data-square="${from}"]`) && document.querySelector(`.pieces [data-square="${dest}"]`),
        [move.uci.slice(0, 2), dest])
      await checkBoard()
    }
    await page.locator('#explain').waitFor()
    await shot(page, screen + '-best')
    assert.equal(await page.locator('#line').innerText(), result.best.line)
    await page.locator('#reset').click()
    assert.ok(await page.locator('#explain').isHidden())
    await page.locator('.pieces [data-square="f6"]').waitFor()
  } else await page.locator('#analyze').waitFor()
  return result
}

const external = process.env.AFTERTHOUGHT_VERIFY_ENGINE
const neighbor = join(dirname(packagedPath ?? electron), 'stockfish-windows-x86-64-universal.exe')
const mode = external ? 'live Stockfish beside executable' : 'no engine, recovery prompt only'

test(`play, restore and expire a held move (${mode})`, { timeout: 150000 }, async t => {
  const profile = await mkdtemp(join(tmpdir(), 'afterthought-play-'))
  try {
    const original = await withEngine(async () => {
      const laptop = await launch(t, profile)
      const result = await play(laptop, false)
      assert.equal(result.kind, external ? 'review' : 'failed')
      await laptop.close()
      return result
    })
    await exerciseTimeout(t, profile, original)
  } finally {
    t.after(() => rm(profile, { recursive: true, force: true, maxRetries: 8 }))
  }
})

async function withEngine(run) {
  if (!external) return run()
  await copyFile(external, neighbor, constants.COPYFILE_EXCL)
  try {
    return await run()
  } finally {
    await unlink(neighbor)
  }
}

async function exerciseTimeout(t, profile, original) {
  const desktop = await launch(t, profile)
  await desktop.page.locator('#retry').waitFor()
  assert.deepEqual(await desktop.page.evaluate(() => window.drill.send({ kind: 'load' })), original)
  await shot(desktop.page, 'restored')
  await desktop.page.locator('#retry').click()
  const expired = await play(desktop, true)
  assert.equal(expired.kind, 'failed')
  const preferred = await desktop.page.locator('#surface').boundingBox()
  await desktop.close()
  await withEngine(() => recover(t, profile, preferred, expired))
}

async function recover(t, profile, preferred, expired) {
  const recovery = await launch(t, profile)
  const { page } = recovery
  await page.locator('#analyze').waitFor()
  await resize(recovery.window, page, [1920, 1080])
  assert.deepEqual(await page.locator('#surface').boundingBox(), preferred)
  assert.deepEqual(await page.evaluate(() => window.drill.send({ kind: 'load' })), expired)
  if (external) {
    const db = new DatabaseSync(join(profile, 'drill.sqlite'))
    try {
      db.exec('BEGIN IMMEDIATE')
      await page.locator('#analyze').click()
      await page.locator('#saveError').waitFor({ timeout: 40000 })
      assert.ok(await page.locator('#engineError').isHidden())
      await shot(page, 'analysis-storage-error')
    } finally {
      db.close()
    }
    await page.locator('#analyze').click()
    await page.getByRole('button', { name: /Best/ }).waitFor({ timeout: 40000 })
    const result = await page.evaluate(() => window.drill.send({ kind: 'load' }))
    assert.equal(result.kind, 'review')
    assert.equal(result.first, null)
    assert.equal(result.second.san, expired.second.san)
    assert.equal(result.note, expired.note)
    await shot(page, 'recovered')
  } else {
    assert.ok(await page.locator('#engineError').isVisible())
  }
  await recovery.close()
}

const syntheticGame = (white, tags = '', movetext = '1. f3 e5 2. g4 Qh4# 0-1') =>
  `[Event "Synthetic"]\n[White "${white}"]\n[Black "Bo"]\n[Date "2020.01.01"]\n[Result "0-1"]\n${tags}\n${movetext}\n\n`

async function restrictWorkerToLoopback(app, port) {
  await app.evaluate((_electron, port) => {
    const threads = process.getBuiltinModule('node:worker_threads')
    const { Worker } = threads
    threads.Worker = class extends Worker {
      static routed = false
      constructor(file, options) {
        super(`require('node:tls').connect = () => { throw Error('Live traffic blocked') }
          const send = globalThis.fetch
          globalThis.fetch = (url, init) => {
            const { host, pathname, search } = new URL(url)
            return send('http://127.0.0.1:${port}/' + host + pathname + search, init)
          }
          require(${JSON.stringify(file)})`, { ...options, eval: true })
        threads.Worker.routed = true
      }
    }
  }, port)
}
async function confirmRouting(app) {
  assert.equal(await app.evaluate(() => process.getBuiltinModule('node:worker_threads').Worker.routed), true)
}
const pickFiles = (app, filePaths) => app.evaluate(({ dialog }, filePaths) => {
  dialog.showOpenDialog = async () => ({ canceled: !filePaths.length, filePaths })
}, filePaths)

async function listRows(page, id) {
  return Object.fromEntries(await page.locator(`#${id} > div`).evaluateAll(rows =>
    rows.map(({ children: [term, detail] }) => [term.textContent, detail.textContent])))
}
const totals = page => Promise.all(['found', 'added', 'skipped', 'libraryCount'].map(id => page.locator('#' + id).innerText()))

test('imports on request, keeps the drill playable and resumes only on retry', { timeout: 120000 }, async t => {
  const profile = await mkdtemp(join(tmpdir(), 'afterthought-games-'))
  const requests = []
  let held = true
  const server = createServer(({ url }, response) => {
    requests.push(url)
    if (!url.startsWith('/lichess.org/')) return response.writeHead(404, { 'Content-Type': 'application/json' }).end('{}')
    response.writeHead(200, { 'Content-Type': 'application/x-ndjson' })
    const line = (id, white) => JSON.stringify({
      id, variant: 'standard', status: 'mate', winner: 'black', pgn: syntheticGame(white, `[Site "https://lichess.org/${id}"]\n`)
    }) + '\n'
    response.write(line('aaaaaaaa', 'Ada') + line('bbbbbbbb', 'Streamed'))
    if (!held) response.end(line('cccccccc', 'Last'))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const first = await launch(t, profile)
    await importFiles(first, profile, server.address().port, requests)
    await importWhilePlaying(first, requests)
    await first.close()
    held = false
    await reopenAndRetry(t, profile, server.address().port, requests)
  } finally {
    server.closeAllConnections()
    server.close()
    t.after(() => rm(profile, { recursive: true, force: true, maxRetries: 8 }))
  }
})

async function importFiles({ app, window, page }, profile, port, requests) {
  await restrictWorkerToLoopback(app, port)
  await resize(window, page, [1366, 768])
  const header = page.getByRole('button', { name: 'Import Games', exact: true })
  await page.getByRole('button', { name: 'Start', exact: true }).waitFor()
  await assert.rejects(access(join(profile, 'games.sqlite')), 'Nothing is created before the player asks')
  await header.click()
  await page.getByRole('heading', { name: 'Import Games', exact: true }).waitFor()
  await page.getByText('0 games', { exact: true }).waitFor()
  await confirmRouting(app)
  assert.ok(await page.getByText('not affiliated with or endorsed by Chess.com').isVisible())
  assert.ok(await page.locator('main').isHidden())
  await shot(page, 'import-empty')

  await page.getByRole('radio', { name: 'Chess.com' }).focus()
  await page.getByRole('textbox', { name: 'Chess.com username' }).fill('no/such player')
  await page.keyboard.press('Enter')
  assert.equal(await page.locator('#username:invalid').count(), 1)
  await page.getByRole('textbox', { name: 'Chess.com username' }).fill('nobody')
  await page.keyboard.press('Enter')
  await page.getByText('Chess.com has no player named nobody. Check the spelling.').waitFor()
  assert.deepEqual(requests, ['/api.chess.com/pub/player/nobody/games/archives'])
  await shot(page, 'import-missing-player')

  await page.getByRole('radio', { name: 'Chess.com' }).focus()
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('ArrowRight')
  assert.ok(await page.getByRole('radio', { name: 'PGN files' }).isChecked())
  assert.ok(await page.locator('#username').isHidden())
  const choose = page.getByRole('button', { name: 'Choose PGN files…' })
  await pickFiles(app, [])
  await choose.click()
  await page.locator('#startImport:enabled').waitFor()
  assert.equal(await page.locator('#latestTitle').innerText(), 'Import incomplete')

  const files = [join(profile, 'club.pgn'), join(profile, 'more.pgn')]
  await writeFile(files[0], Array.from({ length: 1500 }, (_, i) => syntheticGame('Player ' + i)).join('')
    + syntheticGame('Fischer', '[Variant "Chess960"]\n') + syntheticGame('Odds', '[SetUp "1"]\n[FEN "4k3/8/8/8/8/8/8/4K2R w K - 0 1"]\n')
    + syntheticGame('Wrong', '', '1. e4 e5 2. Ke3 0-1') + syntheticGame('Clash', '', '1. e4 e5 1-0'))
  await writeFile(files[1], syntheticGame('Ada', '[Link "https://www.chess.com/game/live/1"]\n') + syntheticGame('Player 7') + syntheticGame('Cut', '', '1. e4 e5'))
  await pickFiles(app, files)
  await choose.click()
  await page.getByRole('heading', { name: 'Import incomplete' }).waitFor({ timeout: 30000 })
  await page.locator('#startImport:enabled').waitFor()
  assert.deepEqual(await totals(page), ['1,507', '1,501', '6', '1,501 games'])
  assert.deepEqual(await listRows(page, 'reasons'), {
    'Already in your library': '1', 'Conflicting results': '1', 'Chess variants': '1',
    'Custom starting positions': '1', 'Moves end without a result': '1', 'Illegal moves': '1'
  })
  assert.deepEqual(await listRows(page, 'problems'), { 'Ended mid-game': 'more.pgn' })
  assert.ok(!(await page.evaluate(() => window.imports.send({ kind: 'status' }).then(JSON.stringify))).includes('afterthought-games-'))
  await shot(page, 'import-partial')

  await writeFile(files[1], syntheticGame('Ada') + syntheticGame('Cut'))
  await page.getByRole('button', { name: 'Retry import' }).click()
  await page.getByRole('heading', { name: 'Import complete' }).waitFor({ timeout: 30000 })
  assert.deepEqual(await totals(page), ['1,506', '1', '1,505', '1,502 games'])
  await shot(page, 'import-complete')
  assert.equal(requests.length, 1)
}

async function importWhilePlaying({ window, page }, requests) {
  await page.getByRole('radio', { name: 'Lichess' }).check()
  await page.getByRole('textbox', { name: 'Lichess username' }).fill(' ada ')
  await page.getByRole('button', { name: 'Start import' }).click()
  await page.getByRole('heading', { name: 'Importing…' }).waitFor()
  await page.getByText('1,504 games', { exact: true }).waitFor()
  assert.equal(requests.at(-1), '/lichess.org/api/games/user/ada?pgnInJson=true&ongoing=false&finished=true')
  await shot(page, 'import-running')
  await resize(window, page, [940, 560])
  await shot(page, 'import-small')
  await page.getByRole('button', { name: 'Back to drill' }).click()
  assert.ok(await page.getByRole('button', { name: 'Import Games', exact: true }).evaluate(el => el === document.activeElement))
  await resize(window, page, [1366, 768])
  assert.equal((await page.locator('#surface').boundingBox()).width, 576)
  assert.ok(await page.getByText('Importing', { exact: true }).isVisible())

  await page.getByRole('button', { name: 'Start', exact: true }).click()
  await page.locator('.pieces [data-square="f6"]').waitFor()
  assert.ok(await page.locator('#openImports').isHidden())
  const board = await page.locator('#surface').boundingBox()
  const click = (x, y) => page.mouse.click(board.x + board.width * (x + .5) / 8, board.y + board.height * (y + .5) / 8)
  await click(2, 5)
  await click(3, 3)
  await page.locator('#calculate').waitFor()
  assert.equal((await page.evaluate(() => window.drill.send({ kind: 'load' }))).timedOut, false)
  await page.getByRole('button', { name: 'Import Games', exact: true }).click()
  await page.getByRole('heading', { name: 'Importing…' }).waitFor()
  await page.getByRole('button', { name: 'Back to drill' }).click()
  await page.getByText('What would you play?').waitFor()
  await shot(page, 'import-background')
}

async function reopenAndRetry(t, profile, port, requests) {
  const second = await launch(t, profile)
  const { app, page } = second
  const before = requests.length
  await restrictWorkerToLoopback(app, port)
  await page.getByText('Offline', { exact: true }).waitFor()
  await page.getByRole('button', { name: 'Import Games', exact: true }).click()
  await page.getByRole('heading', { name: 'Import stopped' }).waitFor()
  await confirmRouting(app)
  assert.deepEqual(await totals(page), ['2', '2', '0', '1,504 games'])
  assert.deepEqual(await listRows(page, 'problems'), { 'Not finished': 'Game export' })
  assert.equal(await page.getByRole('textbox', { name: 'Lichess username' }).inputValue(), 'ada')
  await shot(page, 'import-interrupted')
  assert.equal(requests.length, before)
  await page.getByRole('button', { name: 'Retry import' }).click()
  await page.getByRole('heading', { name: 'Import complete' }).waitFor()
  assert.deepEqual(await totals(page), ['3', '1', '2', '1,505 games'])
  assert.equal(requests.length, before + 1)

  const db = new DatabaseSync(join(profile, 'games.sqlite'))
  try {
    assert.deepEqual({ ...db.prepare("SELECT source, provider_id, moves FROM game WHERE white = 'Last'").get() },
      { source: 'lichess', provider_id: 'lichess:cccccccc', moves: 'f3 e5 g4 Qh4' })
    db.exec('BEGIN IMMEDIATE')
    await page.getByRole('button', { name: 'Start import' }).click()
    await page.getByRole('alert').filter({ hasText: 'Could not open your game library.' }).waitFor()
    await shot(page, 'import-storage-error')
  } finally {
    db.close()
  }
  await page.getByRole('button', { name: 'Start import' }).click()
  await page.getByText('There was nothing new to add.').waitFor()
  assert.ok(await page.locator('#importError').isHidden())
  await page.getByRole('button', { name: 'Back to drill' }).click()
  await page.getByRole('button', { name: 'Start', exact: true }).waitFor()
  await second.close()
}
