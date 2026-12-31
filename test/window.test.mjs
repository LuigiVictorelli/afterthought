import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, readFileSync } from 'node:fs'
import { access, constants, copyFile, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { dirname, join, parse } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test, { after } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { Chess } from 'chess.js'
import electron from 'electron'
import { _electron } from 'playwright-core'
import { openLibrary } from '../build/library.js'
import { readGame } from '../build/pgn.js'
import { openStore } from '../build/storage.js'
import { replay } from '../build/position.js'
import { makeTemp } from '../scripts/temp.mjs'
import { killTree } from '../scripts/test.mjs'

const packagedPath = process.env.AFTERTHOUGHT_EXE
const target = packagedPath ? 'packaged' : 'development'
const screenshot = process.env.AFTERTHOUGHT_SCREENSHOT
const title = 'Afterthought'
const plyTime = 1500
const profiles = makeTemp('window')
after(() => rm(profiles, { recursive: true, force: true, maxRetries: 8 }))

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

const launched = []

async function launch(t, profile, workerSetup, scale = 1) {
  let child, exited
  const library = join(profile, 'games.sqlite')
  const deferWorker = workerSetup && existsSync(library)
  if (deferWorker) await rename(library, library + '.held')
  async function end() {
    // Playwright starts Electron through a shell, so a failed run must end the whole tree.
    if (child?.exitCode === null && child.signalCode === null) {
      if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/t', '/f'])
      else killTree(child.pid)
    }
    await exited
  }
  launched.push(end)
  t.after(end)
  const app = await _electron.launch({
    executablePath: packagedPath ?? electron,
    // Other display scales round the native frame, so the content misses the requested size by a pixel or two.
    // A fake output runs the audio clock without a sound card, and nothing is ever audible.
    args: [`--user-data-dir=${profile}`, `--force-device-scale-factor=${scale}`, '--mute-audio', '--disable-audio-output', ...(packagedPath ? [] : ['.'])],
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
  if (workerSetup) {
    await page.getByRole('heading', { name: 'No games yet' }).waitFor()
    await wrapWorker(app, workerSetup)
    if (deferWorker) await rename(library + '.held', library)
  }
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  async function close() {
    await page.close()
    assert.deepEqual(await exited, [0, null])
    assert.deepEqual(errors, [])
  }
  return { app, window, page, nextFrame, close, profile }
}

const suite = packagedPath && process.env.AFTERTHOUGHT_ZIP_SUITE
// Keep these ZIP suites in sync with the Windows matrix in foundation.yml.
const suites = ['drill', 'imports', 'practice', 'review']
if (suite) assert.ok(suites.includes(suite), `Unknown ZIP suite: ${suite}`)

function windowTest(group, ...args) {
  assert.ok(suites.includes(group))
  if (!suite || suite === group) test(...args)
}

windowTest('drill', 'the offline window renders, stays isolated and quits on close', { timeout: 60000 }, async t => {
  const profile = await mkdtemp(join(profiles, 'afterthought-'))
  const { app, window, page, nextFrame, close } = await launch(t, profile)
  assert.equal(await page.title(), title)
  const heading = page.getByRole('heading', { name: title, exact: true })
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
  // Electron reports integrityLevel only on Windows.
  const integrityLevel = process.platform === 'win32' ? 'untrusted' : undefined
  assert.deepEqual(await app.evaluate(({ app }, contents) => {
    const { sandboxed, integrityLevel } = app.getAppMetrics().find(({ pid }) => pid === contents.getOSProcessId())
    const { contextIsolation, nodeIntegration } = contents.getLastWebPreferences()
    return { sandboxed, integrityLevel, contextIsolation, nodeIntegration }
  }, contents), { sandboxed: true, integrityLevel, contextIsolation: true, nodeIntegration: false })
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

// What a window this wide shows wrongly: text that leaves its box or the window, and a second line in a one-line row.
function findSqueezed() {
  const found = new Set()
  const rows = new Map()
  const shown = new Set()
  const words = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
  while (words.nextNode()) {
    const text = words.currentNode
    const parent = text.parentElement
    if (!text.data.trim() || !parent.checkVisibility({ visibilityProperty: true }) || parent.closest('.unseen, [inert]')) continue
    const range = document.createRange()
    range.selectNodeContents(text)
    let lines = [...range.getClientRects()].filter(({ width }) => width > 1)
    const spills = []
    let [left, right] = [0, 0]
    for (let el = parent; el; el = el.parentElement) {
      const { display, position, overflowX, textOverflow, marginLeft, marginRight } = getComputedStyle(el)
      if (display === 'inline') continue
      const box = el.getBoundingClientRect()
      // A row can push its last items onto a line that it hides whole.
      if (overflowX === 'hidden') lines = lines.filter(({ top, bottom }) => bottom > box.top + 1 && top < box.bottom - 1)
      if (textOverflow === 'ellipsis') break
      spills.push([el, box.left - left - 1, box.right + right + 1])
      // A negative margin is room taken on purpose.
      left = Math.max(0, left - parseFloat(marginLeft))
      right = Math.max(0, right - parseFloat(marginRight))
      if (position === 'absolute') break
    }
    const name = JSON.stringify(text.data.trim().slice(0, 40))
    for (const line of lines) {
      const spill = spills.find(([, left, right]) => line.left < left || line.right > right)
      if (spill) found.add(`${name} leaves ${spill[0].id || spill[0].className || spill[0].localName}`)
      if (line.left < 0 || line.right > innerWidth) found.add(`${name} leaves the window`)
    }
    if (lines.length) shown.add(parent)
    // Beside a clock the hint has two short lines on purpose.
    const row = parent.closest('.brand, .step, header > :not(.lead), .title, #offline, #completed, figcaption, #drawingHelp:not(:has(~ #yourClock:not([hidden])))')
    if (row) rows.set(row, [...rows.get(row) ?? [], ...lines])
  }
  for (const [row, lines] of rows) {
    const second = lines.some(a => lines.some(b => a.top >= b.bottom - 1))
    if (second) found.add(`${JSON.stringify(row.textContent.trim().slice(0, 40))} takes two lines`)
    if (lines.some(({ bottom }) => bottom > innerHeight)) found.add(`${JSON.stringify(row.textContent.trim().slice(0, 40))} is cut off below`)
  }
  // The header gives up its least useful part first.
  const parts = ['.tagline', '#completed', 'h1']
  for (const [i, kept] of parts.entries()) {
    const other = parts.slice(0, i).find(part => shown.has(document.querySelector(part)))
    if (other && !shown.has(document.querySelector(kept))) found.add(`${kept} is hidden while ${other} shows`)
  }
  // Room that shows nothing is missing elsewhere in the row.
  for (const el of document.querySelectorAll('#offline, #completed')) {
    const [box, row] = [el, el.parentElement].map(el => el.getBoundingClientRect())
    if (box.width && box.top < row.bottom && !shown.has(el)) found.add(`#${el.id} is hidden but keeps its room`)
  }
  return [...found]
}

// Every size in the stylesheet grows with the window, so a layout is tightest where its range of widths begins.
async function checkFits({ window, page }, screen) {
  // "Asking Claude" is the longest status, and no answer has to be awaited for it here.
  const statuses = { Offline: '', 'Asking Claude': 'busy' }
  await window.evaluate(window => window.setMinimumSize(300, 300))
  const starts = await page.evaluate(() => {
    const conditions = rules => [...rules].flatMap(rule => rule.media ? [rule.media.mediaText, ...conditions(rule.cssRules)] : [])
    return [...document.styleSheets].flatMap(sheet => conditions(sheet.cssRules))
      .flatMap(text => [...text.matchAll(/max-width: (\d+)px/g)]).map(([, width]) => Number(width) + 1)
  })
  assert.ok(starts.includes(871), 'the stylesheet’s breakpoints were read')
  // A 1280-pixel screen at 200% scaling is the narrowest one worth supporting.
  const narrowest = 640
  const widths = [...new Set([narrowest, ...starts.filter(width => width > narrowest)])].sort((a, b) => a - b)
  const squeezed = {}
  for (const width of widths) {
    // Windows allows a content height of 521, which leaves the smallest board at any width.
    await resize(window, page, [width, 521])
    for (const [status, state] of Object.entries(statuses)) {
      await page.locator('#offline').evaluate((el, [status, state]) => {
        el.textContent = status
        el.className = state
      }, [status, state])
      const found = await page.evaluate(findSqueezed)
      if (found.length) squeezed[`${screen} at ${width}, ${status}`] = found
    }
  }
  return squeezed
}

async function shot(page, name) {
  if (!screenshot) return
  const { dir, name: base } = parse(screenshot)
  await page.screenshot({ path: join(dir, `${base}-${target}-${name}.png`), animations: 'disabled' })
}

async function checkWaiting(page, rootPiece) {
  await page.locator('#instruction', { hasText: 'Select a line to play it.' }).waitFor()
  assert.ok(await page.locator('#playback').isHidden())
  assert.equal(await page.locator('#line button').count(), 0)
  assert.equal(await page.locator('#rows [aria-pressed=true]').count(), 0)
  assert.equal(await page.locator('#tempo').textContent(), 'Starting position')
  await page.locator(`.pieces [data-square="${rootPiece}"]`).waitFor()
}

function squarePoint(board, square, side = 'b') {
  const flip = index => side === 'w' ? index : 7 - index
  return [
    board.x + board.width / 8 * (flip('abcdefgh'.indexOf(square[0])) + 0.5),
    board.y + board.height / 8 * (flip(8 - square[1]) + 0.5)
  ]
}

// Names each sound the page plays by comparing its samples with the files, and taps the final output.
async function listen(page) {
  await page.evaluate(files => {
    const { connect } = AudioNode.prototype
    const { start } = AudioBufferSourceNode.prototype
    window.heard = []
    AudioNode.prototype.connect = function (target, ...rest) {
      if (target instanceof AudioDestinationNode) {
        if (!window.tap) {
          window.tap = new AnalyserNode(this.context, { fftSize: 32768 })
          // An analyser with a silent input stops updating and would keep showing the last sound.
          const hum = new ConstantSourceNode(this.context, { offset: 1e-5 })
          connect.call(hum, window.tap)
          hum.start()
        }
        connect.call(this, window.tap)
      }
      return connect.call(this, target, ...rest)
    }
    AudioBufferSourceNode.prototype.start = function (...args) {
      const samples = this.buffer.getChannelData(0)
      const [name] = files.find(([, file]) => file.length === samples.length
        && file.every((value, i) => Math.abs(value - samples[i]) < 1e-3)) ?? ['unknown']
      window.heard.push(name)
      return start.apply(this, args)
    }
    window.loudest = ms => {
      const samples = new Float32Array(window.tap.fftSize)
      window.tap.getFloatTimeDomainData(samples)
      return Math.max(...samples.slice(-window.tap.context.sampleRate * ms / 1000).map(Math.abs))
    }
  }, ['move', 'capture', 'castle', 'check'].map(name => {
    const { buffer } = new Uint8Array(readFileSync(new URL(`../src/sounds/${name}.wav`, import.meta.url)))
    return [name, Array.from(new Int16Array(buffer, 44), sample => sample / 32768)]
  }))
  let checked = 0
  return {
    // Waits out the spacing between sounds, so a late or second sound shows up too.
    async expect(sounds, message) {
      await sleep(90)
      const heard = await page.evaluate(() => window.heard)
      assert.deepEqual(heard.slice(checked), sounds, message)
      checked = heard.length
    }
  }
}

function playthrough(group, ...args) {
  if (process.env.AFTERTHOUGHT_WINDOW_TESTS === 'startup') void test.skip(...args)
  else windowTest(group, ...args)
}

for (const input of ['click', 'drag']) {
  playthrough('drill', `accepted timed ${input} holds the capture before a clean reset`, async t => {
    const profile = await mkdtemp(join(profiles, 'afterthought-landing-'))
    const { window, page, close } = await launch(t, profile)
    await resize(window, page, [1366, 768])
    await page.locator('#sample').click()
    await page.locator('#start').click()
    await page.locator('#ring').waitFor()
    const surface = page.locator('#surface')
    const box = await surface.boundingBox()
    const point = square => squarePoint(box, square)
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
    await board({ page }, 'b')[input === 'click' ? 'tap' : 'drag']('f6', 'e4')
    const calculate = page.locator('#calculate')
    await knight.or(calculate).first().waitFor()
    assert.ok(await knight.isVisible(), 'The black knight must land on e4 before Calculate')
    await knight.evaluate(el => Promise.all(el.getAnimations().map(a => a.finished)))
    const landed = await page.evaluate(() => performance.now())
    const clock = () => page.locator('#remaining').evaluate(el => getComputedStyle(el).strokeDashoffset)
    const stopped = await clock()
    assert.deepEqual(await position(), root.filter(p => p !== 'f6bn' && p !== 'e4wp').concat('e4bn').sort())
    assert.equal(await page.locator('.held').count(), 0)
    assert.deepEqual(await surface.boundingBox(), box)
    await page.mouse.click(...point('c5'))
    assert.equal(await page.locator('.mark.focus').count(), 0)
    await page.mouse.click(...point('c4'))
    await shot(page, input + '-landed')
    await page.waitForFunction(start => performance.now() - start >= 375, landed)
    assert.ok(await knight.isVisible())
    assert.ok(await calculate.isHidden())
    assert.equal(await clock(), stopped)
    assert.deepEqual(await surface.boundingBox(), box)
    await calculate.waitFor()
    assert.equal((await visibility.jsonValue()).blank, false, 'The pieces must stay visible through the reset')
    assert.deepEqual(await position(), root)
    assert.deepEqual(await surface.boundingBox(), box)
    assert.equal(await page.locator('.mark, .held').count(), 0)
    assert.ok(await page.locator('#choice').isHidden())
    assert.equal(await page.locator('#pieces').evaluate(el => el.getAnimations({ subtree: true }).length), 0)
    await close()
  })
}

async function play({ window, page, profile }, timeout) {
  const screen = timeout ? 'desktop' : 'laptop'
  await resize(window, page, timeout ? [1920, 1080] : [1366, 768])
  const load = () => page.evaluate(() => window.drill.send({ kind: 'load' }))
  if (!timeout) {
    assert.deepEqual(await load(), { kind: 'none' })
    await page.getByRole('button', { name: 'Try the sample position' }).click()
  }
  await page.locator('#start').waitFor()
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
  assert.deepEqual(await load(), { kind: 'ready', side: 'b', sample: true })
  if (timeout) await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.locator('#clockButton').click()
  await page.locator('#times button').nth(timeout ? 0 : 2).click()
  assert.ok(await page.locator('#clockMenu').isHidden())
  const sounds = await listen(page)
  await page.locator('#start').click()
  await page.locator('#ring').waitFor()
  await page.locator('.pieces [data-square="f6"]').waitFor()
  await checkBoard()
  const timed = await load()
  assert.equal(timed.kind, 'timed')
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
  await sounds.expect(timeout ? [] : ['capture'], 'only an accepted timed move sounds')
  await checkBoard()
  await page.locator('.pieces [data-square="f6"]').waitFor()
  assert.equal(await page.locator('.pieces .held').count(), 0)
  const state = await load()
  const { root, moves, last, side, sample } = timed
  const draft = { second: null, confidence: null, note: '' }
  assert.deepEqual(state, { kind: 'calculate', root, moves, last, side, sample, ...draft, timedOut: timeout })
  assert.equal(await page.locator('.mark').count(), 0)
  assert.doesNotMatch(await page.locator('body').innerText(), /Nxe4|cxd4|\bBest\b|\bGame\b/)
  await shot(page, screen + '-calculate')
  await click('c5')
  await click('c4')
  await page.locator('#choice').waitFor()
  await sounds.expect(['move'])
  assert.ok(await page.locator('#compare').isDisabled())
  await page.locator('#scale button').last().click()
  await page.locator('#change').click()
  await sounds.expect([], 'Change is silent')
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
  assert.deepEqual(result.rows.slice(0, 3).map(row => row?.san ?? null), [timeout ? null : 'Nxe4', 'c4', 'cxd4'])
  assert.equal(result.confidence, 0)
  assert.equal(result.note, 'Synthetic <b>line</b>')
  assert.equal(await page.locator('#note').textContent(), 'Synthetic <b>line</b>')
  assert.equal(await page.locator('#rows button').first().isDisabled(), timeout)
  await checkWaiting(page, 'c5')
  await shot(page, screen + '-' + result.kind)
  if (result.kind === 'review') {
    assert.equal(await page.locator('#rows .score', { hasText: /\d/ }).count(), 4)
    assert.match(await page.locator('#compared').innerText(), /^depth \d+$/)
    for (const i of [0, 1, 3]) {
      await page.locator('#rows button').nth(i).click()
      const row = await page.evaluate(async i => (await window.drill.send({ kind: 'load' })).rows[i], i)
      await page.locator('#play').click()
      const [from, dest] = [row.uci.slice(0, 2), row.uci.slice(2)]
      await page.waitForFunction(([from, dest]) =>
        !document.querySelector(`.pieces [data-square="${from}"]`) && document.querySelector(`.pieces [data-square="${dest}"]`), [from, dest])
      assert.equal(await page.locator('#line [aria-current=true]').textContent(), '16...' + row.san)
      await checkBoard()
    }
    await shot(page, screen + '-best')
    await page.locator('#reset').click()
    await page.locator('.pieces [data-square="f6"]').waitFor()
    assert.ok(await page.locator('#prev').isDisabled())
  } else {
    await page.locator('#analyze').waitFor()
    await page.locator('#rows button').nth(1).click()
    await page.locator('.pieces [data-square="c4"]').waitFor()
    assert.equal(await page.locator('#guideCount').innerText(), '1 / 1')
    assert.equal((await page.locator('#play').innerText()).trim(), 'Replay')
    await shot(page, screen + '-line')
    await page.keyboard.press('ArrowLeft')
    assert.equal(await page.locator('#tempo').innerText(), 'Starting position')
    await page.mouse.click(...point('d5'), { button: 'right' })
    assert.equal(await page.locator('#squaresInk .ink').count(), 1)
  }
  return result
}

const external = process.env.AFTERTHOUGHT_VERIFY_ENGINE
const neighbor = join(dirname(packagedPath ?? electron), 'stockfish-windows-x86-64-universal.exe')
const mode = external ? 'live Stockfish beside executable' : 'no engine, recovery prompt only'

playthrough('drill', `play, restore and expire a held move (${mode})`, { timeout: 150000 }, async t => {
  const profile = await mkdtemp(join(profiles, 'afterthought-play-'))
  const original = await withEngine(t, async () => {
    const laptop = await launch(t, profile)
    const result = await play(laptop, false)
    assert.equal(result.kind, external ? 'review' : 'failed')
    await laptop.close()
    return result
  })
  await exerciseTimeout(t, profile, original)
})

async function withEngine(t, run) {
  if (!external) return run()
  await copyFile(external, neighbor, constants.COPYFILE_EXCL)
  // After a failure the app can still hold the engine. A hook cannot replace the test's own error.
  t.after(async () => {
    for (const end of launched) await end()
    await rm(neighbor, { recursive: true, force: true, maxRetries: 8 })
  })
  const result = await run()
  // Windows can hold the executable briefly after chat stops the score engine.
  await rm(neighbor, { recursive: true, maxRetries: 8 })
  return result
}

async function exerciseTimeout(t, profile, original) {
  const desktop = await launch(t, profile)
  await desktop.page.getByRole('button', { name: external ? 'Open the sample review' : 'Finish the sample analysis' }).click()
  await desktop.page.locator('#retry').waitFor()
  const restored = await desktop.page.evaluate(() => window.drill.send({ kind: 'load' }))
  if (external) {
    assert.ok(restored.depth >= original.depth)
    assert.deepEqual(restored.rows.slice(0, 3).map(row => row.uci), original.rows.slice(0, 3).map(row => row.uci))
  } else assert.deepEqual(restored, original)
  await checkWaiting(desktop.page, 'c5')
  await shot(desktop.page, 'restored')
  await desktop.page.locator('#retry').click()
  const expired = await play(desktop, true)
  assert.equal(expired.kind, 'failed')
  const preferred = await desktop.page.locator('#surface').boundingBox()
  await desktop.close()
  await withEngine(t, () => recover(t, profile, preferred, expired))
}

async function recover(t, profile, preferred, expired) {
  const recovery = await launch(t, profile)
  const { page } = recovery
  await page.getByRole('button', { name: 'Finish the sample analysis' }).click()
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
    await page.locator('#rows button').nth(3).waitFor({ timeout: 40000 })
    const result = await page.evaluate(() => window.drill.send({ kind: 'load' }))
    assert.equal(result.kind, 'review')
    assert.equal(result.rows[0], null)
    assert.equal(result.rows[1].san, expired.rows[1].san)
    assert.equal(result.note, expired.note)
    await checkWaiting(page, 'c5')
    await shot(page, 'recovered')
  } else {
    assert.ok(await page.locator('#engineError').isVisible())
    await clickAfterSlowReply(recovery, expired)
  }
  await recovery.close()
}

async function clickAfterSlowReply({ app, page, nextFrame }, failed) {
  await app.evaluate(({ ipcMain }, failed) => {
    ipcMain.removeHandler('drill')
    ipcMain.handle('drill', () => new Promise(resolve => { globalThis.finishAnalysis = () => resolve(failed) }))
  }, failed)
  const analyze = page.locator('#analyze')
  const finish = async () => {
    await app.evaluate(() => globalThis.finishAnalysis())
    await page.locator('#analyze:enabled').waitFor()
  }
  await analyze.click()
  assert.ok(await analyze.isDisabled())
  await page.evaluate(() => Promise.all(document.getAnimations().map(a => a.finished)))
  await nextFrame()
  // Chromium can keep the fading review inert if it collects garbage while the panel is locked.
  const devtools = await page.context().newCDPSession(page)
  await devtools.send('HeapProfiler.collectGarbage')
  await finish()
  const { x, y, width, height } = await analyze.boundingBox()
  await page.mouse.click(x + width / 2, y + height / 2)
  assert.ok(await analyze.isDisabled(), 'The first click after a slow reply must start another analysis')
  await finish()
}

playthrough('drill', 'a restored review shows saved scores from White’s side', { timeout: 60000 }, async t => {
  const profile = await mkdtemp(join(profiles, 'afterthought-scores-'))
  const root = 'r2r2k1/p1q2ppp/1pb1pn2/2p1N3/3PPB2/P1P2P2/6PP/R2QR1K1 b - - 2 16'
  const file = join(profile, 'drill.sqlite')
  function attempts(write) {
    const db = new DatabaseSync(file)
    try {
      if (!write) return db.prepare('SELECT * FROM attempt').all().map(row => ({ ...row }))
      db.exec(`CREATE TABLE IF NOT EXISTS attempt (
        root TEXT PRIMARY KEY, first TEXT, second TEXT NOT NULL,
        confidence INTEGER NOT NULL, note TEXT NOT NULL, analysis TEXT
      ) STRICT`)
      write(db)
    } finally { db.close() }
  }
  for (const [name, saved, shown] of [
    ['pawns', ['+0.25', '-1.50', '0.00', '+2.00'], ['-0.25', '+1.50', '0.00', '-2.00']],
    ['mates', ['#-1', '-0.05', '#-12', '#3'], ['#1', '+0.05', '#12', '#-3']]
  ]) {
    const analysis = [['c6e4', 'Bxe4 fxe4'], ['c5d4', 'cxd4 cxd4'], ['c5c4', 'c4 Qe2'], ['f6e4', 'Nxe4 fxe4']]
      .map(([uci, line], i) => ({ uci, line, score: saved[3 - i] }))
    attempts(db => db.prepare('INSERT OR REPLACE INTO attempt VALUES (?, ?, ?, ?, ?, ?)')
      .run(root, 'f6e4', 'c5c4', 75, '', JSON.stringify(analysis)))
    const before = attempts()
    const { window, page, close } = await launch(t, profile)
    await resize(window, page, [1366, 768])
    await page.getByRole('button', { name: 'Open the sample review' }).click()
    await page.locator('#rows button').nth(3).waitFor()
    assert.deepEqual(await page.locator('#rows .score').allInnerTexts(), shown)
    assert.ok(await page.getByText('+ White · - Black').isVisible())
    assert.equal(await page.getByText('#3 is mate in 3 for White, #-3 for Black.').isVisible(), name === 'mates')
    await checkWaiting(page, 'c5')
    await shot(page, 'review-' + name)
    await close()
    assert.deepEqual(attempts(), before, 'Showing a review never rewrites it')
  }
})

const syntheticGame = (white, tags = '', movetext = '1. f3 e5 2. g4 Qh4# 0-1', black = 'Bo') =>
  `[Event "Synthetic"]\n[White "${white}"]\n[Black "${black}"]\n[Date "2020.01.01"]\n[Result "0-1"]\n${tags}\n${movetext}\n\n`
const drawnGame = (sides, site, date, clock, line) =>
  `[Event "Synthetic"]\n[Site "${site}"]\n[White "${sides.includes('w') ? 'Ada' : 'Bo'}"]\n[Black "${sides.includes('b') ? 'Ada' : 'Bo'}"]\n`
  + `[Date "${date}"]\n[TimeControl "${clock}"]\n[Result "1/2-1/2"]\n\n${line} 1/2-1/2\n\n`

const loopback = port => `
  require('node:tls').connect = () => { throw Error('Live traffic blocked') }
  const send = globalThis.fetch
  globalThis.fetch = (url, init) => {
    const { host, pathname, search } = new URL(url)
    return send('http://127.0.0.1:${port}/' + host + pathname + search, init)
  }
`
async function wrapWorker(app, setup) {
  await app.evaluate((_electron, setup) => {
    const threads = process.getBuiltinModule('node:worker_threads')
    const { Worker } = threads
    threads.Worker = class extends Worker {
      constructor(file, options) {
        super(`${setup}\nrequire(${JSON.stringify(file)})`, { ...options, eval: true })
        threads.Worker.wrapped = true
      }
    }
  }, setup)
}
async function confirmWrapped(app) {
  assert.equal(await app.evaluate(() => process.getBuiltinModule('node:worker_threads').Worker.wrapped), true)
}
const pickFiles = (app, filePaths) => app.evaluate(({ dialog }, filePaths) => {
  dialog.showOpenDialog = async () => ({ canceled: !filePaths.length, filePaths })
}, filePaths)

async function listRows(page, id) {
  return Object.fromEntries(await page.locator(`#${id} > div`).evaluateAll(rows =>
    rows.map(({ children: [term, detail] }) => [term.textContent, detail.textContent])))
}
const totals = page => Promise.all(['found', 'added', 'skipped', 'libraryCount'].map(id => page.locator('#' + id).innerText()))

playthrough('imports', 'imports on request, keeps the drill playable and resumes only on retry', { timeout: 120000 }, async t => {
  const profile = await mkdtemp(join(profiles, 'afterthought-games-'))
  const requests = []
  let held = true
  const server = createServer(({ url }, response) => {
    requests.push(url)
    if (!url.startsWith('/lichess.org/')) return response.writeHead(404, { 'Content-Type': 'application/json' }).end('{}')
    response.writeHead(200, { 'Content-Type': 'application/x-ndjson' })
    const line = (id, black) => JSON.stringify({
      id, variant: 'standard', status: 'mate', winner: 'black',
      players: { white: { user: { name: 'Ada', id: 'ada' } }, black: { user: { name: black, id: black.toLowerCase() } } }, pgn: syntheticGame('Ada', `[Site "https://lichess.org/${id}"]\n`, undefined, black)
    }) + '\n'
    response.write(line('aaaaaaaa', 'Bo') + line('bbbbbbbb', 'Streamed'))
    if (!held) response.end(line('cccccccc', 'Last'))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address()
  try {
    const first = await launch(t, profile, loopback(port))
    await importFiles(first, profile, requests)
    await first.close()
    const second = await launch(t, profile, loopback(port))
    await retryFiles(second, profile, requests)
    await importWhilePlaying(second, requests)
    await second.close()
    held = false
    await reopenAndRetry(t, profile, port, requests)
  } finally {
    server.closeAllConnections()
    server.close()
  }
})

async function importFiles({ app, window, page }, profile, requests) {
  await resize(window, page, [1366, 768])
  const header = page.getByRole('button', { name: 'Import Games', exact: true })
  await assert.rejects(access(join(profile, 'games.sqlite')), 'Nothing is created before the player asks')
  await header.click()
  await page.getByRole('heading', { name: 'Import Games', exact: true }).waitFor()
  await page.locator('#libraryCount', { hasText: /^0 games$/ }).waitFor()
  await confirmWrapped(app)
  assert.ok(await page.getByText('not affiliated with or endorsed by Chess.com').isVisible())
  assert.ok(await page.locator('main').isHidden())
  assert.ok(await page.getByText('Sends the username and the app’s name and version.').isVisible())
  await shot(page, 'import-empty')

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
  assert.ok(await page.locator('#username').isHidden())
  assert.ok(await page.getByText('Your name and files stay on this PC.').isVisible())
  const name = page.getByRole('textbox', { name: 'Your name in the files' })
  await app.evaluate(({ dialog }) => { dialog.showOpenDialog = () => { throw Error('Opened the picker without a name') } })
  for (const missing of ['', '   ', '?', 'N.N.']) {
    await name.fill(missing)
    await page.getByRole('button', { name: 'Choose PGN files…' }).click()
    assert.equal(await page.locator('#player:invalid').count(), 1, 'Needs a name instead of ' + missing)
    await assert.rejects(page.evaluate(player => window.imports.send({ kind: 'start', source: { kind: 'pgn', player } }), missing), /Invalid request/)
  }
  await shot(page, 'import-name')
  await name.fill('  bo ')
  const choose = page.getByRole('button', { name: 'Choose PGN files…' })
  await pickFiles(app, [])
  await choose.click()
  await page.locator('#startImport:enabled').waitFor()
  assert.equal(await page.locator('#latestTitle').innerText(), 'Import incomplete')

  const files = [join(profile, 'club.pgn'), join(profile, 'more.pgn')]
  await writeFile(files[0], syntheticGame('Ada', '', undefined, 'Cy') + syntheticGame('Odds', '[Variant "Chess960"]\n'))
  await pickFiles(app, [files[0]])
  await choose.click()
  await page.getByRole('heading', { name: 'Import complete' }).waitFor()
  assert.deepEqual(await totals(page), ['2', '0', '2', '0 games'])
  assert.deepEqual(await listRows(page, 'reasons'), { 'Your name is not on either side': '1', 'Chess variants': '1' })
  assert.match(await page.locator('#latestNote').innerText(), /No eligible games matched your name/)

  await writeFile(files[0], Array.from({ length: 1500 }, (_, i) => syntheticGame('Player ' + i)).join('')
    + syntheticGame('Fischer', '[Variant "Chess960"]\n') + syntheticGame('Odds', '[SetUp "1"]\n[FEN "4k3/8/8/8/8/8/8/4K2R w K - 0 1"]\n')
    + syntheticGame('Wrong', '', '1. e4 e5 2. Ke3 0-1') + syntheticGame('Clash', '', '1. e4 e5 1-0')
    + syntheticGame('Ada', '', undefined, 'Cy') + syntheticGame('?', '', undefined, '?') + syntheticGame('Ada', '[Black "Cy"]\n')
    + syntheticGame('BO', '', undefined, 'Ada'))
  await writeFile(files[1], syntheticGame('Ada', '[Link "https://www.chess.com/game/live/1"]\n') + syntheticGame('Player 7') + syntheticGame('Cut', '', '1. e4 e5'))
  await pickFiles(app, files)
  await choose.click()
  await page.getByRole('heading', { name: 'Import incomplete' }).waitFor({ timeout: 30000 })
  assert.deepEqual(await totals(page), ['1,511', '1,502', '9', '1,502 games'])
  assert.deepEqual(await listRows(page, 'reasons'), {
    'Already in your library': '1', 'Your name is not on either side': '2', 'Conflicting player names': '1', 'Conflicting results': '1', 'Chess variants': '1',
    'Custom starting positions': '1', 'Moves end without a result': '1', 'Illegal moves': '1'
  })
  assert.deepEqual(await listRows(page, 'problems'), { 'Ended mid-game': 'more.pgn' })
  assert.ok(!(await page.evaluate(() => window.imports.send({ kind: 'status' }).then(JSON.stringify))).includes('afterthought-games-'))
  await page.getByText('PGN files · bo', { exact: true }).waitFor()
  assert.deepEqual(savedSides(profile), { 1: 1, 2: 1501 })
  await shot(page, 'import-partial')
  await writeFile(files[1], syntheticGame('Ada') + syntheticGame('Cut'))
  assert.equal(requests.length, 1)
}

function query(profile, sql) {
  const db = new DatabaseSync(join(profile, 'games.sqlite'), { readOnly: true })
  try { return db.prepare(sql).all().map(row => ({ ...row })) }
  finally { db.close() }
}
const drill = (page, command) => page.evaluate(command => window.drill.send(command), command)
const savedSides = profile => Object.fromEntries(
  query(profile, 'SELECT user_sides, count(*) AS games FROM game GROUP BY user_sides').map(({ user_sides, games }) => [user_sides, games]))

async function retryFiles({ app, window, page }, profile, requests) {
  await resize(window, page, [1366, 768])
  await page.getByRole('button', { name: 'Import Games', exact: true }).click()
  await page.getByRole('heading', { name: 'Import incomplete' }).waitFor()
  await confirmWrapped(app)
  assert.equal(await page.getByRole('textbox', { name: 'Your name in the files' }).inputValue(), 'bo')
  assert.equal(await page.locator('#username').inputValue(), '', 'A PGN name never fills in a site username')
  const { x, y } = await page.getByRole('button', { name: 'Retry import' }).boundingBox()
  await page.mouse.click(x + 9, y + 9)
  await page.getByRole('button', { name: 'Stop import' }).waitFor()
  await page.mouse.down({ clickCount: 2 })
  await page.mouse.up({ clickCount: 2 })
  await page.getByRole('heading', { name: 'Import complete' }).waitFor({ timeout: 30000 })
  assert.deepEqual(await totals(page), ['1,510', '1', '1,509', '1,503 games'])
  assert.deepEqual(savedSides(profile), { 1: 1, 2: 1502 })
  await shot(page, 'import-complete')
  assert.equal(requests.length, 1)
}

async function importWhilePlaying({ window, page }, requests) {
  await page.evaluate(() => window.imports.send({ kind: 'start', source: { kind: 'lichess', username: 'nobody' } }))
  const stopped = await page.evaluate(() => window.imports.send({ kind: 'stop' }))
  assert.equal(stopped.run.state, 'interrupted')

  await page.getByRole('radio', { name: 'Lichess' }).check()
  await page.getByRole('textbox', { name: 'Lichess username' }).fill(' ada ')
  await page.getByRole('button', { name: 'Start import' }).click()
  await page.getByRole('heading', { name: 'Importing…' }).waitFor()
  await page.locator('#libraryCount', { hasText: '1,505 games' }).waitFor()
  assert.equal(requests.at(-1), '/lichess.org/api/games/user/ada?pgnInJson=true&ongoing=false&finished=true&clocks=true')
  await shot(page, 'import-running')
  await resize(window, page, [940, 560])
  await shot(page, 'import-small')
  await page.locator('#closeImports', { hasText: 'Choose games' }).click()
  assert.ok(await page.getByRole('button', { name: 'Import Games', exact: true }).evaluate(el => el === document.activeElement))
  await page.locator('#gamesTotal', { hasText: '1,505 games' }).waitFor()
  await resize(window, page, [1366, 768])
  await page.getByRole('button', { name: 'Try the sample position' }).click()
  await page.getByRole('button', { name: 'Start', exact: true }).waitFor()
  assert.ok(await page.getByText('Importing', { exact: true }).isVisible())

  await page.getByRole('button', { name: 'Start', exact: true }).click()
  await page.locator('.pieces [data-square="f6"]').waitFor()
  assert.ok(await page.locator('#openImports').isHidden())
  await board({ page }, 'b').tap('f6', 'e4')
  await page.locator('#calculate').waitFor()
  assert.equal((await page.evaluate(() => window.drill.send({ kind: 'load' }))).timedOut, false)
  await page.getByRole('button', { name: 'Import Games', exact: true }).click()
  await page.getByRole('heading', { name: 'Importing…' }).waitFor()
  await page.getByRole('button', { name: 'Back to drill' }).click()
  await page.getByText('What would you play?').waitFor()
  await shot(page, 'import-background')
}

async function reopenAndRetry(t, profile, port, requests) {
  const third = await launch(t, profile, loopback(port))
  const { app, page } = third
  const before = requests.length
  await page.getByText('Offline', { exact: true }).waitFor()
  await page.getByRole('button', { name: 'Import Games', exact: true }).click()
  await page.getByRole('heading', { name: 'Import stopped' }).waitFor()
  await confirmWrapped(app)
  assert.deepEqual(await totals(page), ['2', '2', '0', '1,505 games'])
  assert.deepEqual(await listRows(page, 'problems'), { 'Not finished': 'Game export' })
  assert.equal(await page.getByRole('textbox', { name: 'Lichess username' }).inputValue(), 'ada')
  assert.equal(await page.locator('#player').inputValue(), '', 'A site username never fills in a PGN name')
  await shot(page, 'import-interrupted')
  assert.equal(requests.length, before)
  const retry = page.getByRole('button', { name: 'Retry import' })
  await retry.dispatchEvent('click', { detail: 2 })
  const status = await page.evaluate(() => window.imports.send({ kind: 'status' }))
  assert.equal(status.run.state, 'interrupted')
  await retry.press('Enter')
  await page.getByRole('heading', { name: 'Import complete' }).waitFor()
  assert.deepEqual(await totals(page), ['3', '1', '2', '1,506 games'])
  assert.equal(requests.length, before + 1)

  const db = new DatabaseSync(join(profile, 'games.sqlite'))
  try {
    assert.deepEqual({ ...db.prepare("SELECT source, provider_id, moves, user_sides FROM game WHERE black = 'Last'").get() },
      { source: 'lichess', provider_id: 'lichess:cccccccc', moves: 'f3 e5 g4 Qh4', user_sides: 1 })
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
  await page.locator('#closeImports').click()
  await page.getByRole('button', { name: 'Start practice' }).waitFor()
  await third.close()
}

function seedCheckedLibrary(profile, use = () => {}) {
  const library = openLibrary(join(profile, 'games.sqlite'))
  const option = uci => ({ uci, san: '', chance: 0 })
  try {
    for (const [i, { side, date, clock, line, best }] of [
      { side: 'w', date: '2026.06.10', clock: '1800', line: 'h4 g5 hxg5 h6 gxh6 a6 h7 a5 a3', best: 'h7g8q' },
      { side: 'b', date: '2025.03.05', clock: '300', line: 'g4 e5 f3 a6', best: 'd8h4' }
    ].entries()) {
      const pgn = drawnGame(side, 'https://www.chess.com/game/live/' + (i + 1), date, clock, line)
      library.add('pgn', readGame(pgn, { player: 'Ada', speedLabel: null }))
      const game = library.practice.pending({})
      const steps = replay(undefined, line.split(' '))
      const fen = steps.at(-2).fen
      library.practice.checkpoint(game, steps.length, fen, {
        gameId: game.id, ply: steps.length, side, fen, verdict: 'mistake', loss: 40,
        played: option(steps.at(-1).uci), best: option(best), second: option(best)
      })
      library.practice.finish(game)
    }
    return use(library.practice)
  } finally { library.close() }
}

function board({ page }, side) {
  const locate = async square => squarePoint(await page.locator('#surface').boundingBox(), square, side)
  return {
    async tap(from, to) {
      await page.mouse.click(...await locate(from))
      await page.mouse.click(...await locate(to))
    },
    async drag(from, to) {
      await page.mouse.move(...await locate(from))
      await page.mouse.down()
      await page.mouse.move(...await locate(to), { steps: 5 })
      await page.mouse.up()
    },
    ink: async square => page.mouse.click(...await locate(square), { button: 'right' }),
    clear: async square => page.mouse.click(...await locate(square))
  }
}

playthrough('imports', 'leaving the clock rotates positions, leaving Calculate keeps the draft', async t => {
  const profile = await mkdtemp(join(profiles, 'afterthought-rotate-'))
  seedCheckedLibrary(profile)
  const first = await launch(t, profile)
  await first.page.locator('#filters').waitFor()
  assert.equal(await first.page.locator('#count').innerText(), '1 game selected')
  await first.page.locator('#practice').click()
  await first.page.locator('#start').waitFor()
  await first.page.locator('#start').evaluate(start => {
    start.click()
    window.dispatchEvent(new Event('blur'))
  })
  await first.page.locator('#filters').waitFor({ timeout: 4000 })
  await first.page.locator('#practice').click()
  await first.page.getByRole('button', { name: 'Play again' }).waitFor()
  await first.page.locator('#adjust').click()
  await first.page.locator('#from').press('Home')
  assert.equal(await first.page.locator('#count').innerText(), '2 games selected')
  async function start(page) {
    await page.locator('#practice').click()
    await page.locator('#start').click()
    await page.locator('#ring.live').waitFor()
    return page.locator('#surface').getAttribute('data-side')
  }
  assert.equal(await start(first.page), 'b')
  await first.page.locator('#quickChoose').click()
  await first.page.locator('#filters').waitFor()
  assert.ok(await first.page.locator('#resume').isHidden())
  assert.equal(await start(first.page), 'w')
  await first.close()

  const second = await launch(t, profile)
  const { page } = second
  assert.equal(await start(page), 'b')
  await board(second, 'b').tap('d8', 'h4')
  await page.locator('#calculate').waitFor()
  await board(second, 'b').tap('a7', 'a6')
  const scale = await page.locator('#scale').boundingBox()
  await page.mouse.move(scale.x + scale.width * .1, scale.y + scale.height / 2)
  await page.mouse.down()
  await page.locator('#library').press('Enter')
  await page.mouse.move(scale.x + scale.width * .9, scale.y + scale.height / 2)
  assert.equal((await page.evaluate(() => window.drill.send({ kind: 'load' }))).confidence, 0,
    'a slider still held after leaving must not change a draft')
  await page.mouse.up()
  await page.getByRole('button', { name: 'Resume calculation' }).click()
  await page.locator('#calculate').waitFor()
  assert.equal(await page.locator('#chosen').innerText(), 'a6')
  assert.equal(await page.locator('#percent').innerText(), '0%')
  assert.equal(await page.locator('#completed').innerText(), '0 done today')
  const offered = await page.evaluate(async () => {
    await window.practice.send({ kind: 'start', filter: { speeds: ['rapid'] } })
    return window.practice.send({ kind: 'next' })
  })
  assert.deepEqual(offered, { kind: 'pick' })
  await page.locator('#scale button').last().click()
  const active = await page.evaluate(() => window.drill.send({ kind: 'load' }))
  assert.equal(active.kind, 'calculate')
  assert.equal(active.second, 'a7a6')
  assert.equal(active.confidence, 100)
  await second.close()
})

const noteIs = (page, note) => page.waitForFunction(note => document.getElementById('reason').value === note, note)

async function calculateImported(t, name, workerSetup) {
  const profile = await mkdtemp(join(profiles, name))
  seedCheckedLibrary(profile)
  const app = await launch(t, profile, workerSetup)
  const { page } = app
  if (workerSetup) {
    await page.locator('#openImports').click()
    await page.locator('#closeImports').click()
  }
  await page.locator('#practice').click()
  await page.locator('#start').click()
  await page.locator('#ring.live').waitFor()
  await board(app, 'w').tap('a2', 'a3')
  await page.locator('#calculate').waitFor()
  await board(app, 'w').tap('a2', 'a4')
  await page.locator('#thoughts summary').click()
  await page.locator('#reason').fill('Before the lock')
  const db = new DatabaseSync(join(profile, 'games.sqlite'), { timeout: 2000 })
  t.after(() => db.isOpen && db.close())
  const saved = db.prepare('SELECT second, note FROM attempt')
  async function waitUntilSaved(note) {
    for (const end = performance.now() + 8000; saved.get().note !== note;) {
      assert.ok(performance.now() < end, `"${note}" was never saved. The library holds "${saved.get().note}".`)
      await sleep(50)
    }
    assert.equal(saved.get().second, 'a2a4')
  }
  await waitUntilSaved('Before the lock')
  return { ...app, db, saved, waitUntilSaved }
}

// Holds back the one-second retry so that the player's next action comes first.
const holdDraftRetry = page => page.evaluate(() => {
  const { setTimeout } = window
  window.setTimeout = (run, ms, ...args) => ms === 1000 ? 0 : setTimeout(run, ms, ...args)
})

async function checkReopened(t, profile, note) {
  const { page, close } = await launch(t, profile)
  await page.getByRole('button', { name: 'Resume calculation' }).click()
  await noteIs(page, note)
  assert.equal(await page.locator('#chosen').innerText(), 'a4')
  await close()
}

playthrough('practice', 'an edit made while the library is locked saves by itself once the lock clears', async t => {
  const { page, close, profile, db, saved, waitUntilSaved } = await calculateImported(t, 'afterthought-locked-')
  const unsaved = page.locator('#unsaved')
  db.exec('BEGIN IMMEDIATE')
  await page.locator('#reason').fill('Newest edit')
  await unsaved.waitFor()
  await shot(page, 'draft-unsaved')
  assert.equal(saved.get().note, 'Before the lock')
  db.exec('ROLLBACK')
  await waitUntilSaved('Newest edit')
  await unsaved.waitFor({ state: 'hidden' })
  await close()
  assert.equal(saved.get().note, 'Newest edit')
  await checkReopened(t, profile, 'Newest edit')
})

playthrough('practice', 'opening the sample while the library is locked returns to the unsaved draft at once', async t => {
  const { app, page, close, db, saved, waitUntilSaved } = await calculateImported(t, 'afterthought-locked-sample-')
  await app.evaluate(({ ipcMain }) => {
    const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
    const wrap = (channel, change) => {
      const answer = ipcMain._invokeHandlers.get(channel)
      ipcMain.removeHandler(channel)
      ipcMain.handle(channel, async (event, command) => change(command, () => answer(event, command)))
    }
    wrap('drill', async ({ kind }, answer) => {
      const reply = await answer()
      if (kind === 'sample') await delay(600)
      return reply
    })
    // Offer a saved comparison whose reply arrives while the sample is opening.
    wrap('practice', async ({ kind }, answer) => {
      if (kind === 'facets') return { ...await answer(), unanalyzed: 1 }
      if (kind !== 'unanalyzed') return answer()
      await delay(300)
      return { kind: 'pick' }
    })
  })
  await page.locator('#scale button').last().click()
  db.exec('BEGIN IMMEDIATE')
  await page.locator('#reason').fill('Before the sample')
  await page.locator('#unsaved').waitFor()
  await page.locator('#library').click()
  const review = await page.locator('.stages .step').last().boundingBox()
  await page.locator('#unanalyzed').click()
  await page.locator('#sample').click()
  await sleep(400)
  // Compare must not start behind a reply that makes the draft editable again.
  await page.mouse.click(review.x + review.width / 2, review.y + review.height / 2)
  // A failed save takes two seconds, so a reply that waits for one misses this limit.
  await page.locator('#unsaved').waitFor({ timeout: 1000 })
  await noteIs(page, 'Before the sample')
  await page.locator('#reason').fill('After the sample')
  db.exec('ROLLBACK')
  await waitUntilSaved('After the sample')
  await page.locator('#compare').click()
  await page.locator('#rows button').nth(1).waitFor({ timeout: 40000 })
  assert.equal(await page.locator('#note').textContent(), 'After the sample')
  await close()
  assert.equal(saved.get().note, 'After the sample')
})

playthrough('practice', 'asking for another position saves a draft whose first move was never stored', async t => {
  const profile = await mkdtemp(join(profiles, 'afterthought-locked-next-'))
  seedCheckedLibrary(profile)
  const app = await launch(t, profile)
  const { page, close } = app
  await page.locator('#practice').click()
  await page.locator('#start').click()
  await page.locator('#ring.live').waitFor()
  const db = new DatabaseSync(join(profile, 'games.sqlite'), { timeout: 2000 })
  t.after(() => db.isOpen && db.close())
  db.exec('BEGIN IMMEDIATE')
  await board(app, 'w').tap('a2', 'a3')
  await page.locator('#calculate').waitFor()
  await holdDraftRetry(page)
  await board(app, 'w').tap('a2', 'a4')
  await page.locator('#thoughts summary').click()
  await page.locator('#reason').fill('Keep this position')
  assert.deepEqual(await drill(page, { kind: 'save' }), { unsaved: true })
  await page.locator('#library').click()
  await page.locator('#from').press('Home')
  db.exec('ROLLBACK')
  await page.locator('#practice').click()
  await page.locator('#session, #filters').filter({ visible: true }).waitFor({ state: 'detached' })
  assert.deepEqual({ ...db.prepare("SELECT stage, first, second, note FROM attempt WHERE stage != 'ready'").get() },
    { stage: 'locked', first: 'a2a3', second: 'a2a4', note: 'Keep this position' })
  await close()
})

playthrough('practice', 'closing while the library is locked waits for the edit and never hides a loss', { timeout: 60000 }, async t => {
  const first = await calculateImported(t, 'afterthought-locked-close-')
  const { app, page, window, profile, db, saved, waitUntilSaved } = first
  // The message box is native, so record what it says and answer in its place.
  const answerWith = (app, response) => app.evaluate(({ dialog }, response) => {
    globalThis.asked = []
    dialog.showMessageBox = (_window, { signal, ...options }) => {
      globalThis.asked.push(options)
      return new Promise(resolve => {
        if (response !== null) resolve({ response })
        signal.addEventListener('abort', () => resolve({ response: options.cancelId }))
      })
    }
  }, response)
  async function waitUntilAsked(app, times = 1) {
    for (const end = performance.now() + 8000; ;) {
      const asked = (await app.evaluate(() => globalThis.asked))[times - 1]
      if (asked) return asked
      assert.ok(performance.now() < end, 'closing never asked about the unsaved edit')
      await sleep(50)
    }
  }
  const requestClose = window => window.evaluate(window => window.close())

  await answerWith(app, 0)
  db.exec('BEGIN IMMEDIATE')
  for (const note of ['One', 'Two', 'Kept open']) await page.locator('#reason').fill(note)
  await requestClose(window)
  const { message, buttons } = await waitUntilAsked(app)
  assert.deepEqual([message, buttons], ['Your latest change may not be saved yet', ['Keep open', 'Close anyway']])
  await requestClose(window)
  await waitUntilAsked(app, 2)
  db.exec('ROLLBACK')
  await waitUntilSaved('Kept open')
  assert.equal(await page.locator('#reason').inputValue(), 'Kept open')

  await answerWith(app, null)
  db.exec('BEGIN IMMEDIATE')
  await page.locator('#reason').fill('Saved while closing')
  const exited = once(app.process(), 'close')
  await requestClose(window)
  await waitUntilAsked(app)
  assert.equal(saved.get().note, 'Kept open')
  db.exec('ROLLBACK')
  assert.deepEqual(await exited, [0, null])
  assert.equal(saved.get().note, 'Saved while closing')

  const second = await launch(t, profile)
  await second.page.getByRole('button', { name: 'Resume calculation' }).click()
  await noteIs(second.page, 'Saved while closing')
  await answerWith(second.app, 1)
  db.exec('BEGIN IMMEDIATE')
  await second.page.locator('#reason').fill('Given up')
  const abandoned = once(second.app.process(), 'close')
  await requestClose(second.window)
  assert.deepEqual(await abandoned, [0, null])
  db.exec('ROLLBACK')
  assert.equal(saved.get().note, 'Saved while closing')
  await checkReopened(t, profile, 'Saved while closing')
})

// Runs in the worker. A fault strikes once, when Compare arrives or right after its commit.
const compareFault = (moment, fault) => `
  {
    const { existsSync, writeFileSync } = require('node:fs')
    const { DatabaseSync } = require('node:sqlite')
    const { parentPort, workerData } = require('node:worker_threads')
    const struck = workerData.file + '.struck'
    const strike = () => {
      writeFileSync(struck, '')
      ;(${fault})()
    }
    let comparing = false
    parentPort.on('message', ({ command }) => {
      comparing = command?.action === 'compare' && !existsSync(struck)
      if (comparing && '${moment}' === 'arrival') strike()
      const stopped = workerData.file + '.stopped'
      if (command?.note !== 'Stop the worker' || existsSync(stopped)) return
      writeFileSync(stopped, '')
      process.exit(1)
    })
    const { exec } = DatabaseSync.prototype
    DatabaseSync.prototype.exec = function (sql) {
      exec.call(this, sql)
      if (sql !== 'COMMIT' || !comparing) return
      comparing = false
      strike()
    }
  }
`
const lockForThreeSeconds = `() => {
  const other = new DatabaseSync(workerData.file)
  other.exec('BEGIN EXCLUSIVE')
  setTimeout(() => other.close(), 3000)
}`
const crash = '() => process.exit(1)'
// Leaves the test time to lock the library before the worker is gone.
const crashSlowly = `() => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000)
  process.exit(1)
}`

async function compareWithFault(t, name, setup, draftFails) {
  const app = await calculateImported(t, name, setup)
  const { page, profile, db, waitUntilSaved } = app
  await confirmWrapped(app.app)
  await page.locator('#scale button').last().click()
  // Any claim that the save failed counts, however briefly it shows.
  await page.evaluate(() => {
    window.claims = []
    new MutationObserver(() => {
      for (const id of ['writeError', 'unsaved']) {
        const el = document.getElementById(id)
        if (!el.hidden && /not saved|could not/i.test(el.textContent)) window.claims.push(el.textContent)
      }
    }).observe(document.getElementById('calculate').parentElement, { subtree: true, childList: true, attributes: true })
  })
  if (draftFails) {
    await holdDraftRetry(page)
    db.exec('BEGIN IMMEDIATE')
    await page.locator('#reason').fill('Compare this')
    await page.locator('#unsaved').waitFor()
    db.exec('ROLLBACK')
  } else {
    await page.locator('#reason').fill('Compare this')
    await waitUntilSaved('Compare this')
  }
  await page.locator('#compare').click()
  const struck = () => existsSync(join(profile, 'games.sqlite.struck'))
  async function checkCompared() {
    await page.locator('#rows button').nth(2).or(page.locator('#writeError')).filter({ visible: true }).first().waitFor({ timeout: 40000 })
    await shot(page, name + 'result')
    assert.deepEqual(await page.evaluate(() => window.claims), [])
    assert.ok(struck(), 'the fault never happened')
    assert.ok(await page.locator('#review').isVisible())
    assert.equal(await page.locator('#note').textContent(), 'Compare this')
    assert.deepEqual((await drill(page, { kind: 'load' })).rows.slice(0, 2).map(row => row.uci), ['a2a3', 'a2a4'])
  }
  return { ...app, struck, checkCompared }
}

for (const [fault, setup] of [['lock', lockForThreeSeconds], ['crash', crash]]) {
  playthrough('practice', `a ${fault} right after Compare is saved still opens the comparison`, async t => {
    const { checkCompared, close } = await compareWithFault(t, `compare-${fault}-`, compareFault('commit', setup))
    await checkCompared()
    await close()
  })
}

playthrough('practice', 'a saved Compare waits out a crash, a failed restart and a lock and refuses typing meanwhile', async t => {
  const { app, page, db, saved, struck, checkCompared, close } =
    await compareWithFault(t, 'compare-both-', compareFault('commit', crashSlowly), true)
  while (!struck()) await sleep(5)
  db.exec('BEGIN EXCLUSIVE')
  await app.evaluate(() => {
    const threads = process.getBuiltinModule('node:worker_threads')
    const { Worker } = threads
    threads.Worker = function () {
      threads.Worker = Worker
      throw Error('No thread available')
    }
  })
  await sleep(4000)
  assert.equal(await app.evaluate(() => process.getBuiltinModule('node:worker_threads').Worker.wrapped), true, 'the restart never failed')
  assert.ok(await page.locator('#comparing').isVisible())
  await shot(page, 'compare-both-waiting')
  await page.locator('#reason').evaluate(el => el.focus())
  await page.keyboard.type('Too late')
  assert.equal(await page.locator('#reason').inputValue(), 'Compare this')
  db.exec('ROLLBACK')
  await checkCompared()
  await close()
  assert.equal(saved.get().note, 'Compare this')
})

playthrough('practice', 'a Compare that a crash or a lock kept from saving says so and keeps the work', async t => {
  const { page, db, saved, waitUntilSaved, struck, close } = await compareWithFault(t, 'compare-unsaved-', compareFault('arrival', crash))
  const writeError = page.locator('#writeError')
  const finished = db.prepare('SELECT finished FROM attempt')
  await writeError.waitFor()
  await shot(page, 'compare-unsaved')
  assert.ok(struck())
  assert.match(await writeError.textContent(), /Could not save your choices/)
  assert.equal(finished.get().finished, null)
  await page.locator('#reason').fill('Typed after the error')
  await waitUntilSaved('Typed after the error')

  db.exec('BEGIN IMMEDIATE')
  await page.locator('#compare').click()
  await writeError.waitFor({ state: 'hidden' })
  await writeError.waitFor()
  assert.equal(await page.locator('#reason').inputValue(), 'Typed after the error')

  // A new worker cannot open the locked library, so it cannot have saved anything.
  await page.locator('#reason').fill('Stop the worker')
  await page.locator('#unsaved').waitFor()
  await page.locator('#compare').click()
  await writeError.waitFor({ state: 'hidden' })
  await writeError.waitFor()
  assert.equal(await page.locator('#reason').inputValue(), 'Stop the worker')
  db.exec('ROLLBACK')
  await waitUntilSaved('Stop the worker')
  await page.locator('#compare').click()
  await page.locator('#rows button').nth(2).waitFor({ timeout: 40000 })
  assert.equal(await page.locator('#note').textContent(), 'Stop the worker')
  await close()
  assert.equal(saved.get().note, 'Stop the worker')
  assert.notEqual(finished.get().finished, null)
})

playthrough('practice', 'an imported decision plays from the picker, survives reopening and clears on request', { timeout: 90000 }, async t => {
  const profile = await mkdtemp(join(profiles, 'afterthought-decision-'))
  seedCheckedLibrary(profile)
  await chooseAndCalculate(await launch(t, profile))
  assert.deepEqual(query(profile, 'SELECT stage, first, second, confidence, note, finished FROM attempt'),
    [{ stage: 'locked', first: 'h7g8n', second: 'a2a4', confidence: 0, note: 'Synthetic plan', finished: null }])
  await withEngine(t, async () => finishAndClear(await launch(t, profile)))
})

async function chooseAndCalculate(app) {
  const { window, page, close } = app
  const text = id => page.locator('#' + id).innerText()
  await resize(window, page, [1366, 768])
  await page.locator('#filters').waitFor()
  assert.deepEqual(await page.locator('#types button').allInnerTexts(), ['Rapid', 'Blitz'])
  assert.deepEqual([await text('dates'), await text('count')], ['Jan 2026 – Jun 2026', '1 game selected'])
  await page.locator('#from').press('Home')
  assert.deepEqual([await text('dates'), await text('count')], ['Mar 2025 – Jun 2026', '2 games selected'])
  await page.getByRole('button', { name: 'Rapid' }).click()
  assert.equal(await text('count'), '1 game selected')
  const [handle, plot] = [await page.locator('#from').boundingBox(), await page.locator('#plot').boundingBox()]
  await page.mouse.move(handle.x + handle.width / 2, handle.y + 5)
  await page.mouse.down()
  await page.mouse.move(plot.x + plot.width / 2, handle.y + 5, { steps: 5 })
  await page.mouse.up()
  assert.equal(await text('dates'), 'Nov 2025 – Jun 2026')
  assert.ok(await page.locator('#practice').isDisabled())
  assert.equal(await text('hint'), 'Widen the dates or try another time control.')
  await page.getByRole('button', { name: 'Rapid' }).click()
  await page.getByRole('button', { name: '6 months' }).click()
  await shot(page, 'choose')

  await page.locator('#practice').click()
  await page.locator('#start').waitFor()
  assert.deepEqual(await drill(page, { kind: 'load' }), { kind: 'ready', side: 'w', sample: false })
  await page.locator('#start').click()
  await page.locator('#ring.live').waitFor()
  const { tap, drag } = board(app, 'w')
  await tap('h7', 'g8')
  await page.getByRole('group', { name: 'Promote to' }).waitFor()
  await shot(page, 'promotion')
  await page.keyboard.press('Escape')
  assert.equal(await page.locator('#promotion').count(), 0)
  assert.equal((await drill(page, { kind: 'load' })).kind, 'timed')
  await drag('h7', 'g8')
  await page.getByRole('button', { name: 'Knight' }).click()
  await page.locator('#calculate').waitFor()
  await page.locator('.pieces [data-square="h7"][data-piece="wp"]').waitFor()
  await tap('h7', 'g8')
  await page.getByRole('group', { name: 'Promote to' }).waitFor()
  await page.getByRole('button', { name: 'Intuitive' }).click()
  await page.locator('#snapshot').waitFor()
  assert.equal(await page.locator('#promotion').count(), 0)
  await page.getByRole('button', { name: 'Continue calculating' }).click()
  await tap('a2', 'a4')
  const writer = new DatabaseSync(join(app.profile, 'games.sqlite'), { timeout: 2000 })
  page.once('close', () => writer.close())
  writer.exec('BEGIN IMMEDIATE')
  await page.locator('#scale button').first().click()
  await page.locator('#thoughts summary').click()
  await page.locator('#reason').fill('Synthetic plan')
  await page.getByRole('button', { name: 'Intuitive' }).click()
  await page.locator('#snapshot').waitFor()
  assert.equal(await text('snapshotMove'), 'hxg8=N')
  await page.getByRole('button', { name: 'Continue calculating' }).click()
  assert.deepEqual([await text('chosen'), await text('percent')], ['a4', '0%'])
  assert.doesNotMatch(await page.locator('main').innerText(), /\ba3\b|=Q/)
  await close()
}

async function finishAndClear(app) {
  const { window, page, close } = app
  const text = id => page.locator('#' + id).innerText()
  const compared = page.locator('#rows button').nth(2)
  await resize(window, page, [1366, 768])
  await page.getByRole('button', { name: 'Resume calculation' }).click()
  await page.locator('#calculate').waitFor()
  assert.deepEqual([await text('chosen'), await text('percent'), await page.locator('#reason').inputValue()], ['a4', '0%', 'Synthetic plan'])
  const scale = await page.locator('#scale').boundingBox()
  const scrub = share => page.mouse.move(scale.x + scale.width * share, scale.y + scale.height / 2)
  const writer = new DatabaseSync(join(app.profile, 'games.sqlite'), { timeout: 2000 })
  try {
    writer.exec('BEGIN IMMEDIATE')
    await scrub(.9)
    await page.mouse.down()
    await page.locator('#compare').press('Enter')
    assert.deepEqual(await page.locator('header button').evaluateAll(all => all.filter(el => !el.closest('[inert]')).map(el => el.id)), ['mute'],
      'Nothing else opens while Compare waits for the draft')
    await scrub(.1)
    assert.equal(await text('percent'), '100%')
  } finally {
    writer.close()
  }
  await compared.waitFor({ timeout: 40000 })
  await page.mouse.up()
  const { kind, rows, confidence } = await drill(page, { kind: 'load' })
  assert.equal(confidence, 100)
  assert.equal(kind, external ? 'review' : 'failed')
  assert.deepEqual(rows.map(row => row.uci), ['h7g8n', 'a2a4', 'a2a3', ...external ? ['h7g8q'] : []])
  assert.equal(await page.locator('#engineError').isVisible(), !external)
  await checkWaiting(page, 'a2')
  await shot(page, 'imported-' + kind)
  await page.locator('#library').click()
  for (const name of ['Rapid', 'Blitz']) await page.getByRole('button', { name }).click()
  await page.locator('#resume').click()
  await page.locator('#next').click()
  await page.getByText('Choose at least one time control.').waitFor()
  for (const name of ['Rapid', 'Blitz']) await page.getByRole('button', { name }).click()
  await page.locator('#resume').click()

  await page.getByRole('button', { name: 'Next position' }).click()
  await page.getByRole('heading', { name: 'No more mistakes' }).waitFor()
  assert.match(await text('sessionNote'), /Practice mixes in well-played moves, so some may remain/)
  assert.equal(await text('completed'), '1 done today')
  await shot(page, 'exhausted')
  await page.getByRole('button', { name: 'Widen dates' }).click()
  assert.deepEqual([await text('dates'), await text('count')], ['Mar 2025 – Jun 2026', '2 games selected'])
  await page.getByRole('button', { name: 'Start practice' }).click()
  await page.locator('#clockButton').click()
  await page.getByRole('button', { name: '5s', exact: true }).click()
  await page.locator('#start').click()
  await page.locator('#ring.live').waitFor()
  await page.getByText('Time elapsed. No move recorded.').waitFor({ timeout: 12000 })
  await board(app, 'b').tap('d8', 'h4')
  await page.locator('#scale button').last().click()
  await page.locator('#compare').click()
  await compared.waitFor({ timeout: 40000 })
  assert.ok(await page.locator('#rows button').first().isDisabled())
  if (external) {
    assert.deepEqual((await page.locator('#rows .score').allInnerTexts()).filter((_, i) => i % 2), ['#-1', '#-1'])
    assert.ok(await page.locator('#mates').isVisible())
  }

  const saved = () => query(app.profile, 'SELECT (SELECT count(*) FROM game) games, (SELECT count(*) FROM claimed) claims, (SELECT count(*) FROM attempt) attempts')[0]
  await page.locator('#library').click()
  await page.getByRole('button', { name: 'Clear progress' }).click()
  await page.getByRole('button', { name: 'Cancel' }).click()
  assert.deepEqual(saved(), { games: 2, claims: 2, attempts: 2 })
  await page.getByRole('button', { name: 'Clear progress' }).click()
  await page.locator('#confirmClear').click()
  await page.locator('#completed', { hasText: '0 done today' }).waitFor()
  assert.deepEqual(saved(), { games: 2, claims: 0, attempts: 0 })
  assert.deepEqual([await text('dates'), await text('count')], ['Mar 2025 – Jun 2026', '2 games selected'])
  assert.deepEqual(await drill(page, { kind: 'load' }), { kind: 'none' })

  await page.getByRole('button', { name: 'Start practice' }).click()
  await page.locator('#start').click()
  await page.locator('#ring.live').waitFor()
  const { side } = await drill(page, { kind: 'load' })
  const [quick, calculated] = side === 'b' ? [['d8', 'h4'], ['a7', 'a6']] : [['a2', 'a3'], ['a2', 'a4']]
  await board(app, side).tap(...quick)
  await page.locator('#question', { hasText: 'What would you play?' }).waitFor()
  await board(app, side).tap(...calculated)
  await page.locator('#scale button').last().click()
  await page.locator('#compare').click()
  await compared.waitFor({ timeout: 40000 })
  await page.getByRole('button', { name: 'Next position' }).click()
  await page.locator('#ring.live').waitFor()
  assert.equal((await drill(page, { kind: 'load' })).side, side === 'b' ? 'w' : 'b', 'a waiting position starts its clock at once')
  await close()
}

async function importGame({ app, page, profile }, date, clock, from = page.locator('#openImports')) {
  const file = join(profile, 'new.pgn')
  await writeFile(file, `[White "Ada"]\n[Black "Bo"]\n[Date "${date}"]\n[TimeControl "${clock}"]\n\nd4 d5 Qd3 Nc6 Qxh7 Rxh7 0-1\n`)
  await pickFiles(app, [file])
  if (from) await from.click()
  await page.evaluate(() => {
    const form = document.getElementById('importForm')
    form.querySelector('[value=pgn]').click()
    form.elements.player.value = 'Ada'
    form.elements.player.dispatchEvent(new Event('input'))
    form.requestSubmit()
  })
  if (from) await page.getByText('Added 1 game to your library.').waitFor()
}

playthrough('imports', 'an import that finishes during a date drag updates the picker on release', async t => {
  const profile = await mkdtemp(join(profiles, 'afterthought-drag-import-'))
  seedCheckedLibrary(profile)
  const run = await launch(t, profile)
  const { window, page, close } = run
  const read = () => Promise.all(['gamesTotal', 'dates', 'count'].map(id => page.locator('#' + id).innerText()))
  await resize(window, page, [1366, 768])
  await page.locator('#filters').waitFor()
  async function hold(id, date, total, month) {
    const handle = await page.locator('#' + id).boundingBox()
    const plot = await page.locator('#plot').boundingBox()
    await page.mouse.move(handle.x + handle.width / 2, handle.y + 5)
    await page.mouse.down()
    if (month) await page.mouse.move(plot.x + plot.width * month, handle.y + 5, { steps: 5 })
    const before = await read()
    await importGame(run, date, '1800', null)
    await page.locator('#libraryCount', { hasText: total }).waitFor({ state: 'attached' })
    await page.locator('#latestTitle', { hasText: 'Import complete' }).waitFor({ state: 'attached' })
    // The worker answers in order, so this reply follows the picker's own refresh.
    await page.evaluate(() => window.practice.send({ kind: 'facets' }))
    assert.deepEqual(await read(), before, 'The picker holds still during the drag')
    await page.mouse.up()
  }
  assert.deepEqual(await read(), ['2 games', 'Jan 2026 – Jun 2026', '1 game selected'])
  await hold('from', '2026.08.10', '3 games')
  await page.locator('#gamesTotal', { hasText: '3 games' }).waitFor({ timeout: 5000 })
  assert.deepEqual(await read(), ['3 games', 'Mar 2026 – Aug 2026', '2 games selected'])
  assert.deepEqual(await page.locator('#types button').allInnerTexts(), ['Rapid', 'Blitz', 'Classical'])

  // Mar 2025 – Aug 2026 has 18 months, so this keeps March through June 2026.
  await hold('to', '2026.10.10', '4 games', 16 / 18)
  await page.locator('#gamesTotal', { hasText: '4 games' }).waitFor({ timeout: 5000 })
  assert.deepEqual(await read(), ['4 games', 'Mar 2026 – Jun 2026', '1 game selected'])
  assert.equal(await page.locator('#hist i').count(), 20)
  await close()
})

playthrough('practice', 'new games never change the time controls in use', async t => {
  const profile = await mkdtemp(join(profiles, 'afterthought-controls-'))
  const run = await launch(t, profile)
  const { page, close } = run
  const on = async arrived => {
    await page.locator('#library').click()
    await page.getByRole('button', { name: arrived }).waitFor()
    return page.locator('#types [aria-pressed=true]').allInnerTexts()
  }
  await importGame(run, '2026.06.10', '60')
  assert.deepEqual(await on('Bullet'), ['Bullet'])
  await page.locator('#practice').click()
  await importGame(run, '2026.06.11', '300')
  assert.deepEqual(await on('Blitz'), ['Blitz', 'Bullet'])
  await page.getByRole('button', { name: 'Bullet' }).click()
  await importGame(run, '2026.06.12', '600')
  assert.deepEqual(await on('Rapid'), ['Blitz'])
  await close()
})

playthrough('practice', 'restoring all non-bullet speeds leaves new bullet games off by default', async t => {
  const profile = await mkdtemp(join(profiles, 'afterthought-bullet-'))
  const run = await launch(t, profile)
  const { page } = run
  await importGame(run, '2026.06.10', '600')
  await page.locator('#library').click()
  const rapid = page.getByRole('button', { name: 'Rapid' })
  await rapid.click()
  await rapid.click()
  await importGame(run, '2026.06.11', '60')
  await page.locator('#library').click()
  assert.equal(await page.getByRole('button', { name: 'Bullet' }).getAttribute('aria-pressed'), 'false')
  assert.equal(await rapid.getAttribute('aria-pressed'), 'true')
  await run.close()
})

playthrough('review', 'new games reach practice from a review and from the exhausted card', async t => {
  for (const from of ['review', 'card']) {
    const profile = await mkdtemp(join(profiles, 'afterthought-arrivals-'))
    seedCheckedLibrary(profile, practice => {
      const { fen } = practice.claim({ speeds: ['rapid'] })
      practice.attempt({ action: 'start', fen })
      practice.attempt({ action: 'compare', fen, first: null, second: 'a2a4', confidence: 50, note: '' }, '2026-06-10')
    })
    const run = await launch(t, profile)
    const { page, close } = run
    await page.locator('#resume').click()
    if (from === 'review') {
      await importGame(run, '2026.07.10', '600')
      await page.getByRole('button', { name: 'Back to drill' }).click()
      await page.locator('#next').click()
      await page.getByRole('heading', { name: 'Stockfish did not run' }).waitFor()
    } else {
      await page.locator('#next').click()
      await page.getByRole('heading', { name: 'No more mistakes' }).waitFor()
      await importGame(run, '2026.07.10', '600', null)
      await page.locator('#count', { hasText: '2 games selected' }).waitFor()
      assert.ok(await page.locator('#practice').isEnabled())
    }
    await close()
  }
})

// Holds the real reply to one request until `release`.
async function holdReply({ app }, channel, kind) {
  await app.evaluate(({ ipcMain }, [channel, kind]) => {
    const answer = ipcMain._invokeHandlers.get(channel)
    const held = globalThis.heldReplies ??= {}
    const asked = Promise.withResolvers(), released = Promise.withResolvers()
    held[kind] = { asked: asked.promise, release: released.resolve }
    ipcMain.removeHandler(channel)
    ipcMain.handle(channel, async (event, command) => {
      if (command.kind === kind) {
        asked.resolve()
        await released.promise
      }
      return answer(event, command)
    })
  }, [channel, kind])
  return {
    asked: () => app.evaluate((_, kind) => globalThis.heldReplies[kind].asked, kind),
    release: () => app.evaluate((_, kind) => globalThis.heldReplies[kind].release(), kind)
  }
}

// `inert` alone stops neither a key on the document nor a pointer that is held down.
async function openLockedReview(t) {
  const profile = await mkdtemp(join(profiles, 'afterthought-opening-'))
  seedCheckedLibrary(profile, practice => {
    const { fen } = practice.claim({ speeds: ['rapid'] })
    const act = command => practice.attempt({ fen, ...command }, '2026-01-01')
    act({ action: 'start' })
    act({ action: 'compare', first: 'a2a4', second: 'h7g8n', confidence: 75, note: '' })
    act({ action: 'complete', analysis: [
      [400, 'h7g8q h8g8 a2a4'], [-100, 'a2a3 h8h7'], [-120, 'a2a4 h8h7'], [50, 'h7g8n h8g8']
    ].map(([value, line]) => ({ uci: line.split(' ')[0], score: { unit: 'cp', value }, line: line.split(' ') })) })
  })
  const run = await launch(t, profile)
  await resize(run.window, run.page, [1366, 768])
  await run.page.locator('#from').press('Home')
  await run.page.locator('#resume').click()
  await checkWaiting(run.page, 'h7')
  return { ...run, opening: await holdReply(run, 'drill', 'accept') }
}

playthrough('review', 'arrow keys do nothing while the next position opens', async t => {
  const { page, close, opening } = await openLockedReview(t)
  const count = page.locator('#guideCount')
  await page.locator('#rows button').nth(3).click()
  await page.locator('#play').click()
  await page.keyboard.press('End')
  assert.equal(await count.textContent(), '3 / 3')
  await page.locator('#next').click()
  await opening.asked()
  await page.keyboard.press('ArrowLeft')
  assert.equal(await count.textContent(), '3 / 3', 'the old line must not step back')
  await opening.release()
  await page.locator('#ring.live').waitFor()
  await close()
})

playthrough('review', 'a piece held in Analysis cannot be played while the next position opens', async t => {
  const run = await openLockedReview(t)
  const { page, close, opening } = run
  const search = await holdReply(run, 'practice', 'next')
  await page.locator('#next').click()
  await search.asked()
  await page.locator('#openAnalysis').click()
  const box = await page.locator('#surface').boundingBox()
  await page.mouse.move(...squarePoint(box, 'a2', 'w'))
  await page.mouse.down()
  await page.mouse.move(...squarePoint(box, 'a3', 'w'), { steps: 5 })
  assert.equal(await page.locator('.held').count(), 1)
  await search.release()
  await opening.asked()
  await page.mouse.move(...squarePoint(box, 'a4', 'w'), { steps: 5 })
  await page.mouse.up()
  assert.equal(await page.locator('#triedMoves button').count(), 0, 'the old game must not gain a move')
  await opening.release()
  await page.locator('#ring.live').waitFor()
  await close()
})

playthrough('practice', 'a held date slider lets go when a position opens', async t => {
  const profile = await mkdtemp(join(profiles, 'afterthought-opening-'))
  seedCheckedLibrary(profile)
  const run = await launch(t, profile)
  const { window, page, close } = run
  await resize(window, page, [1366, 768])
  await page.locator('#filters').waitFor()
  const opening = await holdReply(run, 'drill', 'sample')
  const dates = () => page.locator('#dates').textContent()
  const [handle, plot] = [await page.locator('#from').boundingBox(), await page.locator('#plot').boundingBox()]
  await page.mouse.move(handle.x + handle.width / 2, handle.y + 5)
  await page.mouse.down()
  await page.locator('#sample').press('Enter')
  await opening.asked()
  await page.mouse.move(plot.x + 5, handle.y + 5, { steps: 5 })
  assert.equal(await dates(), 'Jan 2026 – Jun 2026', 'the dates hold still while the sample opens')
  await opening.release()
  await page.locator('#start').waitFor()
  await page.mouse.move(plot.x + plot.width / 2, handle.y + 5, { steps: 5 })
  assert.equal(await dates(), 'Jan 2026 – Jun 2026', 'the drag must not go on over the sample')
  await page.mouse.up()
  await close()
})

playthrough('practice', 'Clear progress cannot be confirmed while a position opens', async t => {
  const profile = await mkdtemp(join(profiles, 'afterthought-opening-'))
  seedCheckedLibrary(profile)
  const run = await launch(t, profile)
  const { page, close } = run
  await page.locator('#filters').waitFor()
  const search = await holdReply(run, 'practice', 'next')
  const opening = await holdReply(run, 'drill', 'accept')
  await page.locator('#practice').click()
  await search.asked()
  await page.locator('#clearProgress').click()
  await search.release()
  await opening.asked()
  const confirm = await page.locator('#confirmClear').boundingBox()
  await page.mouse.click(confirm.x + confirm.width / 2, confirm.y + confirm.height / 2)
  // The worker answers in order, so a clear would come before this reply.
  await page.evaluate(() => window.practice.send({ kind: 'facets' }))
  assert.equal(query(profile, 'SELECT count(*) claims FROM claimed')[0].claims, 1, 'the offered position must not be cleared')
  await opening.release()
  await page.waitForFunction(() => document.getElementById('start').checkVisibility())
  assert.equal((await drill(page, { kind: 'load' })).kind, 'ready', 'the offered position still opens')
  await page.locator('#confirmClear').click()
  await page.locator('#clearDialog').waitFor({ state: 'hidden' })
  assert.equal((await drill(page, { kind: 'load' })).kind, 'none', 'Clear progress works again once the position is open')
  await close()
})

playthrough('practice', 'clearing a position that opened behind the dialog returns to Choose games', async t => {
  const profile = await mkdtemp(join(profiles, 'afterthought-opening-'))
  seedCheckedLibrary(profile)
  const run = await launch(t, profile)
  const { page, close } = run
  await page.locator('#filters').waitFor()
  const search = await holdReply(run, 'practice', 'next')
  await page.locator('#practice').click()
  await search.asked()
  await page.locator('#clearProgress').click()
  await search.release()
  await page.waitForFunction(() => document.getElementById('start').checkVisibility())
  await page.locator('#confirmClear').click()
  await page.locator('#filters').waitFor()
  assert.ok(await page.locator('#start').isHidden(), 'Start would do nothing without a position')
  assert.ok(await page.locator('#practice').isEnabled())
  await close()
})

playthrough('review', 'a finished comparison waits for a line and follows the player', { timeout: 60000 }, async t => {
  const profile = await mkdtemp(join(profiles, 'afterthought-replay-'))
  seedCheckedLibrary(profile, practice => {
    const { fen } = practice.claim({ speeds: ['rapid'] })
    const act = command => practice.attempt({ fen, ...command }, '2026-01-01')
    act({ action: 'start' })
    act({ action: 'compare', first: 'a2a4', second: 'h7g8n', confidence: 75, note: '' })
    act({ action: 'complete', analysis: [
      [400, 'h7g8q h8g8 a2a4'], [-100, 'a2a3 h8h7'], [-120, 'a2a4 h8h7'], [50, 'h7g8n h8g8']
    ].map(([value, line]) => ({ uci: line.split(' ')[0], score: { unit: 'cp', value }, line: line.split(' ') })) })
  })
  const app = await launch(t, profile)
  const { window, page, close } = app
  const text = id => page.locator('#' + id).innerText()
  const guide = async () => [await text('guideTitle'), await text('guideCount'), (await text('play')).trim()]
  await resize(window, page, [1366, 768])
  await page.getByRole('button', { name: 'Back to drill' }).click()
  await checkWaiting(page, 'h7')
  assert.equal(await text('played'), 'Rapid · Jun 10, 2026 · White')
  assert.deepEqual(await page.locator('#rows .score').allInnerTexts(), ['-1.20', '+0.50', '-1.00', '+4.00'])
  assert.deepEqual(await page.locator('#rows .verdict').allInnerTexts(), ['Mistake', 'Mistake', 'Mistake'])
  assert.equal(await page.locator('#rows small').innerText(), '75%')
  for (const key of ['ArrowRight', 'End', 'ArrowLeft', 'Home']) await page.keyboard.press(key)
  await checkWaiting(page, 'h7')
  await page.getByRole('button', { name: 'Calculated', exact: true }).click()
  assert.equal(await text('snapshotMove'), 'hxg8=N')
  await page.getByRole('button', { name: 'Back to review' }).click()
  await checkWaiting(page, 'h7')
  await shot(page, 'replay-waiting')

  await page.locator('#rows button').first().click()
  assert.deepEqual(await guide(), ['Intuitive line', '1 / 2', 'Pause'])
  await page.locator('#rows button').nth(3).click()
  assert.deepEqual(await guide(), ['Best line', '1 / 3', 'Pause'])
  await page.locator('#openAnalysis').click()
  assert.match(await page.locator('#triedMoves [aria-current=true]').textContent(), /hxg8=Q$/)
  await page.locator('#back').click()
  assert.deepEqual(await guide(), ['Best line', '1 / 3', 'Pause'])
  await page.locator('#play').click()
  assert.deepEqual(await guide(), ['Best line', '1 / 3', 'Resume'])
  await page.locator('#play').click()
  assert.deepEqual(await guide(), ['Best line', '2 / 3', 'Pause'])
  await page.locator('#guideCount', { hasText: '3 / 3' }).waitFor()
  assert.deepEqual(await guide(), ['Best line', '3 / 3', 'Replay'])
  await page.locator('#play').click()
  assert.deepEqual(await guide(), ['Best line', '1 / 3', 'Pause'])
  for (const [key, count, piece] of [
    ['Home', '0 / 3', '[data-square="h7"][data-piece="wp"]'], ['ArrowRight', '1 / 3', '[data-square="g8"][data-piece="wq"]'],
    ['End', '3 / 3', '[data-square="a4"]'], ['ArrowLeft', '2 / 3', '[data-square="g8"][data-piece="br"]']
  ]) {
    await page.keyboard.press(key)
    assert.equal(await text('guideCount'), count)
    await page.locator('.pieces ' + piece).waitFor()
  }
  await page.locator('#rows button').first().click()
  const began = performance.now()
  assert.deepEqual(await guide(), ['Intuitive line', '1 / 2', 'Pause'])
  await page.locator('#guideCount', { hasText: '2 / 2' }).waitFor()
  assert.ok(performance.now() - began > 1000, 'each move stays long enough to follow')
  assert.deepEqual(await guide(), ['Intuitive line', '2 / 2', 'Replay'])
  await shot(page, 'replay-line')
  const { ink, clear } = board(app, 'w')
  await ink('e4')
  assert.equal(await page.locator('#squaresInk .ink').count(), 1)
  await clear('d5')
  assert.equal(await page.locator('#squaresInk .ink').count(), 0)
  await page.getByRole('button', { name: 'Calculated', exact: true }).click()
  assert.deepEqual([await text('snapshotMove'), await text('snapshotDetail')], ['hxg8=N', 'Your calculated move · 75% confidence.'])
  await page.getByRole('button', { name: 'Back to review' }).click()
  assert.deepEqual([await text('guideTitle'), await text('guideCount')], ['Intuitive line', '2 / 2'])
  await close()
})

// A made-up game that always plays the same moves for a seed. It avoids promotions, so two taps make any move.
function madeUpGame(plies, seed) {
  const chess = new Chess()
  while (chess.history().length < plies) {
    const quiet = chess.moves({ verbose: true }).filter(move => !move.promotion && !new Chess(move.after).isGameOver())
    seed = (1664525 * seed + 1013904223) >>> 0
    chess.move(quiet[seed % quiet.length])
  }
  return chess.history()
}
const clockComment = (seconds, tenths) => {
  const [h, m, s] = [seconds / 3600, seconds / 60 % 60, seconds % 60].map(Math.floor)
  return ` {[%clk ${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}${tenths ? '.' + seconds % 10 : ''}]}`
}
const recordedGames = [
  { name: 'white', side: 'w', plies: 30, ply: 11, control: '600', start: '10:00', clock: i => clockComment(Math.max(599 - 21 * i, 30 - i), true) },
  { name: 'black', side: 'b', plies: 70, ply: 12, control: '5400', start: '1:30:00', clock: i => clockComment(5390 - 53 * i, true) },
  { name: 'increment', side: 'w', plies: 24, ply: 9, control: '180+5', start: '3:00', gap: 13, clock: i => clockComment(184 - 3 * i + i % 5) },
  { name: 'untimed', side: 'b', plies: 20, ply: 8, control: '600', start: null, clock: () => '' }
]

// Reads the PGN with chess.js alone, so a mistake in the app's own reader cannot hide.
function readRecorded(pgn, start) {
  const chess = new Chess()
  chess.loadPgn(pgn)
  const comments = new Map(chess.getComments().map(({ fen, comment }) => [fen, comment]))
  const moves = chess.history({ verbose: true })
  const clocks = { w: start, b: start }
  return [{ fen: moves[0].before, clocks: { ...clocks } }, ...moves.map(({ after, color, san, from, to }) => {
    const [, h, m, s] = /%clk (\d+):(\d+):([\d.]+)/.exec(comments.get(after) ?? '') ?? []
    const seconds = Number(h) || Number(m) || s >= 10 ? s?.slice(0, 2) : s
    clocks[color] = !h ? null : Number(h) ? `${h}:${m}:${seconds}` : `${Number(m)}:${seconds}`
    return { fen: after, san, from, to, clocks: { ...clocks } }
  })]
}
const piecesIn = fen => new Chess(fen).board().flat().filter(Boolean).map(({ square, color, type }) => square + color + type).sort()

function seedRecordedGame(profile, { side, plies, ply, control, start, gap, clock, sans = madeUpGame(plies, ply), result = '1/2-1/2', top }) {
  const text = sans.map((san, i) => (i % 2 ? '' : i / 2 + 1 + '. ') + san + (i === gap ? '' : clock(i))
    + (i === ply ? ` (${i % 2 ? i / 2 + .5 + '...' : i / 2 + 1 + '.'} ${san} {[%clk 0:00:01]})` : '')).join(' ')
  const pgn = drawnGame(side, 'https://www.chess.com/game/live/7', '2026.06.10', control, text).replaceAll('1/2-1/2', result)
  const positions = readRecorded(pgn, start)
  const library = openLibrary(join(profile, 'games.sqlite'))
  try {
    library.add('pgn', readGame(pgn, { player: 'Ada', speedLabel: null }))
    const { practice } = library
    const game = practice.pending({})
    const { fen } = positions[ply - 1]
    const lines = new Chess(fen).moves({ verbose: true }).filter(move => !move.promotion).map(({ lan, after }) =>
      ({ uci: lan, line: [lan, ...new Chess(after).moves({ verbose: true }).slice(0, 1).map(move => move.lan)] }))
    const played = positions[ply].from + positions[ply].to
    const [best, other] = lines.filter(({ uci }) => uci !== played).sort((a, b) => (b.uci === top) - (a.uci === top))
    const option = uci => ({ uci, san: '', chance: 0 })
    practice.checkpoint(game, ply, fen, {
      gameId: game.id, ply, side, fen, verdict: 'mistake', loss: 40,
      played: option(played), best: option(best.uci), second: option(other.uci)
    })
    practice.finish(game)
    practice.claim({})
    const act = command => practice.attempt({ fen, ...command }, '2026-01-01')
    act({ action: 'start' })
    act({ action: 'compare', first: other.uci, second: other.uci, confidence: 75, note: '' })
    act({ action: 'complete', analysis: [best, other, lines.find(({ uci }) => uci === played)]
      .map((line, i) => ({ ...line, score: { unit: 'cp', value: 300 - 200 * i } })) })
  } finally { library.close() }
  return positions
}

async function openRecordedGame(t, game) {
  const profile = await mkdtemp(join(profiles, `afterthought-game-${game.name}-`))
  const positions = seedRecordedGame(profile, game)
  const app = await launch(t, profile)
  const { window, page } = app
  await resize(window, page, [1366, 768])
  const shown = () => page.evaluate(() => {
    const time = id => document.getElementById(id).checkVisibility() ? document.getElementById(id).textContent : null
    const { x, y, width, height } = document.getElementById('surface').getBoundingClientRect()
    return {
      pieces: [...document.querySelectorAll('.pieces [data-square]')].map(el => el.dataset.square + el.dataset.piece).sort(),
      clocks: [time('theirClock'), time('yourClock')], box: [x, y, width, height]
    }
  })
  await page.getByRole('button', { name: 'Back to drill' }).click()
  await page.locator('#instruction', { hasText: 'Select a line to play it.' }).waitFor()
  const { box } = await shown()
  const times = ({ w, b }) => game.side === 'w' ? [b, w] : [w, b]
  const moves = page.locator('#gameMoves > tr:not(#tried) button')
  return {
    ...app, positions, shown, moves,
    // Which half-move of the game the list marks as current, or -1 in a tried line.
    current: () => moves.evaluateAll(all => all.findIndex(el => el.getAttribute('aria-current') === 'true')),
    game: () => page.locator('#rows button').nth(2).click(),
    async check(ply, clocks = times(positions[ply].clocks)) {
      assert.deepEqual(await shown(), { pieces: piecesIn(positions[ply].fen), clocks, box }, `${game.name} after ${ply} half-moves`)
    }
  }
}
// The time each move took, from the clock comments alone.
function expectedTimes({ plies, control, gap, clock }) {
  const [base, increment = 0] = control.split('+').map(Number)
  const left = Array.from({ length: plies }, (_, i) => {
    const [, h, m, seconds] = (i !== gap && /(\d+):(\d+):([\d.]+)/.exec(clock(i))) || []
    return h && Math.round(10 * (3600 * h + 60 * m + Number(seconds)))
  })
  return left.map((now, i) => {
    const before = i < 2 ? base * 10 : left[i - 2]
    const spent = before + increment * 10 - now
    if (!(spent >= 0)) return null
    const seconds = Math.floor(spent / 10)
    return seconds >= 60 ? `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
      : seconds < 10 && clock(i).includes('.') ? `${seconds}.${spent % 10}s` : `${seconds}s`
  })
}
const noClocks = [null, null]

for (const recorded of recordedGames) {
  const { name, side, plies, ply } = recorded
  playthrough('review', `Analysis steps through the whole ${name} game with its recorded clocks and times`, { timeout: 60000 }, async t => {
    const app = await openRecordedGame(t, recorded)
    const { page, positions, moves, check, current, close } = app
    const home = ply - 1
    await check(home, noClocks)
    await app.game()
    await check(home)
    assert.equal(await current(), home)
    const columns = await page.locator('#game thead th').allInnerTexts()
    assert.deepEqual(columns.slice(0, 2), side === 'w' ? ['Ada', 'Opponent'] : ['Opponent', 'Ada'])
    assert.deepEqual((await moves.allTextContents()).map(text => text.replace('Practice position', '')),
      ['Starting position', ...positions.slice(1).map(({ san }) => san)])
    assert.deepEqual(await page.getByRole('button', { name: /Practice position/ }).evaluateAll(all => all.map(el => el.textContent)),
      [positions[home].san + 'Practice position'])
    await page.emulateMedia({ forcedColors: 'active' })
    assert.equal(await page.locator('.practiced').evaluate(el => getComputedStyle(el).borderTopStyle), 'solid', 'the mark needs no shadow')
    await page.emulateMedia({ forcedColors: null })
    const wanted = expectedTimes(recorded)
    assert.deepEqual(await page.locator('.time').allTextContents(),
      wanted.flatMap((time, i) => time ? [(i % 2 ? 'Black ' : 'White ') + time] : []))
    if (name !== 'untimed') {
      const [time, row, bars] = await page.evaluate(() => {
        const cells = [...document.querySelectorAll('#gameMoves > tr:nth-child(3) .time')]
        return [cells.map(el => el.getBoundingClientRect().y), document.querySelector('#gameMoves > tr:nth-child(3)').getBoundingClientRect().height,
          [...document.querySelectorAll('.time i')].map(el => parseFloat(el.style.getPropertyValue('--share')))]
      })
      assert.ok(time[0] < time[1] && time[1] - time[0] < row, 'White’s time is above Black’s in one row')
      assert.equal(Math.max(...bars), 100)
    }
    await sleep(300)
    await shot(page, 'game-practice-' + name)
    if (name === 'white') {
      await sleep(plyTime)
      assert.equal(await current(), home, 'the game never plays by itself')
    }
    await page.locator('#stepForward').click()
    await check(ply)
    assert.match(await page.locator('#tempo').innerText(), new RegExp(`^${Math.ceil(ply / 2)}\\.+ `))
    assert.ok((await page.locator('#tempo').innerText()).endsWith(' ' + positions[ply].san), 'the first step is the real move')

    await page.locator('#toStart').click()
    assert.equal(await page.locator('#board .mark').count(), 0)
    assert.equal(await page.locator('#tempo').innerText(), 'Starting position')
    assert.ok(await page.locator('#stepBack').isDisabled())
    for (let at = 0; at <= plies; at++) {
      if (at) await page.keyboard.press('ArrowRight')
      await check(at)
      assert.equal(await current(), at)
      assert.ok(await page.locator('#moves').evaluate(async list => {
        await new Promise(requestAnimationFrame)
        const box = list.getBoundingClientRect()
        const move = list.querySelector('[aria-current=true]').getBoundingClientRect()
        return move.top >= list.querySelector('thead').getBoundingClientRect().bottom && move.bottom <= box.bottom
      }), 'the current move stays in view')
    }
    assert.ok(await page.locator('#stepForward').isDisabled())
    for (let at = plies - 1; at >= 0; at--) {
      await page.locator('#stepBack').click()
      await check(at)
    }
    for (const at of [plies, home, 0]) {
      await moves.nth(at).click()
      await check(at)
    }
    await page.keyboard.press('End')
    await check(plies)

    await page.locator('#back').click()
    await check(home, noClocks)
    for (const row of [0, 1, 3]) {
      await page.locator('#rows button').nth(row).click()
      assert.equal(await page.locator('#guideCount').innerText(), '1 / 2')
      assert.deepEqual((await app.shown()).clocks, noClocks)
    }
    await app.game()
    await check(home)
    await page.locator('#library').click()
    await page.locator('#sample').click()
    await page.locator('#start').waitFor()
    assert.deepEqual((await app.shown()).clocks, noClocks)
    await close()
  })
}

for (const recorded of recordedGames.slice(0, 2)) {
  playthrough('review', `Analysis tries moves, asks Claude and returns to Compare in the ${recorded.name} game`, { timeout: 60000 }, async t => {
    const app = await openRecordedGame(t, recorded)
    const { window, page, positions, moves, check, current, close } = app
    const { stopped } = await installFakeStockfish(app.app)
    const { side, name } = recorded
    const home = recorded.ply - 1
    const click = id => page.locator('#' + id).click()
    const tried = () => page.locator('#triedMoves button').allTextContents()
    const { ink, tap } = board({ page }, side)
    const marks = page.locator('#squaresInk .ink')
    const other = at => new Chess(positions[at].fen).moves({ verbose: true })
      .find(move => !move.promotion && move.san !== positions[at + 1].san && !new Chess(move.after).isGameOver())
    const answer = positions.slice(home + 1, home + 3).map(({ san }) => san)
    answer.push(other(home + 2).san)
    await app.app.evaluate(({ ipcMain }, reply) => {
      ipcMain.removeHandler('coach')
      globalThis.asked = []
      ipcMain.handle('coach', (event, command) => {
        if (command.kind === 'ask') globalThis.asked.push(command)
        return command.kind === 'ask' ? reply : { kind: 'connected' }
      })
    }, { kind: 'answer', answer: 'The rook belongs on the open file, and the pawn can wait.', ply: home, lines: [answer] })
    const asked = async () => {
      const { ply, path, question } = (await app.app.evaluate(() => globalThis.asked)).at(-1)
      return [ply, path, question]
    }

    await page.locator('#rows button').nth(0).click()
    await page.locator('#play').click()
    const first = (await page.locator('#line button').allTextContents()).map(text => text.replace(/^\d+\.+/, ''))
    await click('openAnalysis')
    assert.deepEqual((await tried()).map(text => text.replace(/^\d+\.+/, '')), first, 'the open line comes along')
    assert.equal(await page.locator('#author').innerText(), 'Intuitive line')
    assert.equal(await current(), -1)
    await click('back')
    assert.equal(await page.locator('#guideCount').innerText(), '1 / 2')
    await click('reset')

    await ink('e4')
    await click('openAnalysis')
    await check(home)
    assert.equal(await marks.count(), 1, 'the marks stay with the position')
    await click('stepForward')
    await click('back')
    assert.equal(await marks.count(), 1)
    await click('openAnalysis')

    // The game's next move only advances. Another one starts a line under the move it leaves.
    const real = positions[home + 1]
    await tap(real.from, real.to)
    await check(home + 1)
    assert.deepEqual(await tried(), [])
    assert.ok(await page.locator('#backToGame').isHidden())
    const own = other(home + 1)
    await tap(own.from, own.to)
    assert.deepEqual((await app.shown()).clocks, noClocks)
    assert.equal(await current(), -1)
    assert.ok((await page.locator('#triedMoves [aria-current=true]').innerText()).endsWith(own.san))
    assert.ok(await page.evaluate(ply => {
      const left = [...document.querySelectorAll('#gameMoves > tr:not(#tried) button')][ply]
      return left.closest('tr').nextElementSibling.id === 'tried'
    }, home + 1), 'the line shows under the move it leaves from')
    await checkScores(page, own.after)
    const reply = new Chess(own.after).moves({ verbose: true }).find(move => !move.promotion)
    await tap(reply.from, reply.to)
    assert.equal((await tried()).length, 2)
    for (const size of [[1366, 768], [940, 560]]) {
      await resize(window, page, size)
      await sleep(300)
      await shot(page, `analysis-moves-${name}-${size[0]}`)
    }
    await resize(window, page, [1366, 768])
    await page.keyboard.press('ArrowLeft')
    await page.locator('#triedMoves button').nth(1).click()
    assert.deepEqual((await app.shown()).pieces, piecesIn(reply.after))
    await page.keyboard.press('Home')
    await check(0)
    await page.keyboard.press('End')
    assert.deepEqual((await app.shown()).pieces, piecesIn(reply.after), 'the line stays while stepping')
    await click('backToGame')
    await check(home + 1)
    assert.deepEqual(await tried(), [])
    await tap(own.from, own.to)
    await moves.nth(home + 3).click()
    await check(home + 3)
    assert.deepEqual(await tried(), [], 'a later move of the game leaves the line')

    await click('askTab')
    await click('connect')
    await click('applySettings')
    await page.locator('#message').waitFor()
    await check(home + 3)
    await page.keyboard.press('ArrowLeft')
    await check(home + 2)
    await page.locator('#message').fill('Why?')
    await click('send')
    await page.locator('#backToGame').waitFor()
    assert.deepEqual(await asked(), [home + 2, [], 'Why?'])
    await page.locator('#stepForward:disabled').waitFor()
    assert.deepEqual((await app.shown()).pieces, piecesIn(other(home + 2).after), 'Claude’s line plays from the position he asked about')
    await click('movesTab')
    assert.equal(await page.locator('#author').innerText(), 'Claude’s line')
    assert.equal(await tried().then(list => list.length), 1, 'the moves it shares with the game stay in the game')
    await click('askTab')
    for (const size of [[1366, 768], [940, 560]]) {
      await resize(window, page, size)
      await sleep(300)
      await checkPanel(page)
      await shot(page, `analysis-ask-${name}-${size[0]}`)
    }
    await click('backToGame')
    const about = () => page.locator('#ownMove').innerText()
    assert.ok(await page.locator('#offbook').isHidden())
    await tap(positions[home + 3].from, positions[home + 3].to)
    assert.ok((await about()).endsWith(positions[home + 3].san), 'the game’s own move can be asked about once played')
    const mine = other(home + 3)
    await tap(mine.from, mine.to)
    await click('aboutMove')
    await page.locator('.turn').nth(1).locator('.replayAnswer').waitFor()
    assert.deepEqual((await asked()).slice(0, 2), [home + 3, [mine.san]])
    assert.match((await asked())[2], /^What about \d+\.+ /)
    await click('toEnd')
    const { pieces } = await app.shown()
    await page.locator('#message').fill('And here?')
    await page.locator('.prompt').first().click()
    await page.locator('.turn').nth(2).locator('.replayAnswer').waitFor()
    assert.deepEqual((await asked()).slice(0, 2), [home, []], 'a suggestion is about the practice position')
    await sleep(1000)
    assert.deepEqual((await app.shown()).pieces, pieces)
    await click('send')
    await page.locator('.turn').nth(3).locator('.replayAnswer').waitFor()
    assert.deepEqual(await asked(), [home + 2, answer.slice(2), 'And here?'], 'a draft stays with the position it was written at')

    await page.keyboard.press('Escape')
    await resize(window, page, [1366, 768])
    await check(home, noClocks)
    await resize(window, page, [940, 560])
    await app.game()
    await checkClockRoom(page)
    await page.evaluate(() => document.body.style.setProperty('--preferred', '280px'))
    await click('toStart')
    await checkClockRoom(page)
    await page.evaluate(() => {
      for (const clock of document.querySelectorAll('.clock')) clock.textContent = '19:28:41.123456'
      document.getElementById('turn').textContent = 'Black to move · Check'
    })
    await checkClockRoom(page)
    await page.locator('#library').click()
    await stopped()
    await close()
  })
}

// Nothing in the panel is cut off, and the lower half keeps a usable height.
async function checkPanel(page) {
  const boxes = await page.evaluate(() => Object.fromEntries(['panel', 'back', 'engine', 'engineBox', 'tabs', 'half', 'steps', 'toEnd'].map(id => {
    const { top, bottom, left, right } = document.getElementById(id).getBoundingClientRect()
    return [id, { top, bottom, left, right }]
  })))
  const { panel, half } = boxes
  for (const [id, box] of Object.entries(boxes)) {
    assert.ok(box.top >= panel.top && box.bottom <= panel.bottom && box.left >= panel.left && box.right <= panel.right, `${id} fits in the panel`)
  }
  assert.ok(boxes.engineBox.bottom <= boxes.tabs.top && boxes.tabs.bottom <= half.top && half.bottom <= boxes.steps.top)
  assert.ok(half.bottom - half.top >= 180, `the lower half is ${half.bottom - half.top} px high`)
}

// Streams depths like Stockfish until its limit or `stop`. A test can hold it at a depth.
function fakeStockfish(chessFile) {
  const { Chess } = require(chessFile)
  const { madeUpRanking } = globalThis
  let count = 1, hold = 30, game, search
  function end() {
    if (!search) return
    clearInterval(search.timer)
    console.log('bestmove ' + search.best)
    search = null
  }
  require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const [command, kind, ...rest] = line.split(' ')
    if (command === 'uci') console.log('uciok')
    if (command === 'isready') console.log('readyok')
    if (command === 'quit') process.exit()
    if (command === 'stop') end()
    if (command === 'hold') hold = Number(kind)
    if (line.includes('MultiPV')) count = Number(rest.at(-1))
    if (command === 'position') {
      game = new Chess(kind === 'fen' ? rest.join(' ') : undefined)
      if (kind === 'startpos') for (const move of rest.slice(1)) game.move(move)
    }
    if (command === 'go') {
      const [limit, , ...only] = rest
      let depth = 0
      search = { timer: setInterval(() => {
        if (depth >= hold) return
        depth++
        const ranking = madeUpRanking(Chess, game.fen(), depth, count, only)
        for (const [i, { score, line }] of ranking.entries()) console.log(`info depth ${depth} multipv ${i + 1} score ${score} nodes 1 pv ${line.join(' ')}`)
        search.best = ranking[0].line[0]
        if (depth === Number(limit)) end()
      }, 12) }
    }
  })
}
// Every position and depth gets its own made-up scores from the side to move, so a stale one cannot pass. Depth 20 prefers another move.
function madeUpRanking(Chess, fen, depth, count, only = []) {
  let n = 7 + depth
  for (const c of fen) n = (31 * n + c.charCodeAt(0)) % 100003
  const top = n % 1401 - 700, mate = n % 5 ? 0 : (n % 2 ? 1 : -1) * (n % 9 + 2)
  const moves = new Chess(fen).moves({ verbose: true })
  if (depth >= 20) moves.push(moves.shift())
  const ranked = moves.map(({ lan, after }, i) =>
    ({ lan, after, score: !mate ? `cp ${top - 40 * i}` : mate < 0 ? `mate ${Math.min(-1, mate + i)}` : i ? `cp ${900 - 40 * i}` : `mate ${mate}` }))
  return ranked.filter(({ lan }) => !only.length || only.includes(lan)).slice(0, count).map(({ lan, after, score }) => {
    const [reply] = new Chess(after).moves({ verbose: true })
    return { score, line: reply ? [lan, reply.lan] : [lan] }
  })
}
const barLabel = score => score.startsWith('#') ? 'M' + score.replace(/\D/g, '') : Math.abs(score).toFixed(Math.abs(score) < 9.95 ? 1 : 0)
function whiteScore(score, fen) {
  const [unit, value] = score.split(' ')
  const white = Number(value) * (fen.split(' ')[1] === 'w' ? 1 : -1)
  return unit === 'mate' ? '#' + white : (white > 0 ? '+' : '') + (white / 100).toFixed(2)
}
// What the bar, the depth and the three lines must say together about a position.
function expectedScores(fen, depth) {
  const game = new Chess(fen)
  if (game.isCheckmate()) return { depth: null, bar: game.turn() === 'w' ? '0-1' : '1-0', leader: game.turn() === 'w' ? 'b' : 'w', lines: [] }
  const lines = madeUpRanking(Chess, fen, depth, 3).map(({ score, line }) => {
    const [, turn, , , , number] = fen.split(' ')
    const [first, reply] = replay(fen, line)
    const moves = turn === 'w' ? `${number}. ${first.san}${reply ? ' ' + reply.san : ''}`
      : `${number}... ${first.san}${reply ? ` ${Number(number) + 1}. ${reply.san}` : ''}`
    return [whiteScore(score, fen), moves]
  })
  const [score] = lines[0]
  return { depth, bar: barLabel(score), leader: score.includes('-') ? 'b' : score === '0.00' ? '' : 'w', lines }
}
async function installFakeStockfish(app) {
  await app.evaluate((_, { script, digest }) => {
    const [cp, fs, crypto] = ['child_process', 'fs', 'crypto'].map(name => process.getBuiltinModule('node:' + name))
    const isEngine = file => String(file).endsWith('stockfish-windows-x86-64-universal.exe')
    const { spawn } = cp, { createReadStream } = fs
    globalThis.engines = { started: 0, live: 0, most: 0, claude: 0, broken: false, hold: 30 }
    globalThis.fakes = []
    fs.createReadStream = (file, ...rest) => isEngine(file) && !globalThis.engines.broken ? [] : createReadStream(file, ...rest)
    crypto.createHash = () => ({ update() {}, digest: () => digest })
    cp.spawn = (exe, args, options) => {
      const { engines } = globalThis
      if (!isEngine(exe)) {
        engines.claude++
        return spawn(exe, args, options)
      }
      const child = spawn(process.execPath, ['-e', script], { ...options, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } })
      globalThis.fakes.push(child)
      child.stdin.write(`hold ${engines.hold}\n`)
      engines.started++
      engines.most = Math.max(engines.most, ++engines.live)
      child.once('close', () => { engines.live-- })
      return child
    }
  }, {
    script: `globalThis.madeUpRanking = ${madeUpRanking};(${fakeStockfish})(${JSON.stringify(createRequire(import.meta.url).resolve('chess.js'))})`,
    digest: '45bc8e4969147db9c2eb533810637994619bff0eacc81ccfd9854394901bcbd0'
  })
  const engines = () => app.evaluate(() => globalThis.engines)
  return {
    engines,
    hold: depth => app.evaluate((_, depth) => {
      globalThis.engines.hold = depth
      for (const { stdin } of globalThis.fakes) if (stdin.writable) stdin.write(`hold ${depth}\n`)
    }, depth),
    async stopped() {
      for (const end = performance.now() + 5000; (await engines()).live;) {
        assert.ok(performance.now() < end, 'an engine is still running')
        await sleep(50)
      }
    }
  }
}
const barText = page => page.locator('#evaluationScore').textContent()
async function checkBar(page, text) {
  await page.waitForFunction(text => document.getElementById('evaluationScore').textContent === text, text)
}
const readScores = () => {
  const text = id => document.getElementById(id).textContent
  const depth = /^depth (\d+) · Stockfish 19$/.exec(text('engine'))?.[1]
  return {
    depth: depth ? Number(depth) : null, bar: text('evaluationScore'), leader: document.getElementById('evaluation').dataset.leader,
    lines: [...document.querySelectorAll('#engineLines li')].map(line => [...line.children].map(el => el.textContent))
  }
}
// The first answer for a position must already be right, at whatever depth it has.
async function checkScores(page, fen, { deeper = 0 } = {}) {
  await page.waitForFunction(deeper => {
    const depth = Number(/^depth (\d+)/.exec(document.getElementById('engine').textContent)?.[1] ?? 0)
    return document.getElementById('evaluationScore').textContent !== '…' && depth >= deeper
  }, deeper)
  const seen = await page.evaluate(readScores)
  assert.deepEqual(seen, expectedScores(fen, seen.depth))
  return seen
}

playthrough('review', 'nothing about the evaluation shows until Compare finishes, and the bar never moves the board', { timeout: 60000 }, async t => {
  const app = await launch(t, await mkdtemp(join(profiles, 'afterthought-bar-')))
  const { window, page, close } = app
  const { engines, stopped } = await installFakeStockfish(app.app)
  const bar = page.locator('#evaluation')
  async function hidden(stage) {
    assert.ok(await bar.isHidden(), stage)
    assert.deepEqual([await barText(page), await bar.getAttribute('aria-label') ?? '', await bar.getAttribute('title') ?? ''], ['', '', ''], stage)
    assert.deepEqual(await page.evaluate(() => ['engine', 'engineLines', 'engineNote', 'compared', 'rows'].map(id => document.getElementById(id).textContent)), ['', '', '', '', ''], stage)
    assert.doesNotMatch(JSON.stringify(await drill(page, { kind: 'load' })), /depth|lines|score|rows/, stage)
    assert.match(await page.evaluate(() => window.analysis.send({ kind: 'watch', ply: 0, path: [], depth: 0 }).catch(error => error.message)), /Unavailable/)
    assert.equal((await engines()).started, 0, stage)
  }
  for (const size of [[1366, 768], [940, 528]]) {
    await resize(window, page, size)
    if (size[0] === 1366) await page.locator('#sample').click()
    await page.locator('#start').waitFor()
    const surface = () => page.locator('#surface').boundingBox()
    const before = await surface()
    if (size[0] === 1366) await hidden('ready')
    await page.locator('#start').click()
    await page.locator('#ring').waitFor()
    if (size[0] === 1366) await hidden('timed')
    const { tap } = board({ page }, 'b')
    await tap('f6', 'e4')
    await page.locator('#calculate').waitFor()
    await tap('c5', 'c4')
    await page.locator('#scale button').last().click()
    if (size[0] === 1366) await hidden('rating')
    await page.locator('.stages .step').first().click()
    await page.locator('#returnLive').waitFor()
    if (size[0] === 1366) await hidden('looking back at Intuitive')
    await page.locator('#returnLive').click()
    await page.locator('#compare').click()
    await page.locator('#rows button').nth(3).waitFor()
    await bar.waitFor()
    assert.deepEqual(await surface(), before, 'the board keeps its place and size')
    const [box, board8, rail] = [await bar.boundingBox(), await surface(), await page.locator('#rail').boundingBox()]
    assert.ok(box.x >= rail.x + rail.width && box.x + box.width < board8.x, 'the bar fits between the sidebar and the board')
    assert.deepEqual([box.y, box.height], [board8.y, board8.height])
    assert.ok(Number((await page.locator('#compared').innerText()).replace('depth ', '')) >= 14)
    await shot(page, 'bar-' + size[0])
    await page.locator('#retry').click()
    await page.locator('#start').waitFor()
    assert.ok(await bar.isHidden())
    assert.equal(await barText(page), '')
  }
  await stopped()
  await close()
})

for (const recorded of recordedGames.slice(0, 2)) {
  playthrough('review', `the bar, depth and lines follow every step of the ${recorded.name} game`, { timeout: 60000 }, async t => {
    const app = await openRecordedGame(t, recorded)
    const { page, positions, close } = app
    const { engines, stopped } = await installFakeStockfish(app.app)
    const { side, ply, plies } = recorded
    const home = ply - 1
    const { fen: root } = positions[home]
    const bar = page.locator('#evaluation')
    await checkBar(page, '3.0')
    assert.match(await bar.getAttribute('aria-label'), side === 'w' ? /\+3\.00/ : /-3\.00/)
    const rows = await page.locator('#rows').innerText()
    await page.reload()
    await page.getByRole('button', { name: 'Back to drill' }).click()

    // Records every frame, so a score or line that lingers for even one paint of the next position is caught.
    await page.evaluate(read => {
      const readScores = (0, eval)(read)
      globalThis.frames = new Set()
      function look() {
        const pieces = [...document.querySelectorAll('.pieces [data-square]')].map(el => el.dataset.square + el.dataset.piece).sort().join()
        frames.add(JSON.stringify([pieces, document.getElementById('tempo').textContent, readScores()]))
        requestAnimationFrame(look)
      }
      look()
    }, `(${readScores})`)
    const deep = await checkScores(page, root, { deeper: 15 })
    assert.equal(await page.locator('#compared').innerText(), 'depth 14')
    assert.equal(await page.locator('#rows').innerText(), rows, 'a saved comparison keeps its scores and labels')
    await app.game()
    await page.locator('#toStart').click()
    for (let at = 0; at <= Math.min(plies, ply + 6); at++) {
      if (at) await page.keyboard.press('ArrowRight')
      await checkScores(page, positions[at].fen)
    }
    const { started } = await engines()
    await page.keyboard.press('Home')
    for (let at = 0; at < plies; at++) await page.keyboard.press('ArrowRight')
    await checkScores(page, positions[plies].fen)
    const after = await engines()
    assert.ok(after.started <= started + 1, 'quick stepping does not restart Stockfish at every move')
    assert.equal(after.most, 1)
    await checkScores(page, positions[plies].fen, { deeper: 30 })

    await page.locator('#back').click()
    assert.ok((await page.evaluate(readScores)).depth >= deep.depth, 'returning starts from the deepest result')
    for (const row of [0, 1, 3]) {
      await page.locator('#rows button').nth(row).click()
      const next = new Chess(root)
      for (const move of await page.locator('#line button').evaluateAll(list => list.map(el => el.title.split(' ').at(-1)))) {
        next.move(move)
        await page.locator('#guideCount', { hasText: `${next.history().length} / 2` }).waitFor()
        await checkScores(page, next.fen())
      }
    }
    const right = new Map(positions.map(({ fen, san }, at) => [`${piecesIn(fen).join()} ${san ? `${Math.ceil(at / 2)}${at % 2 ? '.' : '...'} ${san}` : 'Starting position'}`, at]))
    let checked = 0
    for (const [pieces, tempo, seen] of await page.evaluate(() => [...globalThis.frames].map(frame => JSON.parse(frame)))) {
      const at = right.get(`${pieces} ${tempo}`) ?? (pieces === piecesIn(root).join() ? home : null)
      if (at === null || at === home && seen.depth === 14) continue
      checked++
      assert.deepEqual(seen, seen.depth ? expectedScores(positions[at].fen, seen.depth) : { depth: null, bar: '…', leader: '', lines: [] })
    }
    assert.ok(checked > plies)
    assert.equal((await engines()).claude, 0, 'scores never start Claude')

    await app.app.evaluate(() => { globalThis.engines.broken = true })
    await page.locator('#library').click()
    await page.locator('#sample').click()
    await page.locator('#start').waitFor()
    assert.ok(await bar.isHidden())
    await stopped()
    await close()
  })
}

playthrough('review', 'without Stockfish the saved scores stay, and the screen says what it lacks', { timeout: 60000 }, async t => {
  const recorded = recordedGames[0]
  const app = await openRecordedGame(t, recorded)
  const { page, positions, close } = app
  const home = recorded.ply - 1
  await app.game()
  await page.locator('#engine', { hasText: 'depth 14 · Stockfish unavailable' }).waitFor()
  await checkBar(page, '3.0')
  assert.equal(await page.locator('#engineLines li').count(), 1)
  await page.keyboard.press('ArrowRight')
  await checkBar(page, '–')
  assert.match(await page.locator('#evaluation').getAttribute('aria-label'), /No evaluation/)
  assert.equal(await page.locator('#engine').innerText(), 'Stockfish unavailable')
  assert.match(await page.locator('#engineNote').innerText(), /stockfish-windows-x86-64-universal\.exe is beside/)
  await app.check(home + 1)
  await shot(page, 'analysis-no-engine')

  const { stopped } = await installFakeStockfish(app.app)
  await page.keyboard.press('ArrowRight')
  await checkScores(page, positions[home + 2].fen)
  await page.locator('#library').click()
  await stopped()
  await close()
})

playthrough('review', 'Compare keeps improving at one shared depth without moving anything under the player', { timeout: 60000 }, async t => {
  const app = await launch(t, await mkdtemp(join(profiles, 'afterthought-deeper-')))
  const { window, page, close } = app
  const { engines, hold, stopped } = await installFakeStockfish(app.app)
  await resize(window, page, [1366, 768])
  await page.locator('#sample').click()
  await page.locator('#start').click()
  await page.locator('#ring').waitFor()
  const { tap } = board(app, 'b')
  await tap('f6', 'e4')
  await page.locator('#calculate').waitFor()
  await tap('c5', 'c4')
  await page.locator('#scale button').last().click()
  await hold(18)
  // Reads Compare and the bar together in every frame.
  await page.evaluate(() => {
    globalThis.compared = () => {
      const text = selector => [...document.querySelectorAll(selector)].map(el => el.textContent)
      const [depth, bar] = text('#compared, #evaluationScore').sort().reverse()
      return { depth: Number(depth.replace('depth ', '')), bar, moves: text('.replay b'), scores: text('.replay .score'), labels: text('.replay em') }
    }
    globalThis.frames = new Set()
    function look() {
      if (document.querySelector('.replay') && document.getElementById('tempo').textContent === 'Starting position') frames.add(JSON.stringify(compared()))
      requestAnimationFrame(look)
    }
    look()
  })
  await page.locator('#compare').click()
  const compared = () => page.evaluate(() => globalThis.compared())
  const deep = depth => page.waitForFunction(depth => globalThis.compared().depth === depth, depth)
  await deep(18)
  const { root } = await drill(page, { kind: 'load' })

  const rows = page.locator('#rows button')
  await rows.nth(3).click()
  await page.locator('#play').click()
  const line = () => page.locator('#line').innerText()
  const opened = await line()
  const scoring = depth => page.waitForFunction(depth => document.getElementById('engine').textContent.startsWith('depth ' + depth), depth)
  const away = () => page.waitForFunction(() => document.getElementById('tempo').textContent !== 'Starting position')
  await away()
  await scoring(18)
  await hold(30)
  await scoring(30)
  assert.equal((await compared()).depth, 18, 'Compare waits while another position is on the board')
  await hold(19)
  await page.locator('#reset').click()
  await deep(19)
  assert.equal(await line(), opened)
  await page.locator('#play').click()
  await away()
  await scoring(30)
  await hold(30)
  await sleep(400)
  assert.equal((await compared()).depth, 19, 'Compare waits behind a finished position too')
  await hold(19)
  await page.locator('#reset').click()
  await app.app.evaluate(({ ipcMain }) => {
    ipcMain.removeHandler('coach')
    ipcMain.handle('coach', () => ({ kind: 'connected' }))
  })
  for (const id of ['openAnalysis', 'askTab', 'connect', 'applySettings']) await page.locator('#' + id).click()
  const prompts = page.locator('.prompt')
  const asked = () => prompts.allInnerTexts()
  const changed = old => page.waitForFunction(old => [...document.querySelectorAll('.prompt')].map(el => el.innerText).join() !== old, old.join())
  // The list never changes under the keyboard focus or the pointer, and catches up when they leave.
  const first = await asked()
  await page.locator('#message').hover()
  await prompts.first().focus()
  await hold(20)
  await deep(20)
  assert.deepEqual(await asked(), first)
  assert.ok(await prompts.first().evaluate(el => el === document.activeElement))
  await page.locator('#message').focus()
  await changed(first)
  const second = await asked()
  await prompts.first().hover()
  await hold(22)
  await deep(22)
  assert.deepEqual(await asked(), second)
  await page.locator('#message').hover()
  await changed(second)
  await page.locator('#movesTab').click()
  await page.locator('#back').click()
  await rows.nth(3).focus()
  await rows.nth(3).evaluate(el => { window.kept = el })
  // The labels differ here. Without the stop, a slow frame could miss it.
  await hold(22)
  await deep(22)
  await hold(30)
  await deep(30)
  assert.notEqual(await line(), opened, 'at its start, an open line takes the new moves')
  assert.ok(await page.evaluate(() => document.activeElement === window.kept && window.kept.ariaPressed === 'true'), 'the row keeps focus and selection')
  const frames = await page.evaluate(() => [...globalThis.frames].map(frame => JSON.parse(frame)))
  assert.ok(frames[0].depth >= 14)
  for (const { depth, bar, moves, scores } of frames) {
    const ranking = madeUpRanking(Chess, root, depth, 99)
    const wanted = ['f6e4', 'c5c4', 'c5d4', ranking[0].line[0]].map(uci => ranking.find(({ line }) => line[0] === uci))
    assert.deepEqual(scores, wanted.map(({ score }) => whiteScore(score, root)), `every row has its score from depth ${depth}`)
    assert.deepEqual([moves[3], bar], [replay(root, [ranking[0].line[0]])[0].san, barLabel(scores[3])], `Best and the bar agree at depth ${depth}`)
  }
  assert.ok(new Set(frames.map(({ moves }) => moves[3])).size > 1 && new Set(frames.map(({ labels }) => labels.join())).size > 1)
  assert.equal((await engines()).most, 2)

  const final = await compared()
  await page.locator('#openAnalysis').click()
  assert.equal((await page.evaluate(readScores)).depth, 30)
  assert.ok(await page.locator('#noGame').isVisible())
  await tap('a7', 'a5')
  assert.equal(await page.locator('#triedMoves button').count(), 1)
  await sleep(300)
  await shot(page, 'analysis-sample')
  await page.locator('#back').click()
  assert.deepEqual(await compared(), final)
  await page.locator('#library').click()
  await stopped()
  const { started } = await engines()
  await sleep(400)
  assert.equal((await engines()).started, started, 'nothing starts behind another page')
  await page.locator('#resume').click()
  assert.equal((await compared()).depth, 30)
  await close()
})

playthrough('review', 'a long line keeps its scores, its moves and Claude’s answer', { timeout: 60000 }, async t => {
  const sans = madeUpGame(53, 1)
  const app = await openRecordedGame(t, { name: 'long', side: 'w', ply: 3, control: '600', start: '10:00', clock: () => '', sans: sans.slice(0, 4) })
  const { page, close } = app
  const { stopped } = await installFakeStockfish(app.app)
  await app.app.evaluate(({ ipcMain }, line) => {
    ipcMain.removeHandler('coach')
    ipcMain.handle('coach', (event, { kind }) => kind !== 'ask' ? { kind: 'connected' }
      : { kind: 'answer', answer: 'Develop first.', ply: 4, lines: [line] })
  }, sans.slice(4, -1))
  const click = id => page.locator('#' + id).click()
  await app.game()
  await click('askTab')
  await click('connect')
  await click('applySettings')
  await page.locator('#message').fill('And then?')
  await page.locator('#message').press('Enter')
  await page.locator('.replayAnswer').waitFor()
  await page.keyboard.press('End')
  const chess = new Chess()
  for (const san of sans.slice(0, -1)) chess.move(san)
  assert.deepEqual((await app.shown()).pieces, piecesIn(chess.fen()))
  await checkScores(page, chess.fen())
  const { from, to } = chess.move(sans.at(-1))
  await board({ page }, 'w').tap(from, to)
  await page.waitForFunction(count => document.querySelectorAll('#triedMoves button').length === count, 49, { timeout: 5000 })
  assert.deepEqual((await app.shown()).pieces, piecesIn(chess.fen()))
  await checkScores(page, chess.fen())
  await shot(page, 'long-line')
  await page.locator('#library').click()
  await stopped()
  await close()
})

playthrough('review', 'an answer waits while the player holds a promotion', { timeout: 60000 }, async t => {
  const sans = 'a4 b5 axb5 a6 bxa6 Bb7 axb7 Nc6 bxa8=N Nf6 Nc3 e5 Nf3 d5'.split(' ')
  const app = await openRecordedGame(t, { name: 'promotion', side: 'w', ply: 7, control: '600', start: '10:00', clock: () => '', sans })
  const { page, moves, check, current, close } = app
  const { stopped } = await installFakeStockfish(app.app)
  await app.app.evaluate(({ ipcMain }) => {
    ipcMain.removeHandler('coach')
    ipcMain.handle('coach', (event, { kind }) => kind !== 'ask' ? { kind: 'connected' }
      : new Promise(resolve => { globalThis.answer = () => resolve({ kind: 'answer', answer: 'Take the queen.', ply: 8, lines: [['bxa8=Q']] }) }))
  })
  const click = id => page.locator('#' + id).click()
  await app.game()
  await moves.nth(8).click()
  await click('askTab')
  await click('connect')
  await click('applySettings')
  const { tap } = board({ page }, 'w')
  for (const early of [false, true]) {
    if (early) await tap('b7', 'a8')
    await page.locator('#message').fill('What now?')
    await page.locator('#message').press('Enter')
    await page.locator('.pending').waitFor()
    if (!early) await tap('b7', 'a8')
    await page.locator('#promotion').waitFor({ state: early ? 'detached' : 'visible' })
    if (early) await tap('b7', 'a8')
    await app.app.evaluate(() => globalThis.answer())
    await page.locator('.turn').nth(early ? 1 : 0).locator('.replayAnswer').waitFor()
    await sleep(1000)
    await check(8)
    await page.getByRole('button', { name: 'Knight' }).click()
    await check(9)
    assert.equal(await current(), 9)
    await click('stepBack')
  }
  await page.locator('#message').fill('x')
  await page.locator('.prompt').first().click()
  await page.locator('.pending').waitFor()
  await page.locator('#message').press('Backspace')
  await app.app.evaluate(() => globalThis.answer())
  await page.locator('.turn').nth(2).locator('.replayAnswer').waitFor()
  await sleep(1000)
  // Deleting is an edit too, so nothing plays.
  await check(8)
  await page.locator('#library').click()
  await stopped()
  await close()
})

playthrough('review', 'a draw by repetition stays with the moves that made it', { timeout: 60000 }, async t => {
  const shuffle = 'Nf3 Nf6 Ng1 Ng8'.split(' ')
  const app = await openRecordedGame(t, { name: 'repeated', side: 'w', ply: 1, control: '600', start: '10:00', clock: () => '', sans: [...shuffle, ...shuffle] })
  const { page, close } = app
  const { stopped } = await installFakeStockfish(app.app)
  await app.game()
  await page.keyboard.press('End')
  await checkBar(page, '½')
  assert.equal(await page.locator('#engineNote').innerText(), 'Draw')
  assert.equal(await page.locator('#turn').innerText(), 'Draw')
  const { tap } = board({ page }, 'w')
  await tap('g1', 'f3')
  assert.ok(await page.locator('#backToGame').isHidden(), 'a finished game takes no further move')
  await page.keyboard.press('Home')
  const game = new Chess()
  for (const [from, to] of ['g1f3', 'g8f6', 'b1c3', 'b8c6', 'f3g1', 'f6g8', 'c3b1', 'c6b8'].map(move => [move.slice(0, 2), move.slice(2)])) {
    await tap(from, to)
    game.move({ from, to })
  }
  assert.ok(!game.isDraw())
  await checkScores(page, game.fen())
  await page.locator('#backToGame').click()
  await page.keyboard.press('End')
  await checkBar(page, '½')
  await page.emulateMedia({ reducedMotion: 'reduce' })
  assert.equal(await page.locator('#evaluation').evaluate(el => getComputedStyle(el, '::before').transitionDuration), '0s')
  await page.locator('#library').click()
  await page.locator('#sample').click()
  await stopped()
  await close()
})

playthrough('review', 'a suggested line that repeats the real game says it is a draw', { timeout: 60000 }, async t => {
  const sans = 'Nf3 Nf6 Ng1 Ng8 Nf3 Nf6 Ng1 e5 e4'.split(' ')
  const app = await openRecordedGame(t, { name: 'suggested', side: 'b', ply: 8, control: '600', start: '10:00', clock: () => '', sans, top: 'f6g8' })
  const { page, close } = app
  const { stopped } = await installFakeStockfish(app.app)
  await page.locator('#rows button').nth(3).click()
  await page.locator('#line button').first().click()
  await checkBar(page, '½')
  assert.equal(await page.locator('#turn').innerText(), 'Draw')
  await page.locator('#library').click()
  await stopped()
  await close()
})

playthrough('review', 'a practice position that is already a third repetition scores as a draw', { timeout: 60000 }, async t => {
  const shuffle = 'Nf3 Nf6 Ng1 Ng8'.split(' ')
  const app = await openRecordedGame(t, { name: 'third', side: 'w', ply: 9, control: '600', start: '10:00', clock: () => '', sans: [...shuffle, ...shuffle, 'e4', 'e5'] })
  const { page, close } = app
  const { stopped } = await installFakeStockfish(app.app)
  await app.game()
  await checkBar(page, '½')
  await page.waitForFunction(() => document.getElementById('engineNote').textContent === 'Draw')
  // The game went on from here, so the player can still try a move.
  await board({ page }, 'w').tap('d2', 'd4')
  await checkScores(page, 'rnbqkbnr/pppppppp/8/8/3P4/8/PPP1PPPP/RNBQKBNR b KQkq - 0 5')
  await page.locator('#backToGame').click()
  await checkBar(page, '½')
  await page.locator('#library').click()
  await stopped()
  await close()
})

for (const scale of [1, 1.25, 1.5]) {
  playthrough('drill', `the arrow keys resize the board by the same step both ways at ${scale * 100}% scaling`, async t => {
    const { window, page, close } = await launch(t, await mkdtemp(join(profiles, 'afterthought-keys-')), undefined, scale)
    await window.evaluate(window => window.setContentSize(1366, 768))
    await page.waitForFunction(() => innerWidth > 1300)
    await page.locator('#sample').click()
    await page.locator('#start').waitFor()
    const width = async () => Math.round((await page.locator('#surface').boundingBox()).width * scale)
    const press = async key => {
      await page.locator('#grip').press(key)
      return width()
    }
    await page.evaluate(() => document.body.style.setProperty('--preferred', '420px'))
    const before = await width()
    assert.equal(before % 8, 0)
    const smaller = await press('ArrowLeft')
    assert.ok(smaller < before)
    assert.equal(await press('ArrowRight'), before)
    const larger = await press('ArrowRight')
    assert.equal(larger - before, before - smaller)
    await page.reload()
    await page.getByRole('button', { name: 'Back to drill' }).click()
    assert.equal(await width(), larger, 'the size survives reopening')
    await close()
  })
}

for (const scale of [1, 1.25, 1.5]) {
  playthrough('drill', `no line shows between squares at ${scale * 100}% scaling`, { timeout: 60000 }, async t => {
    const app = await launch(t, await mkdtemp(join(profiles, 'afterthought-seams-')), undefined, scale)
    const { window, page, close } = app
    // A window that ends partway through a screen pixel gets its capture resampled, which blurs every edge.
    // At 125%, Windows can round the window up a pixel, so ask again for one less.
    const exact = () => page.waitForFunction(() => innerWidth === 1360 && innerHeight === 768, null, { timeout: 3000 }).then(() => true, () => false)
    for (const less of [0, 1, 2]) {
      await window.evaluate((window, less) => window.setContentSize(1360 - less, 768 - less), less)
      if (await exact()) break
    }
    assert.ok(await exact(), 'the window covers whole screen pixels')
    await page.locator('#sample').click()
    await page.locator('#clockButton').click()
    await page.locator('#times button').first().click()
    await page.locator('#start').click()
    await page.locator('#ring').waitFor()
    await board({ page }, 'b').tap('f6', 'e4')
    await page.locator('#calculate').waitFor()
    await page.evaluate(() => {
      const plain = new CSSStyleSheet()
      plain.replaceSync('#pieces, #board i { visibility: hidden }')
      document.adoptedStyleSheets = [plain]
    })
    // Marks cover a run of squares, because their edges can open a line of their own.
    for (const square of ['a1', 'b1', 'b2', 'c3', 'd3', 'e4', 'e5', 'h8']) await board({ page }, 'b').ink(square)
    const themes = await page.locator('#swatches button').count()
    const lines = []
    for (const [i, size] of [280, 283, 301, 334, 349, 377, 418, 437, 455, 482, 499, 521, 540, 563, 576, 577, 578, 579, 580, 583].entries()) {
      const box = await page.evaluate(async ([size, theme]) => {
        document.body.style.setProperty('--preferred', size + 'px')
        document.querySelectorAll('#swatches button')[theme].click()
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
        const { x, y, width } = document.getElementById('surface').getBoundingClientRect()
        return [x, y, width].map(n => n * devicePixelRatio)
      }, [size, i % themes])
      // A capture can still hold the frame before this size. A real line is in every capture.
      let found
      for (let tries = 0; tries < 5; tries++) {
        found = await window.evaluate(findLines, { box, size })
        if (!found.length) break
        await sleep(100)
      }
      lines.push(...found)
    }
    assert.deepEqual(lines, [])
    await close()
  })
}

// Every pixel near an edge must have the exact color of one of the two squares that meet there.
async function findLines(window, { box: [x, y, width], size }) {
  const image = await window.webContents.capturePage()
  const pixels = image.toBitmap()
  const stride = Math.round(Math.sqrt(pixels.length / 4 * image.getAspectRatio()))
  const square = width / 8
  const lines = []
  for (const down of [true, false]) for (let lane = 0; lane < 8; lane++) for (let edge = 1; edge < 8; edge++) {
    const across = Math.round((down ? x : y) + (lane + .3) * square)
    const along = Math.round((down ? y : x) + edge * square)
    const read = d => pixels.readUInt32LE(4 * (down ? (along + d) * stride + across : across * stride + along + d))
    const [before, after] = [read(-Math.round(square / 3)), read(Math.round(square / 3))]
    const near = [-3, -2, -1, 0, 1, 2, 3].map(read)
    const turn = near.indexOf(after)
    if (before === after || turn < 1 || near.some((color, i) => color !== (i < turn ? before : after))) {
      lines.push([size, down ? 'row' : 'column', lane, edge, near.map(color => color.toString(16)).join(' ')])
    }
  }
  return lines
}

// Every sound in one game: castling on both sides, a quiet promotion, checks and mate that also capture.
const soundGame = [
  ['a4', 'move'], ['b5', 'move'], ['axb5', 'capture'], ['a6', 'move'], ['bxa6', 'capture'], ['Nc6', 'move'], ['a7', 'move'], ['Rb8', 'move'],
  ['a8=Q', 'move'], ['Rxa8', 'capture'], ['Rxa8', 'capture'], ['e5', 'move'], ['e4', 'move'], ['Nf6', 'move'], ['Nf3', 'move'], ['Be7', 'move'],
  ['Bc4', 'move'], ['O-O', 'castle'], ['O-O', 'castle'], ['h5', 'move'], ['Ng5', 'move'], ['Ne8', 'move'], ['Bxf7+', 'check'], ['Kh8', 'move'], ['Qxh5#', 'check']
]

playthrough('review', 'each move in Analysis, a line and an answer plays its own sound once', { timeout: 60000 }, async t => {
  const plies = soundGame.length
  const sounds = soundGame.map(([, sound]) => sound)
  const home = 22
  const app = await openRecordedGame(t, {
    name: 'sounds', side: 'w', plies, ply: home + 1, control: '600', clock: () => '', sans: soundGame.map(([san]) => san), result: '1-0'
  })
  const { page, positions, check, current, close } = app
  const press = key => page.keyboard.press(key)
  const click = id => page.locator('#' + id).click()
  const { expect } = await listen(page)
  await app.game()
  await expect([], 'choosing Game is silent')
  await press('Home')
  await expect([])
  for (const [i, sound] of sounds.entries()) {
    await press('ArrowRight')
    await expect([sound], `${i + 1}. ${positions[i + 1].san}`)
  }
  await checkBar(page, '1-0')
  assert.equal(await page.locator('#engineNote').innerText(), 'Checkmate. White wins')
  await shot(page, 'analysis-mate')
  for (const sound of sounds.slice(-3).reverse()) {
    await click('stepBack')
    await expect([sound], 'stepping back sounds like the move it undoes')
  }
  await click('toStart')
  await expect([], 'a jump is silent')
  await press('ArrowRight')
  await expect(['move'])
  await press('Home')
  await expect([], 'Home is silent from the first move')
  await press('ArrowRight')
  await expect(['move'])
  await click('toStart')
  await expect([])
  await press('End')
  await expect([])
  await press('ArrowLeft')
  await expect(['check'])
  await press('End')
  await expect(['check'], 'End sounds when it plays one move')
  await app.moves.nth(plies - 1).click()
  await expect(['check'], 'the next move in the list slides back one move')
  await app.moves.nth(9).click()
  await expect([])

  await page.evaluate(() => {
    // The clock stands still, so a slow machine cannot stretch the burst.
    const now = performance.now()
    performance.now = () => now
    for (let i = 0; i < 10; i++) document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }))
    delete performance.now
  })
  assert.equal(await current(), 19)
  await expect([sounds[9], 'castle'], 'a burst plays its first and last moves')

  await click('back')
  await expect([], 'going back is silent')
  await page.locator('#rows button').first().click()
  await expect(['capture'], 'a line that plays by itself sounds for its first move')
  await page.locator('#guideCount', { hasText: '2 / 2' }).waitFor()
  await expect(['capture'])

  await holdReplies(app.app, 'coach', {
    connect: { kind: 'connected' }, ask: { kind: 'answer', answer: 'Synthetic.', ply: home, lines: [['Bxf7+', 'Rxf7']] }
  })
  await app.game()
  await click('askTab')
  await click('connect')
  await click('applySettings')
  await page.locator('#message').waitFor()
  await expect([], 'opening Ask Claude is silent')
  const { tap } = board({ page }, 'w')
  await tap('c4', 'f7')
  await expect(['check'], 'a tried move')
  await tap('f8', 'f7')
  await expect(['capture'])
  await press('ArrowLeft')
  await expect(['capture'])
  await press('Home')
  await expect([])
  await press('End')
  await expect([])
  await click('backToGame')
  await expect([])
  await check(home + 1)
  await press('ArrowLeft')
  await expect(['check'])
  await page.locator('#message').fill('Why?')
  await click('send')
  await page.locator('#triedMoves button[aria-current=true]').waitFor({ state: 'attached' })
  await expect(['check', 'capture'], 'the moves in an answer')
  await click('back')
  await expect([], 'going back is silent')
  await app.game()
  await check(home)

  // Shorten only the 30-second wait before the audio stream closes.
  await page.evaluate(() => {
    const { setTimeout } = window
    window.setTimeout = (run, ms, ...args) => setTimeout(run, ms === 30_000 ? 100 : ms, ...args)
  })
  const audio = state => page.waitForFunction(state => window.tap.context.state === state, state)
  await press('ArrowRight')
  await audio('running')
  await audio('suspended')
  await page.evaluate(() => {
    const { resume } = AudioContext.prototype
    AudioContext.prototype.resume = () => new Promise(() => {})
    window.restoreAudio = () => {
      AudioContext.prototype.resume = resume
      return window.tap.context.resume()
    }
  })
  for (let i = 0; i < 2; i++) {
    await press('ArrowRight')
    await sleep(80)
  }
  await sleep(1100)
  const paused = await page.evaluate(() => window.tap.context.currentTime)
  await page.evaluate(() => window.restoreAudio())
  // A real device takes a while to start, so wait on the audio clock.
  await page.waitForFunction(paused => window.tap.context.currentTime > paused + .35, paused)
  assert.ok(await page.evaluate(() => window.loudest(300)) < 1e-4, 'sounds held back by a missing device never play late')
  await press('ArrowLeft')
  await page.waitForFunction(() => window.loudest(300) > .01)
  await close()
})

async function checkHeader(page, name) {
  const boxes = await page.locator('header').evaluate(header => [header, ...header.querySelectorAll(':scope > :not(.lead), .title, #offline, #completed')].filter(el => el.checkVisibility()).map(el => {
    const { left, width } = el.getBoundingClientRect()
    // A squeezed title keeps its narrow box while its text runs on.
    return { id: el.id || el.className, left, right: left + (el.matches('.title') ? Math.max(width, el.scrollWidth) : width) }
  }))
  const [header, ...parts] = boxes
  for (const part of ['mute', 'completed']) assert.ok(parts.some(({ id }) => id === part), `${name} shows ${part}`)
  for (const [i, { id, left, right }] of parts.entries()) {
    assert.ok(right <= header.right && left >= (parts[i - 1]?.right ?? header.left), `${name}: ${id} fits in the header`)
  }
  await shot(page, 'mute-' + name)
}

playthrough('practice', 'the mute button fits, silences everything and is remembered', { timeout: 60000 }, async t => {
  const profile = await mkdtemp(join(profiles, 'afterthought-mute-'))
  const first = await launch(t, profile)
  const { window, page } = first
  const sizes = { laptop: [1366, 768], small: [940, 560] }
  for (const [name, size] of Object.entries(sizes)) {
    await resize(window, page, size)
    await checkHeader(page, name + '-choose')
  }
  await first.app.evaluate(({ ipcMain }) => {
    const open = ipcMain._invokeHandlers.get('drill')
    ipcMain.removeHandler('drill')
    ipcMain.handle('drill', async (event, command) => {
      if (command.kind === 'sample') await new Promise(resolve => { globalThis.finishOpening = resolve })
      return open(event, command)
    })
  })
  await page.locator('#sample').click()
  const reachable = () => page.locator('button').evaluateAll(all => all.filter(el => {
    const { x, y, width, height } = el.getBoundingClientRect()
    return el.contains(document.elementFromPoint(x + width / 2, y + height / 2))
  }).map(el => el.id))
  assert.deepEqual(await reachable(), ['mute'], 'only mute works while a position opens')
  await page.locator('#mute').click()
  await page.locator('#mute').click()
  await first.app.evaluate(() => globalThis.finishOpening())
  await page.locator('#start').waitFor()
  assert.ok((await reachable()).includes('start'))
  const surface = page.locator('#surface')
  await checkHeader(page, 'small-ready')
  const small = await surface.boundingBox()
  const { expect } = await listen(page)
  await page.locator('#clockButton').click()
  await page.locator('#times button').last().click()
  await page.locator('#start').click()
  await page.locator('#ring.live').waitFor()
  assert.deepEqual(await surface.boundingBox(), small)
  await checkHeader(page, 'small-timed')
  await resize(window, page, sizes.laptop)
  await checkHeader(page, 'laptop-timed')
  const { tap } = board({ page }, 'b')
  await tap('f6', 'e4')
  await page.locator('.pieces [data-piece="bn"][data-square="e4"]').waitFor()
  await page.getByRole('button', { name: 'Mute sounds', exact: true }).click()
  assert.ok(await page.locator('#calculate').isHidden(), 'mute works while the timed move lands')
  assert.equal(await page.locator('#mute').getAttribute('title'), 'Unmute sounds')
  await page.locator('#calculate').waitFor()
  await expect(['capture'])
  await checkHeader(page, 'laptop-calculate')
  await resize(window, page, sizes.small)
  await checkHeader(page, 'small-calculate')
  const status = page.locator('#offline')
  await status.evaluate(el => { el.textContent = 'Asking Claude' })
  await checkHeader(page, 'small-asking')
  await tap('c5', 'c4')
  await expect([])
  await page.locator('#change').click()
  const mute = page.locator('#mute')
  assert.equal(await mute.getAttribute('title'), 'Unmute sounds')
  await page.getByRole('button', { name: 'Unmute sounds', exact: true }).click()
  await tap('c5', 'c4')
  await page.waitForFunction(() => window.tap && window.loudest(20) > .01)
  await mute.click()
  await sleep(100)
  assert.ok(await page.evaluate(() => window.loudest(20)) < 1e-4, 'muting stops the sound that is playing')
  await expect(['move'])
  await page.locator('#change').click()
  await mute.click()
  await tap('c5', 'c4')
  await page.waitForFunction(() => window.loudest(20) > .01)
  await page.evaluate(() => window.tap.context.suspend())
  await mute.click()
  await sleep(100)
  const paused = await page.evaluate(() => window.tap.context.currentTime)
  await page.evaluate(() => window.tap.context.resume())
  await page.waitForFunction(paused => window.tap.context.currentTime > paused + .1, paused)
  assert.ok(await page.evaluate(() => window.loudest(100)) < 1e-4, 'a sound muted while the audio clock is stopped never resumes')
  await expect(['move'])
  await first.close()

  const second = await launch(t, profile)
  assert.equal(await second.page.locator('#mute').getAttribute('title'), 'Unmute sounds')
  const later = await listen(second.page)
  await second.page.locator('#sample').click()
  await second.page.locator('#start').click()
  await second.page.locator('#ring.live').waitFor()
  await board(second, 'b').tap('f6', 'e4')
  await second.page.locator('#calculate').waitFor()
  await later.expect([], 'still muted after a restart')
  await second.close()
})

playthrough('review', 'every screen fits the narrowest window of each layout', { timeout: 90000 }, async t => {
  const app = await openRecordedGame(t, recordedGames[1])
  const { window, page, close } = app
  await installFakeStockfish(app.app)
  await page.emulateMedia({ reducedMotion: 'reduce' })
  const squeezed = {}
  async function check(screen) {
    Object.assign(squeezed, await checkFits(app, screen))
    await resize(window, page, [1366, 768])
  }
  await check('Compare')
  await app.game()
  await check('Analysis')
  await page.locator('#askTab').click()
  await check('Ask Claude')
  await page.locator('#library').click()
  await page.locator('#filters').waitFor()
  await check('Choose games')
  await page.locator('#openImports').click()
  await check('Import Games')
  await page.locator('#library').click()
  await page.locator('#sample').click()
  await page.locator('#start').waitFor()
  await check('Intuitive')
  const grip = page.locator('#grip')
  for (let i = 0; i < 40; i++) await grip.press('ArrowLeft')
  assert.equal((await page.locator('#surface').boundingBox()).width, 280)
  await page.locator('#start').click()
  await page.locator('#ring.live').waitFor()
  const { tap } = board(app, 'b')
  await tap('f6', 'e4')
  await page.locator('#calculate').waitFor()
  await check('Calculated')
  await tap('c5', 'c4')
  await page.locator('#scale button').last().click()
  await page.locator('#compare').click()
  await page.locator('#rows button').nth(3).waitFor()
  await check('Compare on the smallest board')
  await page.locator('#openAnalysis').click()
  await check('Analysis on the smallest board')
  assert.deepEqual(squeezed, {})
  await close()
})

async function checkClockRoom(page) {
  const boxes = {}
  for (const id of ['turn', 'tempo', 'theirClock', 'surface', 'yourClock', 'drawingHelp', 'panel']) boxes[id] = await page.locator('#' + id).boundingBox()
  const { theirClock, surface, yourClock } = boxes
  assert.ok(theirClock.y + theirClock.height <= surface.y, 'the opponent is above the board')
  for (const { x, width } of [theirClock, yourClock]) assert.ok(x + width <= surface.x + surface.width + 1, 'no clock leaves the board’s width')
  assert.ok(yourClock.y >= surface.y + surface.height, 'the player is below it')
  const bottom = await page.evaluate(() => innerHeight)
  for (const { y, height } of [yourClock, boxes.drawingHelp]) assert.ok(y + height <= bottom, 'nothing is cut off below the board')
  const names = Object.keys(boxes)
  for (const id of ['theirClock', 'yourClock', 'drawingHelp']) for (const other of names) {
    const [a, b] = [boxes[id], boxes[other]]
    assert.ok(id === other || a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y,
      `${id} overlaps ${other}`)
  }
  await page.getByRole('timer', { name: 'Opponent’s clock' }).waitFor()
  await page.getByRole('timer', { name: 'Your clock' }).waitFor()
}

playthrough('review', 'a drawn arrow waits for release and its head covers the body', { timeout: 60000 }, async t => {
  const profile = await mkdtemp(join(profiles, 'afterthought-arrows-'))
  const { app, window, page, close } = await launch(t, profile)
  await resize(window, page, [1366, 768])
  await page.locator('#sample').click()
  await page.locator('#start').click()
  await page.locator('#ring.live').waitFor()
  const { tap, ink, clear } = board({ page }, 'b')
  await tap('f6', 'e4')
  await page.locator('#calculate').waitFor()
  const clip = await page.locator('#surface').boundingBox()
  const point = square => squarePoint(clip, square)
  // Passing clip to page.screenshot can end a drag, because Chromium then reports the real mouse with no button held.
  const capture = async () => {
    const png = await page.screenshot({ animations: 'disabled' })
    const area = { ...clip, x: Math.round(clip.x), y: Math.round(clip.y) }
    return app.evaluate(({ nativeImage }, [png, area]) =>
      nativeImage.createFromBuffer(Buffer.from(png, 'base64')).crop(area).toPNG().toString('base64'), [png.toString('base64'), area])
  }
  // Chromium sometimes repaints a few scattered edge pixels differently. An arrow or mark changes thousands of values.
  const same = (...pictures) => app.evaluate(({ nativeImage }, pictures) => {
    const [a, b] = pictures.map(png => nativeImage.createFromBuffer(Buffer.from(png, 'base64')).toBitmap())
    return a.length === b.length && a.filter((value, i) => Math.abs(value - b[i]) > 32).length < 500
  }, pictures)
  const press = async (from, to) => {
    await page.mouse.move(...point(from))
    await page.mouse.down({ button: 'right' })
    await page.mouse.move(...point(to), { steps: 3 })
  }
  const release = () => page.mouse.up({ button: 'right' })
  const arrow = async (from, to) => {
    await press(from, to)
    await release()
  }

  const empty = await capture()
  await ink('b7')
  await arrow('g2', 'g5')
  const marked = await capture()
  assert.ok(!await same(marked, empty))
  await press('a2', 'd4')
  assert.ok(await same(marked, await capture()), 'Nothing may change on the board during a drag')
  await release()
  const added = await capture()
  assert.ok(!await same(added, marked), 'The arrow must appear on release')
  await press('a2', 'd4')
  assert.ok(await same(added, await capture()), 'A repeated arrow must stay until release')
  await release()
  assert.ok(await same(marked, await capture()), 'Repeating an arrow must remove it')
  await press('a2', 'd4')
  await page.mouse.move(clip.x - 20, clip.y + 20)
  await release()
  assert.ok(await same(marked, await capture()), 'Letting go off the board must cancel')
  await clear('h5')
  assert.ok(await same(empty, await capture()))

  const near = ['c3', 'c4', 'c5', 'd3', 'd5', 'e3', 'e4', 'e5']
  const knight = ['b3', 'b5', 'c2', 'c6', 'e2', 'e6', 'f3', 'f5']
  const far = ['a1a8', 'a8a1', 'a1h1', 'h1a1', 'a1h8', 'h8a1', 'a8h1', 'h1a8', 'a1b8', 'b8a1', 'a1h2', 'h7a8', 'b1g8', 'h3a6']
  for (const path of [...[...near, ...knight].map(to => 'd4' + to), ...far]) {
    const [from, to] = [path.slice(0, 2), path.slice(2)]
    await arrow(from, to)
    const orange = await app.evaluate(({ nativeImage }, png) => {
      const image = nativeImage.createFromBuffer(Buffer.from(png, 'base64'))
      const pixels = image.toBitmap()
      const { width } = image.getSize()
      const found = []
      for (let i = 0; i < pixels.length; i += 4) {
        if (pixels[i + 2] > 215 && pixels[i] < 95) found.push([i / 4 % width + .5, Math.floor(i / 4 / width) + .5])
      }
      return found
    }, await capture())
    const [start, end] = [point(from), point(to)].map(([x, y]) => [x - clip.x, y - clip.y])
    const [dx, dy] = [end[0] - start[0], end[1] - start[1]]
    // A knight arrow turns after its long leg, so its head follows the short one.
    const leg = !knight.includes(to) ? [dx, dy] : Math.abs(dx) > Math.abs(dy) ? [0, dy] : [dx, 0]
    const [ux, uy] = leg.map(n => n / Math.hypot(...leg))
    const unit = clip.width / 800
    // The tip sits 4 board units before the square's center. The head is 49 long and 52 wide.
    const head = orange.map(([x, y]) => [
      (end[0] - x) * ux + (end[1] - y) * uy - 4 * unit, Math.abs((end[0] - x) * uy - (end[1] - y) * ux)
    ]).filter(([back]) => back < 49 * unit)
    const outside = head.filter(([back, side]) => side > Math.max(back, 0) * 26 / 49 + 1.2)
    assert.equal(outside.length, 0, `${path} paints ${outside.length} pixels outside its head`)
    for (let back = 6; back < 49 * unit; back++) {
      assert.ok(head.some(([b, side]) => Math.abs(b - back) < 1 && side < 1), `${path} has a gap ${back} px behind its tip`)
    }
    await arrow(from, to)
  }
  await close()
})

async function holdReplies(app, channel, replies) {
  await app.evaluate(({ ipcMain }, [channel, replies]) => {
    ipcMain.removeHandler(channel)
    ipcMain.handle(channel, (event, { kind }) => replies?.[kind] ?? new Promise(() => {}))
  }, [channel, replies])
}

const progressScreens = {
  async import(app, half) {
    const run = {
      source: { kind: 'chesscom', username: 'ada' }, state: 'running', units: [],
      imported: 3, skipped: {}, waitUntil: 0, progress: half ? { done: 1, total: 2 } : null
    }
    await holdReplies(app.app, 'imports', { status: { kind: 'library', games: 3, run } })
    await app.page.locator('#openImports').click()
    return 'Import progress'
  },
  async search(app, half) {
    const scan = { kind: 'status', state: 'scanning', games: 10, completed: half ? 5 : 0 }
    await holdReplies(app.app, 'practice', { start: scan, next: scan, facets: {
      kind: 'facets', games: 10, buckets: [{ month: '2026-06', speed: 'rapid', games: 10 }],
      drafts: [], unanalyzed: 0, done: { date: '2026-06-10', count: 0 }
    } })
    await app.page.locator('#openImports').click()
    await app.page.locator('#closeImports').click()
    await app.page.locator('#practice').click()
    return 'Games checked'
  },
  async compare(app) {
    const { page } = app
    await page.locator('#sample').click()
    await page.locator('#start').click()
    await page.locator('#ring').waitFor()
    const { tap } = board(app, 'b')
    await tap('f6', 'e4')
    await page.locator('#calculate').waitFor()
    await tap('c5', 'c4')
    await page.locator('#scale button').last().click()
    await holdReplies(app.app, 'drill')
    await page.locator('#compare').click()
    return 'Comparing your moves'
  }
}

for (const [screen, half] of [['import', true], ['import'], ['search', true], ['search'], ['compare']]) {
  const kind = half ? 'half-full' : 'indeterminate'
  playthrough('review', `the ${kind} ${screen} bar has a name and stays visible in forced colors`, async t => {
    const app = await launch(t, await mkdtemp(join(profiles, 'afterthought-bars-')))
    const { page, window, close } = app
    await resize(window, page, [1366, 768])
    const name = await progressScreens[screen](app, half)
    const bar = page.locator('progress:visible')
    await bar.waitFor()

    // Playwright's role queries ignore inert, so read the tree Chromium gives screen readers.
    const devtools = await page.context().newCDPSession(page)
    const { nodes } = await devtools.send('Accessibility.getFullAXTree')
    const exposed = nodes.filter(node => !node.ignored)
    assert.deepEqual(exposed.filter(node => node.role.value === 'progressbar').map(node => node.name.value), [name])
    if (screen === 'compare') {
      const focusable = exposed.filter(node => node.properties?.some(({ name, value }) => name === 'focusable' && value.value))
      assert.deepEqual(focusable.map(node => node.role.value + ' ' + node.name.value), ['RootWebArea Afterthought', 'button Mute sounds'], 'Every control but mute stays locked')
    }

    for (const colorScheme of ['light', 'dark']) {
      await page.emulateMedia({ forcedColors: 'active', colorScheme })
      await shot(page, `forced-${colorScheme}-${screen}-${kind}`)
      const [surround, edge, filled, empty] = await sampleBar(app, bar)
      assert.ok(contrast(edge, surround) >= 3, `The ${colorScheme} palette shows the whole bar`)
      assert.ok(contrast(filled, empty) >= 3, `The ${colorScheme} palette shows how far the bar has come`)
    }
    await close()
  })
}

playthrough('review', 'the main buttons show their edge, state and focus in forced colors', async t => {
  const app = await launch(t, await mkdtemp(join(profiles, 'afterthought-buttons-')))
  const { page, window, close } = app
  await resize(window, page, [1366, 768])
  await page.locator('#sample').click()
  await checkForcedButton(app, '#start', 'enabled')
  await page.locator('#start').click()
  await page.locator('#ring').waitFor()
  await board(app, 'b').tap('f6', 'e4')
  await page.locator('#calculate').waitFor()
  await checkForcedButton(app, '#compare', 'disabled')
  await board(app, 'b').tap('c5', 'c4')
  await page.locator('#scale button').last().click()
  await checkForcedButton(app, '#compare', 'enabled')
  await page.keyboard.press('Tab')
  await page.locator('#compare').focus()
  await checkForcedButton(app, '#compare', 'focused')
  await close()
})

async function checkForcedButton({ app, page }, selector, state) {
  const box = await page.locator(selector).boundingBox()
  const [x, y, width] = [box.x, box.y, box.width].map(Math.round)
  const clip = { x, y: y - 8, width, height: 16 }
  for (const colorScheme of ['light', 'dark']) {
    await page.emulateMedia({ forcedColors: 'active', colorScheme })
    await shot(page, `forced-${colorScheme}-${selector.slice(1)}-${state}`)
    const png = await page.screenshot({ clip, animations: 'disabled' })
    const across = Array.from({ length: width - 40 }, (_, i) => i + 20)
    const points = [0, 8, 4].flatMap(down => across.map(x => [x, down]))
    const pixels = await samplePixels(app, png, points)
    const drawn = pixels.map(pixel => contrast(pixel, pixels[0]) >= 3)
    const [edge, ring] = [1, 2].map(row => drawn.slice(row * across.length, (row + 1) * across.length))
    const where = `around the ${state} ${selector} in the ${colorScheme} palette`
    assert.ok(edge.includes(true), `An edge shows ${where}`)
    // The light palette's disabled color is too close to its text color to tell them apart.
    assert.equal(edge.includes(false), state === 'disabled', `Only a disabled edge has gaps ${where}`)
    assert.ok(ring.every(shown => shown === (state === 'focused')), `Only a focused button has a ring ${where}`)
  }
  await page.emulateMedia({ forcedColors: null, colorScheme: null })
}

playthrough('review', 'forced colors show what is selected, the date chart, the scale and the board themes', { timeout: 60000 }, async t => {
  const profile = await mkdtemp(join(profiles, 'afterthought-selected-'))
  seedCheckedLibrary(profile)
  const app = await launch(t, profile)
  const { page, window, close } = app
  await resize(window, page, [1366, 768])
  await page.locator('#filters').waitFor()
  await page.locator('#presets button').first().click()
  await checkForcedPairs(app, 'choose', [
    ['#presets [aria-pressed=true]', '#presets [aria-pressed=false]'],
    ['#library', '.stages .step:last-child'],
    ['#hist .selected[style*="100%"]', '#hist i[style*="100%"]:not(.selected)', { x: 0.5, y: 0.5 }],
    ['#hist i[style*="100%"]:not(.selected)', '#hist i[style="height: 0%;"]', { x: 0.03, y: 0.5 }],
    ['#from', '#chart', { x: 0.2, y: 0.5 }, { x: 0, y: 0 }],
    ['.swatch', '.swatch', { x: 0.25, y: 0.25 }, { x: 0.75, y: 0.25 }]
  ])
  await checkForcedHover(app, ['#presets [aria-pressed=true]', '#library'])
  await checkForcedFocus(app, '#presets [aria-pressed=true]')
  await checkForcedFocus(app, '#from')
  await page.locator('#clockButton').click()
  await checkForcedPairs(app, 'clock', [['#times [aria-pressed=true]', '#times [aria-pressed=false]']])
  await page.keyboard.press('Escape')
  await page.locator('#openImports').click()
  await checkForcedPairs(app, 'imports', [['#sources .option:has(:checked)', '#sources .option:not(:has(:checked))']])
  await close()

  const { page: review, close: closeReview, ...recorded } = await openRecordedGame(t, recordedGames[0])
  await review.locator('#rows button').first().click()
  await review.locator('#play').click()
  const line = { ...recorded, page: review }
  await checkForcedPairs(line, 'line', [
    ['#rows [aria-pressed=true]', '#rows [aria-pressed=false]'],
    ['#line [aria-current=true]', '#line [aria-current=false]']
  ])
  await checkForcedHover(line, ['#rows [aria-pressed=true]', '#line [aria-current=true]', '.step[aria-current]'])
  await checkForcedFocus(line, '#rows [aria-pressed=true]')
  await recorded.game()
  await review.locator('#analysis').waitFor()
  await checkForcedHover(line, ['#moves [aria-current=true]'])
  await checkForcedFocus(line, '#moves [aria-current=true]', 1, 5)
  await review.emulateMedia({ forcedColors: 'active', colorScheme: 'dark' })
  const textColor = () => review.locator('#moves [aria-current=true]').evaluate(el => getComputedStyle(el).color)
  const color = await textColor()
  await review.keyboard.press('Home')
  await review.locator('#gameMoves > tr:first-child [aria-current=true]').waitFor()
  await shot(review, 'forced-dark-start-row')
  await review.waitForFunction(color => getComputedStyle(document.querySelector('#moves [aria-current=true]')).color === color, color)
  await closeReview()

  const sample = await launch(t, await mkdtemp(join(profiles, 'afterthought-scale-')))
  await resize(sample.window, sample.page, [1366, 768])
  await sample.page.locator('#sample').click()
  await sample.page.locator('#start').click()
  await sample.page.locator('#ring').waitFor()
  await board(sample, 'b').tap('f6', 'e4')
  await sample.page.locator('#calculate').waitFor()
  await board(sample, 'b').tap('c5', 'c4')
  await sample.page.locator('#scale button').nth(2).click()
  const [dot, rim] = await sample.page.locator('#scale button').first().evaluate(el => [15.5, 11.5].map(y => y / el.offsetHeight))
  await checkForcedPairs(sample, 'scale', [
    ['#scale .past', '#scale .past', { x: 0.5, y: dot }, { x: 0.5, y: 0 }],
    ['#scale button:last-child', '#scale .past', { x: 0.5, y: dot }],
    ['#scale button:last-child', '#scale button:last-child', { x: 0.5, y: rim }, { x: 0.5, y: 0 }]
  ])
  await sample.close()
})

// A hover rule can put its own color under the system's text, so no color may change under the pointer.
// Text smoothing can differ between two captures, so this compares the fill's pixels and every text color.
async function checkForcedHover({ app, page }, selectors) {
  for (const colorScheme of ['light', 'dark']) {
    await page.emulateMedia({ forcedColors: 'active', colorScheme })
    for (const selector of selectors) {
      const item = page.locator(selector).first()
      const read = async () => {
        const fill = await commonColor(app, await item.screenshot({ animations: 'disabled' }))
        const text = await item.evaluate(async el => {
          await Promise.all(el.getAnimations({ subtree: true }).map(animation => animation.finished))
          return [el, ...el.querySelectorAll('*')].map(part => getComputedStyle(part).color)
        })
        return { fill, text }
      }
      await page.mouse.move(0, 0)
      const before = await read()
      await item.hover()
      assert.ok(await item.evaluate(el => el.matches(':hover')), `The pointer is on ${selector}`)
      assert.deepEqual(await read(), before, `${selector} keeps its colors under the pointer in the ${colorScheme} palette`)
    }
  }
  await page.mouse.move(0, 0)
  await page.emulateMedia({ forcedColors: null, colorScheme: null })
}

function commonColor(app, png) {
  return app.evaluate(({ nativeImage }, png) => {
    const pixels = nativeImage.createFromBuffer(Buffer.from(png, 'base64')).toBitmap()
    const counts = new Map()
    for (let i = 0; i < pixels.length; i += 4) {
      const color = [...pixels.subarray(i, i + 3)].reverse().join()
      counts.set(color, (counts.get(color) ?? 0) + 1)
    }
    return [...counts].sort((a, b) => b[1] - a[1])[0][0]
  }, png.toString('base64'))
}

// The ring is 2 pixels wide. `ring` and `beside` are distances down from the element's top edge.
async function checkForcedFocus({ app, page }, selector, ring = -4, beside = -2) {
  await page.keyboard.press('Tab')
  const item = page.locator(selector).first()
  await item.focus()
  const box = await item.boundingBox()
  const points = [ring, beside].map(down => [Math.floor(box.x + box.width / 2), Math.round(box.y) + down])
  for (const colorScheme of ['light', 'dark']) {
    await page.emulateMedia({ forcedColors: 'active', colorScheme })
    const pixels = await samplePixels(app, await page.screenshot({ animations: 'disabled' }), points)
    assert.ok(contrast(...pixels) >= 3, `The focus ring of ${selector} stands out in the ${colorScheme} palette`)
  }
  await page.emulateMedia({ forcedColors: null, colorScheme: null })
}

// Compares one point in each element, given as a share of its size. The default point is beside its text.
async function checkForcedPairs({ app, page }, screen, pairs) {
  const place = async (selector, { x, y } = { x: 0.04, y: 0.5 }) => {
    const box = await page.locator(selector).first().boundingBox()
    return [box.x + x * box.width, box.y + y * box.height].map(Math.floor)
  }
  const points = []
  for (const [shown, other, at, otherAt = at] of pairs) points.push(await place(shown, at), await place(other, otherAt))
  await page.mouse.move(0, 0)
  for (const colorScheme of ['light', 'dark']) {
    await page.emulateMedia({ forcedColors: 'active', colorScheme })
    await shot(page, `forced-${colorScheme}-${screen}`)
    const pixels = await samplePixels(app, await page.screenshot({ animations: 'disabled' }), points)
    for (const [i, [shown, other]] of pairs.entries()) {
      assert.ok(contrast(pixels[2 * i], pixels[2 * i + 1]) >= 1.5, `${shown} differs from ${other} in the ${colorScheme} palette`)
    }
  }
  await page.emulateMedia({ forcedColors: null, colorScheme: null })
}

playthrough('review', 'every board shows its squares and pieces in forced colors', { timeout: 60000 }, async t => {
  const app = await launch(t, await mkdtemp(join(profiles, 'afterthought-forced-')))
  const { page, window, close } = app
  await resize(window, page, [1366, 768])
  await page.locator('#sample').click()
  await page.locator('#clockButton').click()
  await page.locator('#times button').last().click()
  await page.locator('#start').click()
  await page.locator('#ring').waitFor()
  await checkForcedBoard(app, 'timed')
  await board(app, 'b').tap('f6', 'e4')
  await page.locator('#calculate').waitFor()
  await checkForcedBoard(app, 'calculate')
  await close()

  const recorded = await openRecordedGame(t, recordedGames[0])
  await checkForcedBoard(recorded, 'review')
  await recorded.page.locator('#openAnalysis').click()
  await recorded.page.locator('#analysis').waitFor()
  await checkForcedBoard(recorded, 'analysis')
  await recorded.close()
})

// Squares are counted from the top left.
async function checkForcedBoard({ app, page }, screen) {
  const clip = await page.locator('#surface').boundingBox()
  const indexes = selector => page.locator(selector).evaluateAll((all, board) => all.map(el => {
    const { x, y, width, height } = el.getBoundingClientRect()
    const [column, row] = [x + width / 2 - board.x, y + height / 2 - board.y].map(n => Math.floor(8 * n / board.width))
    return 8 * row + column
  }), clip)
  const pieces = await indexes('.pieces [data-square]')
  const marked = await indexes('.mark')
  assert.ok(pieces.length > 2, `The ${screen} screen shows its pieces`)
  for (const colorScheme of ['light', 'dark']) {
    await page.emulateMedia({ forcedColors: 'active', colorScheme })
    await shot(page, `forced-${colorScheme}-board-${screen}`)
    const png = await page.screenshot({ clip, animations: 'disabled' })
    const squares = await app.evaluate(({ nativeImage }, png) => {
      const image = nativeImage.createFromBuffer(Buffer.from(png, 'base64'))
      const pixels = image.toBitmap()
      const { width } = image.getSize()
      const side = width / 8
      const read = (x, y) => [...pixels.subarray(4 * (Math.floor(y) * width + Math.floor(x))).subarray(0, 3)].reverse()
      return Array.from({ length: 64 }, (_, i) => {
        const [left, top] = [i % 8 * side, Math.floor(i / 8) * side]
        const ink = []
        for (let y = 6; y < side - 6; y++) for (let x = 6; x < side - 6; x++) ink.push(read(left + x, top + y))
        // The corner beside the coordinates is always bare.
        return { bare: read(left + side - 4, top + 4), darkest: ink.sort((a, b) => a[0] + a[1] + a[2] - b[0] - b[1] - b[2])[0] }
      })
    }, png.toString('base64'))
    const where = `on the ${screen} screen in the ${colorScheme} palette`
    for (let i = 0; i < 64; i++) {
      // A highlighted square differs from its neighbors in hue more than in contrast.
      if (i % 8 === 7 || marked.includes(i) || marked.includes(i + 1)) continue
      assert.ok(contrast(squares[i].bare, squares[i + 1].bare) >= 1.5, `Squares ${i} and ${i + 1} differ ${where}`)
    }
    // Every piece is edged in black, so its full shape shows where black stands out from the square.
    for (const i of pieces) {
      assert.ok(contrast(squares[i].bare, squares[i].darkest) >= 3, `The piece on square ${i} stands out ${where}`)
    }
  }
  await page.emulateMedia({ forcedColors: null, colorScheme: null })
}

async function sampleBar({ app, page }, bar) {
  const { x, y, width, height } = await bar.boundingBox()
  const clip = { x: Math.round(x), y: Math.round(y) - 4, width: Math.round(width), height: Math.round(height) + 4 }
  // Disabling animations centers the indeterminate highlight.
  const png = await page.screenshot({ clip, animations: 'disabled' })
  const points = [[0.5, 0], [0.9, 4], [0.45, 7], [0.95, 7]].map(([across, down]) => [Math.round(across * clip.width), down])
  return samplePixels(app, png, points)
}

function samplePixels(app, png, points) {
  return app.evaluate(({ nativeImage }, [png, points]) => {
    const image = nativeImage.createFromBuffer(Buffer.from(png, 'base64'))
    const pixels = image.toBitmap()
    return points.map(([x, y]) => [...pixels.subarray(4 * (y * image.getSize().width + x)).subarray(0, 3)].reverse())
  }, [png.toString('base64'), points])
}

function contrast(...colors) {
  const [dark, light] = colors.map(color => {
    const [r, g, b] = color.map(value => value / 255).map(c => c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)
    return 0.2126 * r + 0.7152 * g + 0.0722 * b
  }).sort((a, b) => a - b)
  return (light + 0.05) / (dark + 0.05)
}

playthrough('practice', 'practice supplies unique decisions across shutdown and filter changes', {
  skip: !packagedPath && 'Needs the packaged Windows app, which npm run verify:zip tests on Windows', timeout: 90000
}, async t => {
  const profile = await mkdtemp(join(profiles, 'afterthought-practice-'))
  const file = join(profile, 'positions.pgn')
  const games = [
    ['w', 'chesscom', '1800', 'e4 e5 Nf3 Nc6 Bc4 Bc5 O-O Nf6 d3 d6 Bg5 h6 Bh4 g5 Nxg5 hxg5 Bxg5 Rg8 h4 Nd4 Qh5 Nxh5'],
    ['b', 'lichess', '1800+0', 'd4 Nf6 c4 e6 Nc3 d5 Nf3 Be7 Bg5 O-O e3 b6 Bd3 Bb7 O-O Nbd7 Rc1 c5 Qe2 Rc8 Rfd1 Ne4 Bxe7 Qxe7 cxd5 Qh4 Nxh4'],
    ['wb', 'lichess', '300+2', 'e4 c5 Nf3 d6 d4 cxd4 Nxd4 Nf6 Nc3 a6 Bg5 e6 f4 Be7 Qf3 Qc7 O-O-O Nbd7 g4 b5 Bxf6 Nxf6 g5 Nd7 Qh5 g6 Qh6 Bb7 Qg7 Rf8 Qxh7 Qxc3 bxc3'],
    ['w', 'lichess', '120+0', 'd4 d5 Nf3 Nf6 Bf4 e6 e3 c5 c3 Nc6 Nbd2 Bd6 Bg3 O-O Bd3 b6 Ne5 Bb7 Qh5 Nxh5'],
    ['b', 'chesscom', '600', 'e4 e5 Nf3 Nc6 Bb5 a6 Ba4 Nf6 O-O Be7 Re1 b5 Bb3 d6 c3 O-O h3 Nb8 d4 Nbd7 Nbd2 Bb7 Bc2 Re8 a4 c6 Qe2 Qb6 a5 Qxd4 cxd4'],
    ['wb', 'chesscom', '180', 'Nf3 d5 g3 c5 Bg2 Nc6 O-O e5 d3 Nf6 Nbd2 Be7 e4 d4 Nc4 Qc7 a4 Bg4 h3 Bh5 g4 Bg6 Nh4 O-O-O Nxg6 hxg6 f4 exf4 Bxf4 Qxf4 Rxf4'],
    ['wb', 'chesscom', '300', 'd4 d5 Bh6 Nxh6 Qd3 Bf5 e4 Bxe4 Qxe4 dxe4 Nc3 Qxd4'],
    ['w', 'chesscom', '300', 'Nc3 e6 Nd5'],
    ['b', 'chesscom', '300', 'g3 d5 Nc3 Bh3'],
    ['b', 'chesscom', '300', 'e4 e5 Qh5 Nc6 Qxf7+ Kxf7']
  ]
  const text = games.map(([sides, provider, clock, line], i) => {
    const site = provider === 'lichess' ? 'https://lichess.org/Syn0000' + i : 'https://www.chess.com/game/live/' + (i + 1)
    return drawnGame(sides, site, '2026.01.' + String(i + 1).padStart(2, '0'), clock, line)
  }).join('')
  const pause = () => new Promise(resolve => setTimeout(resolve, 10))
  const send = (page, command) => page.evaluate(command => window.practice.send(command), command)
  const start = (page, filter = {}) => send(page, { kind: 'start', filter })
  async function finish(page, { side }) {
    const { root, moves } = await drill(page, { kind: 'start', seconds: 5 })
    await drill(page, { kind: 'lock', root, uci: null })
    const { rows } = await drill(page, { kind: 'compare', root, uci: moves[0].uci, confidence: 50, note: '' })
    return { fen: root, side, played: rows[2].uci }
  }
  const snapshot = () => query(profile, 'SELECT game_id, ply, outcome FROM practice ORDER BY game_id, ply')
  await writeFile(file, text)
  const initial = await launch(t, profile)
  await pickFiles(initial.app, [file])
  await assert.rejects(start(initial.page, { from: '2024-01-32' }), /Invalid practice request/)
  await initial.page.evaluate(() => window.imports.send({ kind: 'start', source: { kind: 'pgn', player: 'Ada' } }))
  const imported = () => initial.page.evaluate(() => window.imports.send({ kind: 'status' }))
  while ((await imported()).run.state === 'running') await pause()
  assert.equal((await imported()).games, games.length)
  for (const [speed, count] of [['bullet', 1], ['blitz', 6], ['rapid', 2], ['classical', 1]]) {
    assert.equal((await start(initial.page, { speeds: [speed] })).games, count)
  }
  let status = await start(initial.page, { from: '2026-01-01', to: '2026-01-02', speeds: ['rapid'] })
  assert.equal(status.games, 1)
  while (status.state === 'scanning') {
    await pause()
    status = await send(initial.page, { kind: 'next' })
  }
  assert.equal(status.state, 'engine')
  await initial.close()
  if (!external) return

  const boards = []
  await withEngine(t, async () => {
    // Without a high draw, the first pick could be a well-played move, which can stay in the pool. A mistake must come back.
    const first = await launch(t, profile, 'Math.random = () => 0.99')
    const begin = performance.now()
    assert.equal((await start(first.page)).games, games.length)
    let reply
    while ((reply = await send(first.page, { kind: 'next' })).kind !== 'pick') {
      assert.equal(reply.state, 'scanning')
      await pause()
    }
    t.diagnostic(`First pick in ${Math.round(performance.now() - begin)} ms including engine startup`)
    assert.deepEqual(Object.keys(await drill(first.page, { kind: 'accept' })), ['kind', 'side', 'sample'])
    const interrupted = await drill(first.page, { kind: 'start', seconds: 5 })
    assert.equal(interrupted.kind, 'timed')
    assert.ok((await send(first.page, { kind: 'status' })).completed < games.length)
    await first.close()
    assert.deepEqual(query(profile, 'SELECT outcome FROM claimed'), [{ outcome: 'mistake' }])
    const saved = snapshot()
    assert.ok(saved.length > 0)
    const { page, close } = await launch(t, profile)
    const resumed = await drill(page, { kind: 'load' })
    assert.equal(resumed.kind, 'none', 'closing mid-clock leaves no calculation')
    let tick = performance.now()
    let { completed } = await start(page)
    for (;;) {
      const reply = await send(page, { kind: 'next' })
      if (reply.kind === 'pick') boards.push(await finish(page, await drill(page, { kind: 'accept' })))
      const progress = reply.kind === 'pick' ? await send(page, { kind: 'status' }) : reply
      if (progress.completed > completed) {
        const now = performance.now()
        t.diagnostic(`Game ${games.length - completed} after reopening in ${Math.round(now - tick)} ms`)
        tick = now
        completed = progress.completed
      }
      if (progress.state === 'done' && reply.kind !== 'pick') break
      assert.ok(['scanning', 'done'].includes(progress.state))
      await pause()
    }
    assert.notEqual(boards[0].fen, interrupted.root)
    assert.equal(boards.filter(board => board.fen === interrupted.root).length, 1, 'the interrupted mistake returns exactly once')
    assert.equal(completed, games.length)
    await start(page, { speeds: ['rapid', 'classical'] })
    const replies = await page.evaluate(() => Promise.allSettled(Array.from({ length: 4 }, () => window.practice.send({ kind: 'next' }))))
    assert.equal(replies[0].value.kind, 'status')
    for (const reply of replies.slice(1)) assert.match(reply.reason.message, /Unavailable/)
    await close()
    const picks = query(profile, `
      SELECT p.detail FROM claimed c JOIN practice p USING(game_id, ply) ORDER BY c.rowid
    `).map(row => JSON.parse(row.detail))
    assert.deepEqual(boards, picks.map(({ fen, side, played }) => ({ fen, side, played: played.uci })))
    assert.ok(picks.length >= 10, JSON.stringify(picks))
    assert.equal(new Set(picks.map(p => p.fen.split(' ', 4).join(' '))).size, picks.length)
    for (const [index, p] of picks.entries()) {
      const [sides, , , line] = games[p.gameId - 1]
      assert.ok(sides.includes(p.side))
      assert.equal(p.side, p.ply % 2 ? 'w' : 'b')
      assert.equal(p.played.san, line.split(' ')[p.ply - 1])
      assert.ok(!picks.slice(0, index).some(q => p.gameId === q.gameId && Math.abs(q.ply - p.ply) <= 2))
      assert.equal(p.loss, p.best.chance - p.played.chance)
      if (index < 10) t.diagnostic(`Game ${p.gameId}, ply ${p.ply}, ${p.side} ${p.verdict}, ${p.played.san} vs ${p.best.san}, `
        + `${p.best.chance.toFixed(2)}% to ${p.played.chance.toFixed(2)}% (${p.loss.toFixed(2)} points lost)`)
    }
    for (const [gameId, ply] of [[2, 26], [4, 19], [5, 30], [7, 3], [8, 3], [9, 4]]) {
      assert.ok(picks.some(p => p.gameId === gameId && p.ply === ply && p.verdict === 'mistake' && p.loss > 30))
    }
    const order = picks.map(p => p.verdict === 'good' ? 'G' : 'M').join('')
    assert.match(order, /G/)
    t.diagnostic('Claim order ' + order)
    const rows = snapshot()
    for (const reason of ['decided', 'forced', 'sameBand']) {
      const row = rows.find(row => row.outcome === reason)
      assert.ok(row, reason)
      t.diagnostic(`Rejected game ${row.game_id}, ply ${row.ply}, ${reason}`)
    }
    for (const old of saved) assert.ok(rows.some(row => row.game_id === old.game_id && row.ply === old.ply && row.outcome === old.outcome))
  })
})

function fakeClaude() {
  const mode = process.argv[1]
  const model = process.argv[2]
  const write = event => console.log(JSON.stringify(event))
  const input = require('node:readline').createInterface({ input: process.stdin })
  input.on('line', line => {
    const event = JSON.parse(line)
    if (mode === 'slow') return
    if (mode === 'crash') process.exit(1)
    if (event.type === 'control_request') {
      return write({ type: 'control_response', response: { request_id: event.request_id, subtype: 'success', response: {
        subscription_type: mode === 'signedOut' ? null : 'max', rate_limits_available: true,
        rate_limits: mode === 'offline' ? null : {
          seven_day_opus: { utilization: mode === 'opusLimit' ? 100 : 0 },
          five_hour: { utilization: mode === 'limit' ? 100 : 18 }, model_scoped: [],
          extra_usage: mode === 'unknown' ? null : mode === 'off' ? { is_enabled: false } : {
            is_enabled: !['check', 'changed'].includes(mode), credits_ever_enabled: mode !== 'check',
            credits_can_pay: mode === 'credits' ? 'yes' : 'no'
          }
        }
      } } })
    }
    if (mode === 'hang') return
    write({ type: 'system', subtype: 'init', model, apiKeySource: 'none', fast_mode_state: 'off',
      tools: [], mcp_servers: [], skills: [], plugins: [] })
    write({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', isUsingOverage: mode === 'overage' } })
    const result = mode === 'changed' ? 'PLAY --'
      : mode === 'check' && !event.message.content.startsWith('Board results') ? 'PLAY Nxe4 | -- | Kh8 Kh1 Kg8 Kg1 Kh8 Kh1 Kg8 Kg1 | ROOT | c4'
      : mode === 'illegal' ? 'ANSWER Never display this.\nSHOW Nxe4 | e5 e5'
      : mode === 'pass' ? 'ANSWER Never pass.\nSHOW -- Nxc6 Qxc6'
      : mode === 'rank' ? 'ANSWER R8d6 covers the pawn.\nSHOW Rd5 Kh1 Rad8 Rf1 R8d6'
      : mode === 'score' ? 'ANSWER My score is +8.22.\nSHOW c4'
      : 'ANSWER The knight can take the pawn.\nSHOW Nxe4 fxe4 | c4'
    write({ type: 'result', modelUsage: { [model]: {} }, result })
  })
}

playthrough('review', 'Ask checks the plan, keeps chat in the review and cancels Claude on close', async t => {
  const profile = await mkdtemp(join(profiles, 'afterthought-ask-'))
  const store = openStore(join(profile, 'drill.sqlite'))
  store.save({ first: null, second: { uci: 'c5c4' }, confidence: 50, note: 'Private reflection' })
  store.complete(['f6e4', 'c5c4', 'c5d4'].map(uci => ({ uci, line: [uci], score: { unit: 'cp', value: 20 } })))
  store.close()
  const { app, window, page, close } = await launch(t, profile)
  await app.evaluate((_, script) => {
    const cp = process.getBuiltinModule('node:child_process')
    const { spawn } = cp
    const timeout = AbortSignal.timeout
    AbortSignal.timeout = ms => timeout(globalThis.scenario === 'slow' ? 500 : ms)
    globalThis.calls = []
    cp.spawn = (exe, args, options) => {
      if (!exe.endsWith('claude.exe')) return spawn(exe, args, options)
      const mode = globalThis.scenario
      if (mode === 'changed') globalThis.scenario = 'credits'
      const model = args[args.indexOf('--model') + 1]
      const child = mode === 'missing' ? spawn('absent-afterthought-test.exe', [], options)
        : spawn(process.execPath, ['-e', script, mode, model], { ...options, env: { ...options.env, ELECTRON_RUN_AS_NODE: '1' } })
      const call = { args, env: Object.keys(options.env), input: [], stopped: false }
      globalThis.calls.push(call)
      const write = child.stdin.write.bind(child.stdin)
      child.stdin.write = data => {
        call.input.push(JSON.parse(data))
        return write(data)
      }
      child.on('close', () => { call.stopped = true })
      return child
    }
  }, '(' + fakeClaude + ')()')
  const mode = name => app.evaluate((_, name) => { globalThis.scenario = name }, name)
  const calls = () => app.evaluate(() => globalThis.calls)
  const click = id => page.locator('#' + id).click()
  const capture = name => shot(page, 'ask-' + name)
  const send = command => page.evaluate(command => window.coach.send(command), command)
  await assert.rejects(send({ kind: 'connect' }), /Unavailable/)
  await resize(window, page, [1366, 768])
  await click('sample')
  await checkWaiting(page, 'f6')
  const ask = async () => {
    await click('openAnalysis')
    await click('askTab')
  }
  await ask()
  assert.equal(await page.evaluate(() => document.activeElement.id), 'connect')
  await capture('out')
  assert.deepEqual(await calls(), [])
  for (const reason of ['missing', 'signedOut', 'offline', 'limit', 'slow', 'crash']) {
    await mode(reason)
    await click('connect')
    await page.locator('#again').waitFor()
    await capture(reason)
    await click('back')
    await ask()
  }
  await mode('off')
  assert.equal((await send({ kind: 'connect' })).kind, 'connected')
  await mode('unknown')
  assert.equal((await send({ kind: 'connect' })).reason, 'unverified')
  const question = { kind: 'ask', question: 'Why?', model: 'Opus', effort: 'Medium', ply: 0, path: [] }
  await mode('opusLimit')
  assert.equal((await send({ kind: 'connect' })).kind, 'connected')
  assert.equal((await send(question)).reason, 'limit')
  await mode('credits')
  assert.equal((await send(question)).reason, 'credits')
  const checks = (await calls()).flatMap(call => call.input)
  assert.ok(checks.length && checks.every(event => event.type === 'control_request'))
  await click('connect')
  await page.getByText('Turn off usage credits', { exact: true }).waitFor()
  await capture('credits')
  await mode('ok')
  await click('again')
  await page.locator('#settings').waitFor()
  assert.deepEqual(await page.locator('#settings :checked').evaluateAll(list => list.map(x => x.value)), ['Opus', 'Medium'])
  assert.ok(await page.locator('#offline').isHidden())
  await capture('picker')
  await resize(window, page, [940, 560])
  await capture('small')
  await window.evaluate(win => win.webContents.setZoomFactor(1.2))
  await page.locator('#rail').waitFor({ state: 'hidden' })
  await click('leftToggle')
  await page.locator('#rail').waitFor()
  await page.locator('#shade').click({ position: { x: 300, y: 100 } })
  await window.evaluate(win => win.webContents.setZoomFactor(1))
  await resize(window, page, [1366, 768])
  await click('applySettings')
  await page.locator('#message').waitFor()
  assert.ok(await page.locator('#offline').isHidden())
  await capture('ready')
  for (const id of ['toStart', 'stepBack', 'stepForward', 'toEnd']) assert.ok(await page.locator('#' + id).isDisabled())
  await page.keyboard.press('ArrowRight')
  await page.locator('.pieces [data-square="f6"]').waitFor()
  const black = board({ page }, 'b')
  for (let i = 0; i < 2; i++) {
    await black.tap('f6', 'd7')
    await black.tap('e5', 'd3')
    await black.tap('d7', 'f6')
    await black.tap('d3', 'e5')
  }
  assert.equal(await page.locator('#turn').innerText(), 'Draw')
  await click('stepBack')
  await click('stepForward')
  await checkBar(page, '½')
  await click('stepBack')
  await black.tap('d3', 'b4')
  assert.match(await page.locator('#tempo').innerText(), /Nb4$/)
  assert.notEqual(await page.locator('#turn').innerText(), 'Draw')
  await resize(window, page, [940, 560])
  for (const [name, line, from, to, piece] of [
    ['black', 'c5d4 g1h1 d4c3 h1g1 c3c2 g1h1', 'c2', 'd1', 'bn'],
    ['white', 'a7a5 d4d5 a5a4 d5e6 h7h6 e6f7 g8h7', 'f7', 'f8', 'wn']
  ]) {
    await click('backToGame')
    for (const move of line.split(' ')) await black.tap(move.slice(0, 2), move.slice(2))
    const surface = page.locator('#surface')
    const before = await surface.screenshot({ animations: 'disabled' })
    await black.tap(from, to)
    await page.getByRole('group', { name: 'Promote to' }).waitFor()
    await capture('promotion-' + name)
    const open = await surface.screenshot({ animations: 'disabled' })
    const hidden = await app.evaluate(({ nativeImage }, images) => {
      const [a, b] = images.map(png => nativeImage.createFromBuffer(Buffer.from(png, 'base64')).toBitmap())
      // Edges of a piece that just moved can differ slightly between captures.
      return a.length !== b.length || a.some((value, i) => Math.abs(value - b[i]) > 48)
    }, [before, open].map(png => png.toString('base64')))
    assert.ok(!hidden, `The ${name} promotion picker leaves the whole review board visible`)
    await page.getByRole('button', { name: 'Knight' }).click()
    await page.locator(`.pieces [data-square="${to}"][data-piece="${piece}"]`).waitFor()
  }
  await resize(window, page, [1366, 768])
  await click('backToGame')
  await black.tap('f6', 'e4')
  await page.locator('#aboutMove').waitFor()
  await capture('own')
  await mode(external ? 'check' : 'ok')
  await withEngine(t, async () => {
    await click('aboutMove')
    await page.locator('.turn .replayAnswer').first().waitFor()
    await page.locator('#triedMoves button[aria-current=true]').waitFor({ state: 'attached' })
    await page.locator('.pieces [data-piece="wp"][data-square="e4"]').waitFor()
    assert.equal(await page.locator('.replayAnswer').count(), 2)
    if (external) await page.locator('#engine', { hasText: /^depth/ }).waitFor()
    await capture('reply')
    await click('back')
    await checkWaiting(page, 'f6')
    // Windows cannot delete an engine that still runs for the review.
    await page.evaluate(() => window.analysis.send({ kind: 'leave' }))
  })
  const { input, args, env } = (await calls()).at(-1)
  const prompt = JSON.parse(input[1].message.content)
  assert.deepEqual(prompt.path, ['Nxe4'])
  assert.match(prompt.question, /^What about (?!my move).*Nxe4/)
  assert.doesNotMatch(JSON.stringify(input), /Private reflection|confidence|note|username/)
  assert.ok(args.some((arg, i) => arg === '--tools' && args[i + 1] === ''))
  for (const flag of ['--safe-mode', '--no-session-persistence', '--strict-mcp-config', '--disable-slash-commands']) assert.ok(args.includes(flag))
  assert.doesNotMatch(env.join(), /ANTHROPIC|API_KEY|TOKEN/)
  if (external) {
    const results = JSON.parse(input[2].message.content.replace(/^Board results in order\. /, ''))
    assert.equal(results.length, 4)
    assert.equal(results[0].fen, prompt.displayed)
    assert.deepEqual(results[1], { illegal: true })
    assert.deepEqual(results[2], { fen: prompt.root.replace(/2 16$/, '10 20'), score: 'Draw', reply: [] })
    assert.equal(results[3].fen, prompt.root)
    for (const result of [results[0], results[3]]) {
      assert.ok(result.score && result.reply.length)
      replay(result.fen, result.reply)
    }
  }
  await click('openAnalysis')
  assert.equal(await page.locator('.turn').count(), 1)
  await mode('ok')
  await page.locator('#message').fill('What if I wait here?')
  await page.locator('.prompt').first().click()
  await page.locator('.turn').last().locator('.replayAnswer').first().waitFor()
  await sleep(1000)
  assert.equal(await page.locator('#tempo').innerText(), 'Starting position', 'a draft keeps the answer off the board')
  await page.locator('#message').press('Enter')
  await page.locator('.turn').last().locator('.replayAnswer').first().waitFor()
  assert.deepEqual(JSON.parse((await calls()).at(-1).input[1].message.content).path, [])
  await mode('changed')
  assert.equal((await send(question)).reason, 'credits')
  assert.equal((await calls()).at(-2).input.filter(event => event.type === 'user').length, 1)
  assert.deepEqual((await calls()).at(-1).input.map(e => e.type), ['control_request'])
  for (const scenario of ['illegal', 'pass', 'score', 'overage']) {
    await mode(scenario)
    assert.equal((await send(question)).reason, scenario === 'overage' ? 'billing' : 'invalid')
  }
  await mode('rank')
  assert.deepEqual((await send(question)).lines, [['Rd5', 'Kh1', 'Rad8', 'Rf1', 'R8d6']])
  await click('modelEffort')
  await capture('settings')
  await page.locator('[value=Sonnet]').check()
  await page.locator('[value=XHigh]').check()
  await click('applySettings')
  await mode('hang')
  await page.locator('#message').fill('What else?')
  await click('send')
  await page.locator('.pending').waitFor()
  assert.equal(await page.locator('#offline').innerText(), 'Asking Claude')
  await capture('pending')
  await page.keyboard.press('Escape')
  await page.locator('#openAnalysis').waitFor()
  assert.equal(await page.locator('#offline').innerText(), 'Offline')
  await capture('restored')
  const deadline = Date.now() + 3000
  while (!(await calls()).at(-1).stopped && Date.now() < deadline) await page.waitForTimeout(50)
  const last = (await calls()).at(-1)
  assert.ok(last.stopped)
  assert.ok(last.args.includes('claude-sonnet-5-6') && last.args.includes('xhigh'))
  await click('openAnalysis')
  await page.locator('.problem').waitFor()
  await capture('stopped')
  await close()
  const reopened = await launch(t, profile)
  await reopened.page.locator('#sample').click()
  await reopened.page.locator('#openAnalysis').click()
  await reopened.page.locator('#askTab').click()
  await reopened.page.keyboard.type('Why?')
  assert.equal(await reopened.page.locator('#message').inputValue(), 'Why?')
  await reopened.page.locator('#modelEffort').waitFor()
  assert.match(await reopened.page.locator('#modelEffort').innerText(), /Sonnet · XHigh/)
  assert.equal(await reopened.page.locator('.turn').count(), 0)
  await reopened.close()
})
