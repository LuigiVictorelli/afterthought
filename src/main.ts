import { app, BrowserWindow, dialog, ipcMain, Menu, protocol, screen, session, type IpcMainInvokeEvent } from 'electron'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { Worker } from 'node:worker_threads'
import { createAnalyst } from './analyst'
import { createCoach } from './coach'
import { parseRequest, type Command, type Status } from './import'
import type { Request } from './import-worker'
import { localDate, parsePractice, type Facets, type PracticeReply, type SavedAttempt } from './practice'
import type { AttemptCommand, AttemptReply } from './practice-store'
import { createSession, type Saver } from './session'
import { openStore } from './storage'

const home = 'afterthought://app/'
const engine = join(dirname(process.execPath), 'stockfish-windows-x86-64-universal.exe')
const assets = new Map([
  [home, { file: 'build/index.html', type: 'text/html' }],
  [home + 'style.css', { file: 'src/style.css', type: 'text/css' }],
  [home + 'renderer.js', { file: 'build/renderer.js', type: 'text/javascript' }]
])

app.enableSandbox()
protocol.registerSchemesAsPrivileged([
  { scheme: 'afterthought', privileges: { standard: true, secure: true } }
])

function fromPage(window: BrowserWindow, { sender, senderFrame }: IpcMainInvokeEvent) {
  return sender === window.webContents && senderFrame === window.webContents.mainFrame && senderFrame.url === home
}

function connectLibrary(window: BrowserWindow) {
  type Reply = Status | PracticeReply | AttemptReply | 'lost'
  const file = join(app.getPath('userData'), 'games.sqlite')
  let worker: Worker | null = null
  let lastId = 0
  const waiting = new Map<number, { settle: (reply: Reply) => void; lost: Reply }>()

  function startWorker() {
    const started = new Worker(join(__dirname, 'import-worker.js'), { workerData: {
      file, engine,
      userAgent: `Afterthought/${app.getVersion()} (desktop chess trainer; player-requested game import)`
    } })
    let opened = false
    started.on('message', (message: 'opened' | { id: number; reply: Reply }) => {
      if (message === 'opened') {
        opened = true
        return
      }
      const { id, reply } = message
      waiting.get(id)?.settle(reply)
      waiting.delete(id)
    })
    started.on('error', () => {})
    started.on('exit', () => {
      worker = null
      for (const { settle, lost } of waiting.values()) settle(opened ? lost : null)
      waiting.clear()
    })
    return started
  }
  // A worker that opened the library and then died may have done the work. The caller gets `lost`.
  function ask(message: Request, lost: Reply = null) {
    return new Promise<Reply>(settle => {
      waiting.set(++lastId, { settle, lost })
      worker ??= startWorker()
      worker.postMessage({ id: lastId, ...message })
    })
  }
  async function toCommand(value: unknown): Promise<Command> {
    const request = parseRequest(value)
    if (request.kind !== 'start') return request
    const { source } = request
    if (source.kind !== 'pgn') return { kind: 'start', source }
    const { filePaths } = await dialog.showOpenDialog(window, {
      title: 'Choose PGN files', properties: ['openFile', 'multiSelections'],
      filters: [{ name: 'PGN games', extensions: ['pgn'] }]
    })
    return filePaths.length ? { kind: 'start', source: { ...source, files: filePaths } } : { kind: 'status' }
  }

  ipcMain.handle('imports', async (event, value: unknown) => {
    if (!fromPage(window, event)) throw Error('Unavailable')
    const command = await toCommand(value)
    if (window.isDestroyed()) return
    return await ask({ kind: 'imports', command }) ?? { kind: 'unavailable' }
  })
  app.once('will-quit', event => {
    const active = worker
    if (!active) return
    event.preventDefault()
    const timer = setTimeout(() => void active.terminate(), 5000)
    active.once('exit', () => {
      clearTimeout(timer)
      app.quit()
    })
    active.postMessage({ kind: 'close' })
  })
  return { ask, exists: () => worker !== null || existsSync(file) }
}

