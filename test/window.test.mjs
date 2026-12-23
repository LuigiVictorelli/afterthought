import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { constants, copyFile, mkdtemp, rm, unlink, writeFile } from 'node:fs/promises'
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
  const point = square => [
    board.x + board.width / 8 * ('hgfedcba'.indexOf(square[0]) + 0.5),
    board.y + board.height / 8 * (Number(square[1]) - 0.5)
  ]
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
