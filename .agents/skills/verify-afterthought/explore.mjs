import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { appendFile, constants, copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as pause } from 'node:timers/promises'
import { _electron } from 'playwright-core'
import { makeTemp } from '../../../scripts/temp.mjs'

const proof = makeTemp('explore')
const runtime = await mkdtemp(join(proof, 'runtime-'))
Object.assign(process.env, { TEMP: runtime, TMP: runtime })
const profile = join(runtime, 'profile')
const engine = join(runtime, 'stockfish-windows-x86-64-universal.exe')
const input = createInterface({ input: process.stdin, terminal: false })
const commands = input[Symbol.asyncIterator]()
const stop = () => input.close()
process.once('SIGINT', stop)
console.log('Private evidence', proof)

async function log(message) {
  console.log(message)
  await appendFile(join(proof, 'session.txt'), message + '\n')
}

let frame = 0
async function observe(page, action) {
  assert.equal(page.url(), 'afterthought://app/')
  const file = join(proof, String(++frame).padStart(3, '0'))
  await page.screenshot({ path: file + '.png' })
  const snapshot = await page.locator('body').ariaSnapshot()
  await writeFile(file + '.txt', [new Date().toISOString(), action, snapshot].join('\n'))
  console.log(snapshot, '\n' + file + '.png')
}

async function act(app, page, line) {
  const [verb, ...args] = line.split(' ')
  const name = args.join(' ')
  switch (verb) {
    case 'click': return page.getByRole('button', { name, exact: true }).click()
    case 'row':
      if (!['Intuitive', 'Calculated', 'Game', 'Best'].includes(name)) throw Error('Use row Intuitive, Calculated, Game or Best')
      return page.locator('#rows').getByRole('button', { name: new RegExp('^' + name) }).click()
    case 'click-at': {
      const [index, ...label] = args
      if (!/^[1-9]\d*$/.test(index) || !label.length) throw Error('Use click-at <number> <name>')
      return page.getByRole('button', { name: label.join(' '), exact: true }).nth(Number(index) - 1).click()
    }
    case 'scrub': {
      if (args.length !== 2 || !args.every(value => /^(0|25|50|75|100)%$/.test(value))) {
        throw Error('Use scrub <from%> <to%>, for example scrub 100% 0%')
      }
      const scale = page.getByRole('group', { name: 'Confidence in calculated move' })
      const rating = value => scale.getByRole('button', { name: value, exact: true })
      return rating(args[0]).dragTo(rating(args[1]))
    }
    case 'reasoning': return page.locator('summary:visible').click()
    case 'note': return page.getByRole('textbox', { name: 'Reasoning' }).fill(name)
    case 'source': return page.getByRole('radio', { name, exact: true }).check()
    case 'username': return page.getByRole('textbox', { name: /username$/ }).fill(name)
    case 'player': return page.getByRole('textbox', { name: 'Your name in the files' }).fill(name)
    case 'pgn':
      await app.evaluate(({ dialog }, file) => {
        dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] })
      }, name)
      return page.getByRole('button', { name: 'Choose PGN files…' }).click()
    case 'key': return page.keyboard.press(name)
    case 'engine':
      if (name === 'off') return rm(engine, { recursive: true, maxRetries: 8 })
      if (name !== 'on' || !process.env.AFTERTHOUGHT_VERIFY_ENGINE) throw Error('Set AFTERTHOUGHT_VERIFY_ENGINE before launch for engine on')
      return copyFile(process.env.AFTERTHOUGHT_VERIFY_ENGINE, engine, constants.COPYFILE_EXCL)
    case 'tap':
    case 'mark':
    case 'arrow':
    case 'drag': {
      const single = verb === 'tap' || verb === 'mark'
      const button = verb === 'mark' || verb === 'arrow' ? 'right' : 'left'
      if (args.length !== (single ? 1 : 2) || !args.every(s => /^[a-h][1-8]$/.test(s))) {
        throw Error('Use tap/mark <square> or drag/arrow <from> <to>')
      }
      const box = await page.getByRole('group', { name: 'Chessboard' }).boundingBox()
      const white = await page.locator('#surface').getAttribute('data-side') === 'w'
      const flip = index => white ? index : 7 - index
      const point = s => [
        box.x + box.width * (flip('abcdefgh'.indexOf(s[0])) + .5) / 8,
        box.y + box.height * (flip(8 - s[1]) + .5) / 8
      ]
      if (single) return page.mouse.click(...point(args[0]), { button })
      await page.mouse.move(...point(args[0]))
      await page.mouse.down({ button })
      try {
        await page.mouse.move(...point(args[1]), { steps: 6 })
      } finally {
        await page.mouse.up({ button })
      }
      return
    }
    default: throw Error('Choose look, click, click-at, row, scrub, reasoning, note, source, username, player, pgn, key, tap, drag, mark, arrow, engine, reopen or quit')
  }
}

async function session() {
  const app = await _electron.launch({
    executablePath: join(runtime, 'Afterthought.exe'),
    args: ['--user-data-dir=' + profile],
    cwd: runtime,
    chromiumSandbox: true,
    env: Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      !/^(ELECTRON_RUN_AS_NODE|NODE_OPTIONS|AFTERTHOUGHT_)/i.test(key)))
  })
  const child = app.process()
  const exited = once(child, 'close')
  let page
  try {
    await log('Launch PID ' + child.pid)
    page = await app.firstWindow({ timeout: 10000 })
    page.once('close', stop)
    page.setDefaultTimeout(3000)
    await page.waitForURL('afterthought://app/', { waitUntil: 'load' })
    await page.locator('header:not([inert])').waitFor()
    await observe(page, 'open')
    while (true) {
      const { value, done } = await commands.next()
      if (done || page.isClosed()) break
      const action = value.trim()
      if (action === 'quit') break
      if (action === 'reopen') return true
      if (action !== 'look') {
        try {
          await act(app, page, action)
          await pause(350)
        } catch (error) {
          console.error(error.message)
          await log('Action failed at frame ' + (frame + 1))
        }
      }
      await observe(page, action)
    }
  } finally {
    page?.off('close', stop)
    const timeout = setTimeout(() => {
      if (child.exitCode === null) spawnSync('taskkill', ['/pid', String(child.pid), '/t', '/f'])
    }, 10000)
    try {
      if (page && !page.isClosed()) await page.close()
      else if (!page) await app.close()
      assert.deepEqual(await exited, [0, null])
      await log('Window closed, exit 0')
    } finally {
      clearTimeout(timeout)
    }
  }
}

try {
  execFileSync(join(process.env.SystemRoot, 'System32', 'tar.exe'),
    ['-xf', resolve('dist/Afterthought-win32-x64.zip'), '-C', runtime])
  while (await session()) continue
} finally {
  input.close()
  await rm(runtime, { recursive: true, maxRetries: 8 })
  await log('Removed temporary profile and runtime')
}
