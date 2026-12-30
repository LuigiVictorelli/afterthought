import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { basename } from 'node:path'
import { setImmediate as yieldToMessages } from 'node:timers/promises'
import { skips, type Failure, type Provider, type Run, type Skip, type Source, type Status, type Unit } from './import'
import type { Library } from './library'
import { lineText, MainlineCache, oversized, providerId, readGame, readLines, splitGames, tooLarge, type Claims, type Game } from './pgn'

export type Network = {
  fetch: typeof fetch
  now: () => number
  sleep: (ms: number, signal: AbortSignal) => Promise<unknown>
  userAgent: string
  idleLimit: number
}

const batchSize = 200
const batchTime = 250
const yieldInterval = 5
const minimumCooldown = 60_000
const longestWait = 5 * 60_000
const attempts = 3
const archiveLimit = 1 << 28

class Failed extends Error {
  constructor(readonly reason: Failure) { super(reason) }
}

const object = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
const text = (value: unknown) => typeof value === 'string' ? value : undefined

function parseJson(value: string): unknown {
  try {
    return JSON.parse(value)
  } catch {
    return undefined
  }
}

function save(write: () => void) {
  try {
    write()
  } catch {
    throw new Failed('storage')
  }
}

const accountNames = (...values: unknown[]) =>
  values.filter((name): name is string => typeof name === 'string' && /[\p{L}\p{N}]/u.test(name))

function readChesscom(value: unknown, player: string, lines: MainlineCache): Game | Skip {
  const game = object(value)
  if (typeof game?.rules !== 'string' || !game.rules) return 'unreadable'
  if (game.rules !== 'chess') return 'variant'
  if (typeof game.pgn !== 'string') return 'unreadable'
  if (tooLarge(game.pgn)) return 'oversized'
  const white = object(game.white)
  const black = object(game.black)
  const claims: Claims = {
    player, providerId: providerId(text(game.url)),
    speedLabel: text(game.time_class) ?? null, timeControl: text(game.time_control) ?? null,
    accounts: { white: accountNames(white?.username), black: accountNames(black?.username) }
  }
  if (white?.result && black?.result) {
    claims.winner = white.result === 'win' ? 'white' : black.result === 'win' ? 'black' : null
  }
  return readGame(game.pgn, claims, lines)
}

function readLichess(value: unknown, player: string, lines: MainlineCache): Game | Skip {
  const game = object(value)
  if (typeof game?.variant !== 'string' || !game.variant) return 'unreadable'
  if (game.variant === 'fromPosition') return 'customStart'
  if (game.variant !== 'standard') return 'variant'
  if (['created', 'started', 'aborted', 'noStart'].includes(String(game.status))) return 'unfinished'
  if (typeof game.pgn !== 'string') return 'unreadable'
  const names = (side: 'white' | 'black') => {
    const user = object(object(object(game.players)?.[side])?.user)
    return accountNames(user?.name, user?.id)
  }
  const clock = object(game.clock)
  return readGame(game.pgn, {
    player, accounts: { white: names('white'), black: names('black') },
    speedLabel: text(game.speed) ?? null,
    timeControl: clock && Number.isInteger(clock.initial) && Number.isInteger(clock.increment)
      ? `${Number(clock.initial)}+${Number(clock.increment)}` : null,
    providerId: providerId('https://lichess.org/' + text(game.id)),
    winner: game.winner === 'white' || game.winner === 'black' ? game.winner : null
  }, lines)
}

function retryAfter(header: string | null, now: number) {
  if (!header) return 0
  const seconds = Number(header)
  const wait = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(header) - now
  return wait > 0 ? Math.ceil(wait) : 0
}

export function isLocalFile(file: string, platform: string = process.platform) {
  return platform === 'win32' ? /^[a-z]:[\\/]/i.test(file) : /^\/(?!\/)/.test(file)
}