function connectDrill(window: BrowserWindow, { ask, exists }: ReturnType<typeof connectLibrary>) {
  const store = openStore(join(app.getPath('userData'), 'drill.sqlite'))
  const analyst = createAnalyst(engine)
  const coach = createCoach(engine, analyst.lines)
  const lifetime = new AbortController()
  const session = createSession(() => performance.timeOrigin + performance.now(), analyst.compare, () => {
    coach.reset()
    analyst.reset()
  })
  const sample: Saver = {
    start: async () => {},
    save: async () => {},
    compare: async choices => {
      store.save(choices)
      return store.load().finished!.played
    },
    complete: async analysis => store.complete(analysis),
    reset: async () => store.reset()
  }
  function sampleState() {
    try {
      const { finished } = store.load()
      return finished ? finished.analysis ? 'review' : 'pending' : 'ready'
    } catch {
      return null
    }
  }
  async function saveAttempt(command: AttemptCommand & { action: 'start' | 'save' | 'complete' }) {
    const reply = await ask({ kind: 'attempt', command })
    if (reply !== 'saved') throw Error('Not saved')
  }
  function savedAttempt(reply: Awaited<ReturnType<typeof ask>>) {
    if (!reply || typeof reply === 'string' || !('fen' in reply)) throw Error('Not saved')
    return reply
  }
  const imported = (fen: string): Saver => ({
    start: () => saveAttempt({ action: 'start', fen }),
    save: (first, { second, confidence, note }) =>
      saveAttempt({ action: 'save', fen, first, second: second?.uci ?? null, confidence, note }),
    compare: async ({ first, second, confidence, note }) => {
      let reply = await ask({
        kind: 'attempt', command: { action: 'compare', fen, first: first?.uci ?? null, second: second.uci, confidence, note }
      }, 'lost')
      // Only the library knows whether a lost Compare was saved, so say nothing until it can be read.
      if (reply === 'lost') do {
        await sleep(500, undefined, { signal: lifetime.signal })
        reply = await ask({ kind: 'attempt', command: { action: 'find', fen } }).catch(() => null)
      } while (!reply)
      const { finished } = savedAttempt(reply)
      if (!finished) throw Error('Not saved')
      return finished.played
    },
    complete: analysis => saveAttempt({ action: 'complete', fen, analysis })
  })

  let selecting = false
  let offered: SavedAttempt | null = null
  let restoring: Promise<unknown> | null = null
  async function restore() {
    if (!exists()) return
    const saved = await ask({ kind: 'attempt', command: { action: 'latest' } }).then(savedAttempt).catch(() => null)
    if (saved) await session.replacePosition(async () => session.show(saved, imported(saved.fen)))
  }

  const leaveDraft = (work: () => Promise<ReturnType<typeof session.view>>) =>
    session.unsaved() ? session.view() : session.replacePosition(work)

  let closing = false
  async function closeWhenSaved() {
    const saved = new AbortController()
    let waiting = true
    async function ask() {
      await sleep(1000)
      if (!waiting) return
      const { response } = await dialog.showMessageBox(window, {
        type: 'warning', title: 'Afterthought', message: 'Your latest change may not be saved yet',
        detail: 'Another program may be using your practice library. Afterthought keeps trying and closes once the change is saved. If you close now, you may lose it.',
        buttons: ['Keep open', 'Close anyway'], defaultId: 0, cancelId: 0, noLink: true, signal: saved.signal
      })
      if (!waiting) return
      waiting = closing = false
      if (response === 1) window.destroy()
    }
    void ask()
    while (waiting && session.unsaved()) if (!await session.save()) await sleep(500)
    if (!waiting) return
    waiting = closing = false
    saved.abort()
    window.close()
  }
  window.on('close', event => {
    const draft = session.unsaved()
    if (!draft && !session.unsaved('review')) return
    event.preventDefault()
    if (closing) return
    closing = true
    if (draft) return void closeWhenSaved()
    analyst.leave()
    void session.saveResult().then(() => window.destroy())
  })

  ipcMain.handle('coach', (event, command: unknown) => {
    if (!fromPage(window, event)) throw Error('Unavailable')
    const review = session.view()
    if (review.kind !== 'review') throw Error('Unavailable')
    return coach.send(review, command)
  })
  ipcMain.handle('analysis', (event, command: unknown) => {
    if (!fromPage(window, event)) throw Error('Unavailable')
    const review = session.review()
    if (!review) throw Error('Unavailable')
    return analyst.send(review, command)
  })
  window.webContents.on('render-process-gone', () => {
    coach.reset()
    analyst.leave()
  })
  ipcMain.handle('drill', async (event, command: unknown) => {
    if (!fromPage(window, event)) throw Error('Unavailable')
    const kind = command && typeof command === 'object' && 'kind' in command ? command.kind : null
    if (kind === 'load') await (restoring ??= restore())
    if (kind === 'accept') return leaveDraft(async () => {
      if (!offered) throw Error('No pending position')
      const pick = offered
      offered = null
      return session.show(pick, imported(pick.fen))
    })
    if (kind === 'sample') return leaveDraft(async () => session.show(store.load(), sample))
    return session.send(command)
  })
  ipcMain.handle('practice', async (event, value: unknown) => {
    if (!fromPage(window, event)) throw Error('Unavailable')
    const command = parsePractice(value)
    const send = async () => {
      const reply = await ask({ kind: 'practice', command }) as PracticeReply | null
      return reply ?? { kind: 'unavailable' as const }
    }
    switch (command.kind) {
      case 'facets': {
        const nothing: Facets = {
          kind: 'facets', games: 0, buckets: [], drafts: [], unanalyzed: 0, done: { date: localDate(), count: 0 }
        }
        const reply = exists() ? await send() : nothing
        return { ...reply, sample: sampleState() }
      }
      case 'next':
      case 'replay':
      case 'unanalyzed':
        if (selecting || !session.canSelect()) throw Error('Unavailable')
        selecting = true
        offered = null
        try {
          // Claiming a position discards one whose first move was never stored.
          if (command.kind !== 'unanalyzed' && session.unsaved() && !await session.save()) {
            return { kind: 'status', state: 'storage', games: 0, completed: 0 }
          }
          const reply = await send()
          if (reply.kind !== 'pick') return reply
          offered = reply.pick
          return { kind: 'pick' }
        } finally {
          selecting = false
        }
      case 'clear':
        if (selecting) throw Error('Unavailable')
        offered = null
        return session.replacePosition(async () => {
          const reply = await send()
          if (reply.kind === 'facets') session.clear()
          return reply
        })
      default: return send()
    }
  })
  window.once('closed', () => {
    coach.reset()
    analyst.reset()
    lifetime.abort()
    store.close()
  })
}

