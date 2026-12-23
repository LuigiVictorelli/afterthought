import { app, BrowserWindow, dialog, ipcMain, Menu, protocol, screen, session, type IpcMainInvokeEvent } from 'electron'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { Worker } from 'node:worker_threads'
import { advance, present } from './drill'
import { analyze } from './engine'
import { parseRequest, type Command, type Status } from './import'
import { game, moves, root } from './position'
import { openStore } from './storage'

const home = 'afterthought://app/'
const assets = new Map([
  [home, { file: 'src/index.html', type: 'text/html' }],
  [home + 'style.css', { file: 'src/style.css', type: 'text/css' }],
  [home + 'renderer.js', { file: 'build/renderer.js', type: 'text/javascript' }],
  [home + 'pieces.svg', { file: 'build/pieces.svg', type: 'image/svg+xml' }]
])

function localAsset(url: string) {
  return assets.get(url.replace(/#.*$/, ''))
}

app.enableSandbox()
protocol.registerSchemesAsPrivileged([
  { scheme: 'afterthought', privileges: { standard: true, secure: true } }
])

function fromPage(window: BrowserWindow, { sender, senderFrame }: IpcMainInvokeEvent) {
  return sender === window.webContents && senderFrame === window.webContents.mainFrame && senderFrame.url === home
}

function connectDrill(window: BrowserWindow) {
  const engine = join(dirname(process.execPath), 'stockfish-windows-x86-64-universal.exe')
  const store = openStore(join(app.getPath('userData'), 'drill.sqlite'))
  let state = store.load()
  const lifetime = new AbortController()
  let analyzing = false
  window.once('closed', () => {
    lifetime.abort()
    ipcMain.removeHandler('drill')
    store.close()
  })

  ipcMain.handle('drill', async (event, command: unknown) => {
    if (!fromPage(window, event) || analyzing) throw Error('Unavailable')
    if (command && typeof command === 'object' && 'kind' in command && command.kind === 'load') {
      return present(state, root, moves, game)
    }
    const next = advance(state, command, performance.timeOrigin + performance.now(), moves)
    if (next.kind === 'pending') {
      if (state.kind === 'calculate') {
        try {
          store.save(next.choices)
        } catch {
          return { kind: 'writeFailed' }
        }
      }
      state = next
      analyzing = true
      const result = await analyze(engine, next.choices, lifetime.signal).catch(() => null)
      analyzing = false
      if (lifetime.signal.aborted) return
      if (result) {
        try {
          store.complete(result)
        } catch {
          return { ...present(next, root, moves, game), storageError: true }
        }
        state = { kind: 'review', result }
      }
    } else {
      if (next.kind === 'ready') {
        try {
          store.reset()
        } catch {
          return { kind: 'writeFailed' }
        }
      }
      state = next
    }
    return present(state, root, moves, game)
  })
}

function connectImports(window: BrowserWindow) {
  let worker: Worker | null = null
  let lastId = 0
  const waiting = new Map<number, (status: Status | null) => void>()

  function startWorker() {
    const started = new Worker(join(__dirname, 'import-worker.js'), { workerData: {
      file: join(app.getPath('userData'), 'games.sqlite'),
      userAgent: `Afterthought/${app.getVersion()} (desktop chess trainer; player-requested game import)`
    } })
    started.on('message', ({ id, status }: { id: number; status: Status | null }) => {
      waiting.get(id)?.(status)
      waiting.delete(id)
    })
    started.on('error', () => {})
    started.on('exit', () => {
      worker = null
      for (const settle of waiting.values()) settle(null)
      waiting.clear()
    })
    return started
  }
  function ask(command: Command) {
    return new Promise<Status | null>(resolve => {
      waiting.set(++lastId, resolve)
      worker ??= startWorker()
      worker.postMessage({ id: lastId, command })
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
    return filePaths.length ? { kind: 'start', source: { kind: 'pgn', files: filePaths } } : { kind: 'status' }
  }

  ipcMain.handle('imports', async (event, value: unknown) => {
    if (!fromPage(window, event)) throw Error('Unavailable')
    const command = await toCommand(value)
    if (window.isDestroyed()) return
    return await ask(command) ?? { kind: 'unavailable' }
  })
  window.once('closed', () => {
    ipcMain.removeHandler('imports')
    void worker?.terminate()
  })
}

async function openWindow() {
  Menu.setApplicationMenu(null)
  const local = session.defaultSession
  local.setSpellCheckerEnabled(false)
  await local.setProxy({ mode: 'direct' })
  local.setPermissionRequestHandler((_contents, _permission, respond) => respond(false))
  local.setPermissionCheckHandler(() => false)
  local.webRequest.onBeforeRequest(({ url }, respond) => respond({ cancel: !localAsset(url) }))
  local.protocol.handle('afterthought', async request => {
    const asset = localAsset(request.url)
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
    show: false,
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
  connectDrill(window)
  connectImports(window)
  await window.loadURL(home)
  window.show()
}

app.on('window-all-closed', () => app.quit())
if (app.requestSingleInstanceLock()) {
  app.on('second-instance', () => {
    const [window] = BrowserWindow.getAllWindows()
    if (window?.isMinimized()) window.restore()
    window?.focus()
  })
  app.whenReady().then(openWindow).catch(() => app.exit(1))
} else app.quit()