export function createImporter(library: Library, network: Network) {
  const lines = new MainlineCache()
  let run = library.loadRun()
  if (run?.state === 'running') {
    run = { ...run, state: 'interrupted', waitUntil: null }
    library.saveRun(run)
  }
  let stopping = new AbortController()
  let finished = Promise.resolve()

  async function work(run: Run) {
    const { signal } = stopping
    const { source } = run
    let batch: (Game | Skip)[] = []
    let committed = performance.now()
    let lastYield = committed

    function commit() {
      const tally = { imported: run.imported, skipped: { ...run.skipped } }
      save(() => library.transaction(() => {
        for (const entry of batch) {
          const outcome = typeof entry === 'string' ? entry : library.add(source.kind, entry)
          if (outcome === 'imported') tally.imported++
          else tally.skipped[outcome]++
        }
        library.saveRun({ ...run, ...tally })
      }))
      Object.assign(run, tally)
      batch = []
    }
    async function record(entry: Game | Skip) {
      batch.push(entry)
      const now = performance.now()
      const commitDue = batch.length >= batchSize || now - committed >= batchTime
      if (commitDue) commit()
      else if (now - lastYield < yieldInterval) return
      await yieldToMessages()
      signal.throwIfAborted()
      lastYield = performance.now()
      if (commitDue) committed = lastYield
    }

    async function scan(unit: Unit, read: () => Promise<void>) {
      try {
        await read()
        unit.state = 'done'
        commit()
      } catch (error) {
        if (!(error instanceof Failed)) throw error
        unit.state = error.reason
        if (error.reason === 'storage') throw error
        commit()
      }
      return unit.state
    }

    async function respectCooldown(provider: Provider) {
      for (;;) {
        const until = library.cooldown(provider)
        const wait = until - network.now()
        run.waitUntil = wait > 0 ? until : null
        if (wait <= 0) return
        if (wait > longestWait) throw new Failed('rateLimited')
        await network.sleep(wait, signal)
      }
    }

    async function* download(provider: Provider, url: string, type: string): AsyncGenerator<Uint8Array> {
      const idle = new AbortController()
      async function step<T>(pending: Promise<T>) {
        const lull = setTimeout(() => {
          if (!batch.length) return
          try {
            commit()
          } catch (error) {
            idle.abort(error)
          }
        }, batchTime)
        const timer = setTimeout(() => idle.abort(), network.idleLimit)
        try {
          return await pending
        } catch {
          signal.throwIfAborted()
          if (idle.signal.reason instanceof Failed) throw idle.signal.reason
          throw new Failed('network')
        } finally {
          clearTimeout(lull)
          clearTimeout(timer)
        }
      }
      for (let attempt = 1; ; attempt++) {
        await respectCooldown(provider)
        const response = await step(network.fetch(url, {
          redirect: 'manual', credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store',
          headers: { Accept: type, 'User-Agent': network.userAgent },
          signal: AbortSignal.any([signal, idle.signal])
        }))
        const body = response.body?.getReader()
        try {
          if (response.status === 429) {
            const wait = Math.max(minimumCooldown, retryAfter(response.headers.get('Retry-After'), network.now()))
            const until = network.now() + wait
            save(() => library.cool(provider, until))
            run.waitUntil = until
            if (attempt === attempts) throw new Failed('rateLimited')
            continue
          }
          if (response.status === 404) throw new Failed('notFound')
          if (response.status !== 200 || !body || !response.headers.get('Content-Type')?.startsWith(type)) {
            throw new Failed('badResponse')
          }
          for (;;) {
            const { done, value } = await step(body.read())
            if (done) return
            yield value
          }
        } finally {
          body?.cancel().catch(() => {})
        }
      }
    }

    async function readArchive(url: string) {
      const chunks: Uint8Array[] = []
      let size = 0
      for await (const chunk of download('chesscom', url, 'application/json')) {
        size += chunk.length
        if (size > archiveLimit) throw new Failed('badResponse')
        chunks.push(chunk)
      }
      return object(parseJson(Buffer.concat(chunks).toString('utf8')))
    }

    async function importChesscom(username: string) {
      const player = `https://api.chess.com/pub/player/${username.toLowerCase()}/games/`
      const index: Unit = { label: 'List of monthly archives', state: 'pending' }
      const months: { path: string; unit: Unit }[] = []
      run.units.push(index)
      await scan(index, async () => {
        const archives = (await readArchive(player + 'archives'))?.archives
        if (!Array.isArray(archives)) throw new Failed('badResponse')
        const paths = archives.map(url =>
          /^https:\/\/api\.chess\.com\/pub\/player\/[^/]+\/games\/(\d{4}\/(?:0[1-9]|1[0-2]))$/.exec(String(url))?.[1])
        for (const path of [...new Set(paths)].sort().reverse()) {
          if (!path) continue
          const label = new Date(path + '/01').toLocaleString('en-US', { month: 'long', year: 'numeric' })
          months.push({ path, unit: { label, state: 'pending' } })
        }
        run.units.push(...months.map(({ unit }) => unit))
        run.progress = { done: 0, total: months.length }
        if (paths.includes(undefined)) throw new Failed('badResponse')
      })
      let unreachable = 0
      for (const { path, unit } of months) {
        const state = await scan(unit, async () => {
          const games = (await readArchive(player + path))?.games
          if (!Array.isArray(games)) throw new Failed('badResponse')
          let broken = false
          for (const game of games) {
            const entry = readChesscom(game, username, lines)
            broken ||= entry === 'unreadable' || entry === 'cutOff'
            await record(entry)
          }
          if (broken) throw new Failed('badResponse')
        })
        if (run.progress) run.progress.done++
        unreachable = state === 'network' ? unreachable + 1 : 0
        if (state === 'rateLimited' || unreachable === 2) return
      }
    }

    async function importLichess(username: string) {
      const unit: Unit = { label: 'Game export', state: 'pending' }
      run.units.push(unit)
      await scan(unit, async () => {
        const url = `https://lichess.org/api/games/user/${username}?pgnInJson=true&ongoing=false&finished=true&clocks=true`
        let broken = false, cut = false
        for await (const line of readLines(download('lichess', url, 'application/x-ndjson'))) {
          if (line === '') continue
          const whole = typeof line === 'string' || !('oversized' in line)
          const value = whole ? parseJson(lineText(line)) : null
          const entry = whole ? readLichess(value, username, lines) : 'oversized'
          broken ||= entry === 'unreadable' || entry === 'cutOff'
          cut = value === undefined
          await record(entry)
        }
        if (cut) throw new Failed('truncated')
        if (broken) throw new Failed('badResponse')
      })
    }

    async function* readFile(file: string, progress: { done: number }): AsyncGenerator<Buffer> {
      try {
        for await (const chunk of createReadStream(file, { signal }) as AsyncIterable<Buffer>) {
          progress.done += chunk.length
          yield chunk
        }
      } catch {
        signal.throwIfAborted()
        throw new Failed('file')
      }
    }

    async function importFiles(files: string[], player: string) {
      const sizes = await Promise.all(files.map(async file => isLocalFile(file) ? stat(file).then(({ size }) => size, () => 0) : 0))
      const progress = run.progress = { done: 0, total: sizes.reduce((sum, size) => sum + size, 0) }
      const units = files.map((file): Unit => ({ label: basename(file), state: 'pending' }))
      run.units.push(...units)
      for (const [i, unit] of units.entries()) {
        await scan(unit, async () => {
          const file = files[i]!
          if (!isLocalFile(file)) throw new Failed('share')
          let last: Game | Skip | null = null
          for await (const pgn of splitGames(readLines(readFile(file, progress)))) {
            last = pgn === oversized ? 'oversized' : readGame(pgn, { player }, lines)
            await record(last)
          }
          if (last === 'cutOff') throw new Failed('truncated')
        })
      }
    }

    try {
      if (source.kind === 'pgn') await importFiles(source.files, source.player)
      else if (source.kind === 'chesscom') await importChesscom(source.username)
      else await importLichess(source.username)
      run.state = run.units.every(({ state }) => state === 'done') ? 'done' : 'partial'
      commit()
    } catch (error) {
      run.state = error instanceof Failed ? 'partial' : 'interrupted'
      if (run.state === 'interrupted') run.waitUntil = null
      try {
        commit()
      } catch {}
    }
  }

  function start(source: Source) {
    if (run?.state === 'running') return
    const next: Run = {
      source, state: 'running', units: [], progress: null, waitUntil: null,
      imported: 0, skipped: Object.fromEntries(skips.map(skip => [skip, 0])) as Record<Skip, number>
    }
    library.saveRun(next)
    run = next
    stopping = new AbortController()
    lines.beginImport()
    finished = work(next)
  }

  return {
    start,
    retry() { if (run) start(run.source) },
    stop() { stopping.abort() },
    finished: () => finished,
    status(): Status {
      return {
        kind: 'library', games: library.count(),
        run: run && { ...run, source: run.source.kind === 'pgn' ? { kind: 'pgn', player: run.source.player } : run.source }
      }
    }
  }
}