async function openWindow() {
  Menu.setApplicationMenu(null)
  const local = session.defaultSession
  local.setSpellCheckerEnabled(false)
  await local.setProxy({ mode: 'direct' })
  local.setPermissionRequestHandler((_contents, _permission, respond) => respond(false))
  local.setPermissionCheckHandler(() => false)
  local.webRequest.onBeforeRequest(({ url }, respond) => respond({ cancel: !assets.has(url) }))
  local.protocol.handle('afterthought', async request => {
    const asset = assets.get(request.url)
    if (!asset || request.method !== 'GET') return new Response(null, { status: 404 })
    const body = await readFile(join(app.getAppPath(), asset.file), 'utf8')
    return new Response(body, { headers: {
      'Content-Type': asset.type + '; charset=utf-8',
      'Content-Security-Policy': "default-src 'none'; style-src 'self'; script-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      'X-Content-Type-Options': 'nosniff'
    } })
  })

  const { width, height } = screen.getPrimaryDisplay().workAreaSize
  const window = new BrowserWindow({
    show: false, enableLargerThanScreen: true,
    width: Math.min(width, 1440), height: Math.min(height, 930),
    minWidth: Math.min(width, 940), minHeight: Math.min(height, 560),
    backgroundColor: '#141414',
    webPreferences: {
      sandbox: true, contextIsolation: true, nodeIntegration: false, spellcheck: false,
      preload: join(__dirname, 'preload.js')
    }
  })
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-navigate', event => event.preventDefault())
  connectDrill(window, connectLibrary(window))
  await window.loadURL(home)
  window.show()
}

if (app.requestSingleInstanceLock()) {
  app.on('second-instance', () => {
    const [window] = BrowserWindow.getAllWindows()
    if (window?.isMinimized()) window.restore()
    window?.focus()
  })
  app.whenReady().then(openWindow).catch(() => app.exit(1))
} else app.quit()
