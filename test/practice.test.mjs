import assert from 'node:assert/strict'
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { Chess } from 'chess.js'
import { openLibrary } from '../build/library.js'
import { readGame } from '../build/pgn.js'
import { parsePractice, speedFor, verdict, winningChance } from '../build/practice.js'
import { replay } from '../build/position.js'
import { reviewRows } from '../build/review.js'
import { weigh } from '../build/engine.js'
import { createPractice, scanGame } from '../build/selector.js'

const start = filter => ({ kind: 'start', filter })
const rapid = { from: '2024-02-29', to: '2024-02-29', speeds: ['rapid'] }
const lichess = 'https://lichess.org/AAAAAAAA'
const chesscom = 'https://www.chess.com/game/live/123'
const moves = '1. e4 e5 2. Nf3 Nc6 3. Bc4 Bc5 4. d3 Nf6 5. O-O d6 6. Nc3 O-O'

function game({ site = chesscom, player = 'Ada', white = 'Ada', black = 'Bo', date = '2024.02.29',
  clock = '1800', line = moves, speedLabel = null } = {}) {
  const pgn = `[Site "${site}"]\n[Date "${date}"]\n[White "${white}"]\n[Black "${black}"]\n[TimeControl "${clock}"]\n\n${line} 0-1`
  const result = readGame(pgn, { player, speedLabel })
  assert.equal(typeof result, 'object', String(result))
  return result
}

function profile(t) {
  const dir = mkdtempSync(join(tmpdir(), 'afterthought-picks-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 8 }))
  return join(dir, 'games.sqlite')
}

function memory(t) {
  const db = openLibrary(':memory:')
  const practice = createPractice(db.practice, join(import.meta.dirname, 'missing.exe'))
  t.after(async () => {
    await practice.stop()
    db.close()
  })
  return { db, practice }
}

function seedRandom(t) {
  let seed = 127
  t.mock.method(Math, 'random', () => {
    seed = (1664525 * seed + 1013904223) >>> 0
    return seed / 2 ** 32
  })
}

test('only bounded practice filters and fixed commands may reach the worker', () => {
  for (const request of [
    start({}), start(rapid), start({ speeds: ['blitz', 'other'] }),
    ...['next', 'status', 'stop', 'facets', 'unanalyzed', 'clear'].map(kind => ({ kind }))
  ]) {
    assert.deepEqual(parsePractice(request), request)
  }
  for (const request of [
    null, {}, { kind: 'start' }, { kind: 'next', id: 1 }, { kind: 'clear', all: true }, { kind: 'analyze' },
    start([]), start(null), start({ path: 'x' }), start({ from: '2023-02-29' }),
    start({ from: '2025-01-01', to: '2024-01-01' }), start({ to: '2024-1-2' }),
    ...[[], ['rapid', 'rapid'], ['daily'], ['bullet', 1], 'blitz', null, Array(2)].map(speeds => start({ speeds }))
  ]) assert.throws(() => parsePractice(request))
})

test('site boundaries include forty increments and honor explicit classifications', t => {
  for (const [clock, chess, li] of [
    ['15', 'bullet', null], ['30', 'bullet', 'bullet'], ['179', 'bullet', 'bullet'], ['60+3', 'blitz', 'blitz'],
    ['479', 'blitz', 'blitz'], ['480', 'blitz', 'rapid'], ['120+12', 'rapid', 'rapid'], ['1499', 'rapid', 'rapid'],
    ['900+15', 'rapid', 'classical'], ['1800', 'rapid', 'classical'], ['1/86400', null, null], ['?', null, null]
  ]) {
    assert.equal(speedFor('chesscom', clock, null), chess)
    assert.equal(speedFor('lichess', clock, null), li)
  }
  const { db } = memory(t)
  db.add('pgn', game())
  db.add('pgn', game({ site: lichess }))
  db.add('pgn', game({ site: '?', date: '2024.02.30' }))
  assert.equal(db.practice.progress({}).games, 3)
  assert.equal(db.practice.progress({ from: rapid.from }).games, 2)
  assert.equal(db.practice.progress(rapid).games, 1)
  assert.equal(db.practice.progress({ ...rapid, speeds: ['classical'] }).games, 1)
  assert.equal(db.add('lichess', game({ site: lichess, speedLabel: 'blitz' })), 'duplicate')
  db.add('pgn', game({ site: lichess }))
  assert.equal(db.practice.progress({ ...rapid, speeds: ['blitz'] }).games, 1)
  assert.equal(db.practice.progress({ from: '2024-03-01' }).games, 0)
})

test('one tolerance judges good play, the second choice, small swings and decisive moves', () => {
  assert.equal(winningChance({ unit: 'cp', value: 0 }), 50)
  assert.equal(winningChance({ unit: 'mate', value: 2 }), 100)
  assert.equal(winningChance({ unit: 'mate', value: -1 }), 0)
  assert.ok(winningChance({ unit: 'cp', value: 200 }) > 65)
  assert.equal(verdict(56, 53), 'good')
  assert.equal(verdict(56, 51), 'mistake')
  assert.equal(verdict(50, 44), 'mistake')
  assert.equal(verdict(75, 62), 'sameBand')
  assert.equal(verdict(42, 30), 'sameBand')
  assert.equal(verdict(90, 89), 'decided')
})

test('a drop of fifteen points is a mistake inside one band and from a won position', () => {
  for (const [best, played, expected] of [
    [88, 73, 'mistake'], [88, 73.01, 'sameBand'], [90, 75, 'mistake'], [90, 75.01, 'decided'], [30, 15, 'mistake']
  ]) assert.equal(verdict(best, played), expected, best + ' to ' + played)
})

function ranking(wellPlayed = [], line = moves) {
  const board = new Chess()
  board.loadPgn(line)
  const played = new Map(board.history({ verbose: true }).map((move, i) => [move.before, { ...move, ply: i + 1 }]))
  return async ({ fen, count, only }) => {
    const { lan, ply } = played.get(fen)
    if (only) {
      assert.deepEqual(only, [lan])
      return [{ uci: lan, unit: 'cp', value: -180 }]
    }
    const others = new Chess(fen).moves({ verbose: true }).map(move => move.lan).filter(uci => uci !== lan)
    if (wellPlayed.includes(ply)) others.unshift(lan)
    return others.slice(0, count).map((uci, i) => ({ uci, unit: 'cp', value: 20 - 20 * i }))
  }
}

function startAndCompare(store, { fen }, choices = {}) {
  store.attempt({ action: 'start', fen }, '2026-01-01')
  return store.attempt({ action: 'compare', fen, first: null, second: null, confidence: 50, note: '', ...choices }, '2026-01-01')
}

const scan = (store, rank = ranking(), filter = {}) => scanGame(store, store.pending(filter), rank, new AbortController().signal)

async function settle(practice) {
  let reply
  do {
    await setImmediate()
    reply = practice.request({ kind: 'status' })
  } while (reply.state === 'scanning')
  return reply
}

function addGame(db, options = {}) {
  const index = db.count()
  const white = 'a3 b3 c3 d3 e3 e4 g3 h3 a4 b4 c4 d4'.split(' ')[Math.floor(index / 12)]
  const black = 'a6 b6 c6 d6 e6 f6 g6 h6 a5 b5 c5 d5'.split(' ')[index % 12]
  const line = `1. ${white} ${black} 2. Nf3`
  const site = 'https://www.chess.com/game/live/' + (index + 1)
  db.add('pgn', game({ site, clock: index % 2 ? '180' : '1800', line, ...options }))
}

async function scanGames(db, kinds, waiting = 0) {
  for (let i = 0; i < kinds.length + waiting; i++) addGame(db)
  const boards = []
  for (const kind of kinds) {
    const game = db.practice.pending({})
    await scan(db.practice, ranking(kind === 'G' ? [1, 3] : [1], game.moves))
    const board = new Chess()
    for (const san of game.moves.split(' ').slice(0, 2)) board.move(san)
    boards.push(board.fen())
  }
  return boards
}

const toVersion3 = `
  DROP TABLE shuffle;
  DROP INDEX game_progress;
  CREATE INDEX game_progress ON game(played_on, speed, scanned, user_sides);
  CREATE INDEX game_pending ON game(played_on DESC, id DESC) WHERE scanned != user_sides;
  PRAGMA user_version = 3;
`

test('closing mid-game resumes at the next own ply and a duplicate unlocks just the other side', async t => {
  const library = reopenable(t)
  library.db.add('pgn', game())
  const control = new AbortController()
  const rank = ranking()
  await assert.rejects(scanGame(library.store, library.store.pending(rapid), async query => {
    if (query.fen.includes(' b ')) assert.fail('Opponent position')
    if (query.fen.endsWith(' 2')) control.abort()
    return rank(query)
  }, control.signal), { name: 'AbortError' })
  assert.equal(library.store.claim(rapid), null)
  assert.equal(library.store.progress(rapid).completed, 0)
  library.reopen()
  const { store } = library
  await scan(store, query => {
    assert.ok(query.fen.includes(' w ') && !query.fen.endsWith(' 1'))
    return rank(query)
  })
  assert.equal(store.progress(rapid).completed, 1)
  assert.equal(store.claim({}).ply, 1)
  assert.equal(store.claim({}).ply, 5, 'the adjacent turn and the claimed board are unavailable')
  assert.equal(library.db.add('pgn', game({ player: 'Bo' })), 'duplicate')
  assert.equal(store.progress(rapid).completed, 0)
  await scan(store, query => {
    assert.ok(query.fen.includes(' b '))
    return rank(query)
  })
  assert.equal(store.progress(rapid).completed, 1)
  assert.deepEqual([...store.seen({ id: 1 })], Array.from({ length: 12 }, (_, i) => i + 1))
})

test('claims balance the mix, exclude adjacent turns and deduplicate the board across games and filters', async t => {
  const file = profile(t)
  const db = openLibrary(file)
  const another = openLibrary(file)
  let draw = 0.99
  t.mock.method(Math, 'random', () => draw)
  try {
    for (const site of [chesscom, lichess]) {
      db.add('pgn', game({ site, black: 'Ada' }))
      await scan(db.practice, ranking([6, 7, 8, 9, 10]))
    }
    const picks = [db.practice.claim(rapid), another.practice.claim(rapid)]
    draw = 0
    picks.push(db.practice.claim(rapid), db.practice.claim(rapid))
    assert.deepEqual(picks.map(p => p.ply), [1, 4, 8, 11])
    assert.deepEqual(picks.map(p => p.side), ['w', 'b', 'b', 'w'])
    assert.deepEqual(picks.map(p => p.verdict), ['mistake', 'mistake', 'good', 'mistake'])
    assert.equal(db.practice.claim(rapid), null)
    const other = another.practice.claim({ speeds: ['classical'] })
    assert.ok(!picks.some(p => p.fen === other.fen))
    assert.ok(other.loss > 10)
    assert.notEqual(other.played.uci, other.best.uci)
  } finally { db.close(); another.close() }
})

test('taking a pick from a full reserve resumes the scan', async t => {
  const { db, practice } = memory(t)
  await scanGames(db, 'MMMMGG', 1)
  practice.request(start({}))
  await setImmediate()
  assert.equal(db.practice.stocked({}), true)
  let reply = practice.request({ kind: 'next' })
  assert.equal(reply.kind, 'pick')
  assert.deepEqual(reply.pick, db.practice.unfinished({}))
  assert.equal(db.practice.stocked({}), false)
  do {
    if (reply.kind === 'pick') startAndCompare(db.practice, reply.pick)
    await setImmediate()
    reply = practice.request({ kind: 'next' })
  } while (reply.kind === 'pick' || reply.state === 'scanning')
  assert.equal(reply.state, 'engine')
})

test('the board hides refill progress until the next request for a position', async t => {
  let draw = 0
  t.mock.method(Math, 'random', () => draw)
  for (const roll of [0, 0.99]) {
    draw = roll
    const { db, practice } = memory(t)
    await scanGames(db, 'MMMMMGG', 1)
    practice.request(start({}))
    await setImmediate()
    assert.equal(db.practice.stocked({}), true)
    const before = practice.request({ kind: 'status' })
    const { pick } = practice.request({ kind: 'next' })
    assert.equal(db.practice.stocked({}), roll !== 0)
    await scan(db.practice, ranking([], db.practice.pending({}).moves))
    assert.equal(db.practice.progress({}).completed, before.completed + 1)
    startAndCompare(db.practice, pick)
    assert.deepEqual(practice.request({ kind: 'status' }), before)
    assert.equal(practice.request({ kind: 'next' }).kind, 'pick')
    assert.equal(practice.request({ kind: 'status' }).completed, before.completed + 1)
    assert.equal(practice.request({ kind: 'stop' }).state, 'stopped')
  }
})

test('a shortage of good moves never leads to consecutive good picks later', async t => {
  const { db } = memory(t)
  db.add('pgn', game({ black: 'Ada' }))
  await scan(db.practice)
  for (let i = 0; i < 4; i++) assert.equal(db.practice.claim({}).verdict, 'mistake')
  const line = '1. d4 d5 2. c4 e6 3. Nc3 Nf6 4. Bg5 Be7'
  db.add('pgn', game({ site: lichess, line }))
  await scan(db.practice, ranking([1, 3, 5, 7], line))
  assert.equal(db.practice.claim({}).verdict, 'good')
  assert.equal(db.practice.claim({}), null)
})

test('the next turn can reveal a larger mistake before the first is claimed', async t => {
  const { db } = memory(t)
  db.add('pgn', game())
  const rank = ranking()
  await scan(db.practice, async query => {
    const lines = await rank(query)
    if (query.only && query.fen.endsWith(' 2')) lines[0].value = -800
    if (query.fen.endsWith(' 3')) assert.equal(db.practice.claim({}), null)
    return lines
  })
  assert.equal(db.practice.claim({}).ply, 3)
  assert.equal(db.practice.claim({}).ply, 7)
})

test('merging into a linked row preserves prior scans, claims and attempts', async t => {
  const library = reopenable(t)
  library.db.add('pgn', game({ date: '?' }))
  library.db.add('pgn', game({ site: '?', player: 'Bo' }))
  await scan(library.store, ranking(), { from: rapid.from })
  const { fen, side, ply, played } = library.store.claim({})
  assert.equal(side, 'b')
  startAndCompare(library.store, { fen }, { first: played.uci, second: played.uci })
  library.db.transaction(() => library.db.add('pgn', game()))
  assert.equal(library.db.count(), 1)
  library.reopen()
  const saved = library.store.unanalyzed()
  assert.deepEqual([saved.fen, saved.first, saved.finished.played], [fen, played.uci, { uci: played.uci, history: 'e2e4', date: '2024-02-29', speed: 'rapid', record: wholeGame(1, 'Bo') }])
  assert.equal(library.store.pending({}).sides, 3)
  await scan(library.store)
  const next = library.store.claim({})
  assert.equal(next.gameId, 1)
  assert.ok(next.ply > ply + 2)
})

for (const [kind, line] of [['no', '1. e4 e5 2. Nf3 Nc6'], ['some', '1. e4 {[%clk 0:29:58]} e5 2. Nf3 {[%clk 0:29:40]} Nc6']]) test(`merging into a linked row with ${kind} clocks keeps the times of the other copy`, async t => {
  const library = reopenable(t)
  const timed = '1. e4 {[%clk 0:29:58]} e5 {[%clk 0:29:51]} 2. Nf3 {[%clk 0:29:40]} Nc6 {[%clk 0:29:30]}'
  library.db.add('pgn', game({ date: '?', line }))
  library.db.add('pgn', game({ site: '?', line: timed }))
  await scan(library.store, ranking([1], line), { from: rapid.from })
  const { fen } = library.store.claim({})
  startAndCompare(library.store, { fen })
  const clocks = () => library.store.attempt({ action: 'find', fen }, '2026-01-01').finished.played.record.clocks
  const before = clocks()
  assert.deepEqual(before.at(-1), { w: '29:40', b: '29:30' })
  library.db.transaction(() => library.db.add('pgn', game({ line })))
  assert.equal(library.db.count(), 1)
  assert.deepEqual(clocks().slice(2), before.slice(2))
})

test('a missing engine leaves work available to retry and stop cancels an in-flight start', async t => {
  const { db, practice } = memory(t)
  db.add('pgn', game())
  assert.equal(practice.request(start(rapid)).state, 'scanning')
  const result = await settle(practice)
  assert.equal(result.state, 'engine')
  assert.equal(result.completed, 0)
  practice.request(start(rapid))
  assert.equal(practice.request({ kind: 'stop' }).state, 'stopped')
  assert.equal(practice.request({ kind: 'next' }).state, 'stopped')
})

test('a queue of both kinds mixes verdicts across restarts and filter changes', async t => {
  const library = reopenable(t)
  seedRandom(t)
  await scanGames(library.db, 'MMG'.repeat(48))
  const picks = []
  for (let i = 0; i < 90; i++) {
    if (i === 17 || i === 53) library.reopen()
    const filter = i >= 29 && i < 45 ? rapid : {}
    const pick = library.store.claim(filter)
    if (filter === rapid) assert.equal(pick.gameId % 2, 1)
    picks.push(pick)
  }
  const order = picks.map(p => p.verdict === 'good' ? 'G' : 'M').join('')
  assert.equal(new Set(picks.map(p => p.fen)).size, picks.length)
  for (let slot = 0; slot < 3; slot++) {
    const column = picks.filter((_, i) => i % 3 === slot)
    assert.equal(new Set(column.map(p => p.verdict)).size, 2, order)
  }
  const good = picks.filter(p => p.verdict === 'good').length
  assert.ok(good >= 24 && good <= 36, order)
})

test('streaks stay unlikely across restarts and filter changes without forcing the next verdict', async t => {
  const library = reopenable(t)
  let draw = 0
  t.mock.method(Math, 'random', () => draw)
  const claim = (count, filter = {}) =>
    Array.from({ length: count }, () => library.store.claim(filter).verdict === 'good' ? 'G' : 'M').join('')
  await scanGames(library.db, 'MMG'.repeat(12))
  draw = 0.08
  assert.equal(claim(2), 'GG')
  library.reopen()
  assert.equal(claim(3), 'MGG')
  assert.equal(claim(1, rapid), 'M')
  draw = 0.9
  assert.equal(claim(2), 'MM')
  assert.equal(claim(2, rapid), 'MM')
  library.reopen()
  assert.equal(claim(6), 'GMMMMM')
  draw = 0.99
  assert.equal(claim(1), 'M')
  draw = 0.01
  assert.equal(claim(3), 'GGG')
})

test('polling a scan that holds one kind reveals nothing until both kinds or four mistakes wait', async t => {
  let draw
  t.mock.method(Math, 'random', () => draw)
  for (const [first, second] of ['MG', 'GM']) {
    for (const [value, verdict] of [[0, 'good'], [0.99, 'mistake']]) {
      draw = value
      const { db } = memory(t)
      await scanGames(db, first)
      for (let i = 0; i < 2; i++) assert.equal(db.practice.claim({}, true), null)
      await scanGames(db, second)
      assert.equal(db.practice.claim({}, true).verdict, verdict)
      assert.equal(db.practice.claim({}, true), null)
    }
  }
  const { db } = memory(t)
  await scanGames(db, 'MMM')
  assert.equal(db.practice.claim({}, true), null)
  await scanGames(db, 'M')
  assert.equal(db.practice.claim({}, true).verdict, 'mistake')
  assert.equal(db.practice.claim({}, true), null)
})

test('leftover mistakes wait while new games are scanned and return when the engine fails', async t => {
  const { db, practice } = memory(t)
  await scanGames(db, 'MM')
  practice.request(start({}))
  await setImmediate()
  startAndCompare(db.practice, practice.request({ kind: 'next' }).pick)
  db.add('pgn', game())
  assert.equal(practice.request({ kind: 'next' }).state, 'scanning')
  assert.equal((await settle(practice)).state, 'engine')
  assert.equal(practice.request({ kind: 'next' }).kind, 'pick')
})

for (const failure of ['engine', 'storage']) {
  test(`a cached position restarts the scan after a temporary ${failure} failure`, async t => {
    const file = profile(t)
    const db = openLibrary(file)
    const sql = new DatabaseSync(file)
    const practice = createPractice(db.practice, join(file, 'missing.exe'))
    try {
      await scanGames(db, 'M', 1)
      if (failure === 'storage') sql.exec(`
        CREATE TRIGGER busy BEFORE INSERT ON selection BEGIN SELECT raise(ABORT, 'busy'); END;
      `)
      practice.request(start({}))
      assert.equal((await settle(practice)).state, failure)
      sql.exec('DROP TRIGGER IF EXISTS busy')
      const cached = practice.request({ kind: 'next' })
      assert.equal(cached.kind, 'pick')
      startAndCompare(db.practice, cached.pick)
      assert.equal(practice.request({ kind: 'next' }).state, 'scanning')
    } finally {
      await practice.stop()
      sql.close()
      db.close()
    }
  })
}

test('the scan keeps large drops and missed winning moves but skips small losses', async t => {
  const { db } = memory(t)
  const turns = [[400, 390, 70], [800, 790, 50], [700, 690, 300], [700, 690, 640], [560, 550, 400], [700, 300, 200]]
  const rank = ranking()
  const outcomes = {}
  const checkpoint = (game, ply, fen, decision) => {
    outcomes[ply] = decision.verdict ?? decision
    return db.practice.checkpoint(game, ply, fen, decision)
  }
  db.add('pgn', game())
  await scan({ ...db.practice, checkpoint }, async query => {
    const lines = await rank(query)
    const [best, second, played] = turns[Number(query.fen.split(' ')[5]) - 1]
    return lines.map((line, i) => ({ ...line, value: query.only ? played : [best, second][i] }))
  })
  assert.deepEqual(outcomes, { 1: 'mistake', 3: 'mistake', 5: 'mistake', 7: 'decided', 9: 'sameBand', 11: 'mistake' })
})

test('the picker never ranks the game move above the best', async () => {
  const queries = []
  const replies = { c2c4: { unit: 'cp', value: 80 }, a2a3: { unit: 'cp', value: -20 }, b1c3: { unit: 'mate', value: 4 }, f2f3: { unit: 'mate', value: -9 } }
  const { best, score } = await weigh(async query => {
    queries.push(query)
    if (query.only) return query.only.map(uci => ({ uci, pv: [uci], ...replies[uci] }))
    return [['e2e4', 30], ['d2d4', 25]].map(([uci, value]) => ({ uci, unit: 'cp', value, pv: [uci] }))
  }, { fen: 'root', depth: 14 })
  const value = async uci => {
    const { unit, value } = await score(uci)
    return [unit, value]
  }
  assert.equal(best.uci, 'e2e4')
  assert.deepEqual([await value('e2e4'), await value('d2d4')], [['cp', 30], ['cp', 25]])
  assert.equal(queries.length, 1, 'ranked moves need no second search')
  assert.deepEqual([await value('a2a3'), await value('f2f3')], [['cp', -20], ['mate', -9]])
  assert.deepEqual([await value('c2c4'), await value('b1c3')], [['cp', 30], ['cp', 30]])
  assert.deepEqual(queries.slice(0, 2), [{ fen: 'root', depth: 14, count: 2 }, { fen: 'root', depth: 14, count: 1, only: ['a2a3'] }])
})

function reopenable(t) {
  let db
  t.after(() => db.close())
  const file = profile(t)
  db = openLibrary(file)
  return {
    get db() { return db },
    get store() { return db.practice },
    reopen(downgrade = '') {
      db.close()
      if (downgrade) {
        const old = new DatabaseSync(file)
        old.exec(downgrade)
        old.close()
      }
      db = openLibrary(file)
    }
  }
}
const analysis = [{ uci: 'e2e4', score: { unit: 'cp', value: 30 }, line: ['e2e4'] }]

const wholeGame = (ply, name = 'Ada') => ({ ply, steps: replay(undefined, moves.replace(/\d+\. /g, '').split(' ')), clocks: [], times: Array(12).fill(null), name, drawn: false })

test('one attempt resumes, finishes and keeps its result across restarts', async t => {
  const library = reopenable(t)
  const act = (command, today = '2026-01-01') => library.store.attempt(command, today)
  library.db.add('pgn', game({ black: 'Ada' }))
  await scan(library.store, ranking([], moves))
  const pick = library.store.claim({})
  const { fen } = pick
  const fresh = { fen, last: null, started: false, first: null, second: null, confidence: null, note: '', finished: null }
  library.reopen()
  assert.deepEqual(library.store.unfinished({}), fresh)
  assert.equal(library.store.unfinished({ speeds: ['blitz'] }), null)
  const choices = { fen, first: null, second: 'g1f3', confidence: 0, note: 'Plan' }
  assert.throws(() => act({ action: 'save', ...choices }), 'choices need a started clock')
  assert.equal(act({ action: 'start', fen }), 'saved')
  assert.equal(act({ action: 'save', ...choices, first: 'd2d4', confidence: null }), 'saved')
  library.reopen()
  assert.deepEqual(library.store.unfinished({}), { ...fresh, started: true, first: 'd2d4', second: 'g1f3', note: 'Plan' })
  assert.deepEqual(library.store.facets('2026-01-01').drafts.map(row => ({ ...row })), [{ month: '2024-02', speed: 'rapid' }])

  const finished = { played: { uci: 'e2e4', history: '', date: '2024-02-29', speed: 'rapid', record: wholeGame(0) }, analysis: null }
  assert.deepEqual(act({ action: 'compare', ...choices }).finished, finished)
  library.reopen()
  assert.equal(library.store.unfinished({}), null)
  assert.deepEqual(library.store.unanalyzed(), { ...fresh, started: true, second: 'g1f3', confidence: 0, note: 'Plan', finished })
  for (const command of [{ action: 'start', fen }, { action: 'save', ...choices }, { action: 'compare', ...choices, second: 'a2a3' }]) {
    assert.throws(() => act(command), 'finished choices never change')
  }
  assert.equal(act({ action: 'complete', fen, analysis }), 'saved')
  library.reopen()
  assert.equal(library.store.unanalyzed(), null)
  assert.deepEqual(act({ action: 'latest' }).finished, { ...finished, analysis })
  const deeper = analysis.map(row => ({ ...row, depth: 22 }))
  act({ action: 'complete', fen, analysis: deeper })
  library.reopen()
  assert.deepEqual(act({ action: 'latest' }).finished.analysis, deeper)
  assert.deepEqual(['2026-01-01', '2026-01-02'].map(day => library.store.facets(day).done.count), [1, 0])

  const next = library.store.claim({})
  assert.notEqual(next.fen, fen)
  assert.equal(act({ action: 'latest' }).fen, next.fen, 'the newest position reopens first')
  assert.ok(next.fen.includes(' ' + next.side + ' '))
  assert.equal(act({ action: 'latest' }).last, 'g1f3')
})

test('an attempt already in a version 5 library gains the whole game only once it is finished', async t => {
  const library = reopenable(t)
  const line = '1. e4 {[%clk 0:29:58.5]} e5 {[%clk 0:29:51]} 2. Nf3 {[%clk 0:29:40]} (2. f4 {[%clk 0:00:01]}) Nc6 3. Bc4 {[%clk 0:29:12]}'
  library.db.add('pgn', game({ line, clock: '1800+5' }))
  await scan(library.store, ranking([1], line))
  const { fen, ply } = library.store.claim({})
  assert.equal(ply, 3)
  const saved = () => library.store.attempt({ action: 'find', fen }, '2026-01-01')
  library.reopen("UPDATE attempt SET stage = 'locked', first = 'a2a3', second = 'g1f3', confidence = 50")
  assert.equal(saved().finished, null)
  assert.doesNotMatch(JSON.stringify(saved()), /Nf3|29:/, 'the real move stays private until Compare')
  library.reopen("PRAGMA user_version = 5; UPDATE attempt SET finished = '2026-01-01'")
  const { played } = saved().finished
  assert.equal(played.uci, 'g1f3')
  assert.equal(played.history, 'e2e4 e7e5')
  assert.equal(played.record.ply, 2)
  assert.deepEqual(played.record.steps.map(step => step.san), ['e4', 'e5', 'Nf3', 'Nc6', 'Bc4'])
  assert.equal(played.record.steps[1].fen, fen)
  assert.deepEqual(played.record.clocks, [
    ['30:00', '30:00'], ['29:58', '30:00'], ['29:58', '29:51'], ['29:40', '29:51'], ['29:40', null], ['29:12', null]
  ].map(([w, b]) => ({ w, b })))
  assert.deepEqual(played.record.times.map(time => time?.text ?? null), ['6.5s', '14s', '23s', null, '33s'])
  assert.equal(played.record.name, 'Ada')
})

test('a lone interrupted position needs an explicit replay and never records a miss', async t => {
  const library = reopenable(t)
  const [fen] = await scanGames(library.db, 'M')
  library.store.claim({})
  library.store.attempt({ action: 'start', fen }, '2026-01-01')
  library.reopen()
  const practice = createPractice(library.store, 'missing.exe')
  assert.equal(library.store.attempt({ action: 'latest' }, '2026-01-01'), null)
  const { drafts } = practice.request({ kind: 'facets' })
  assert.deepEqual(drafts, [])
  practice.request(start({}))
  await setImmediate()
  assert.equal(practice.request({ kind: 'next' }).state, 'deferred')
  assert.equal(practice.request({ kind: 'next' }).state, 'deferred')
  const { pick } = practice.request({ kind: 'replay' })
  assert.equal(pick.fen, fen)
  assert.equal(pick.started, false)
})

test('an interrupted well-played move waits for two mistakes, then comes back once', async t => {
  const library = reopenable(t)
  let draw = 0
  t.mock.method(Math, 'random', () => draw)
  const [good, mistake] = await scanGames(library.db, 'GM')
  let practice
  async function open() {
    practice = createPractice(library.store, 'missing.exe')
    practice.request(start({}))
    assert.equal((await settle(practice)).state, 'done')
  }
  const next = () => practice.request({ kind: 'next' }).pick
  await open()
  const offered = next()
  assert.equal(offered.fen, good)
  library.store.attempt({ action: 'start', fen: good }, '2026-01-01')
  library.reopen()
  assert.equal(library.store.attempt({ action: 'latest' }), null)
  draw = 0.99
  await open()
  assert.equal(next().fen, mistake)
  startAndCompare(library.store, { fen: mistake })
  assert.equal(next(), undefined)
  const [another] = await scanGames(library.db, 'M')
  assert.equal(next().fen, another)
  startAndCompare(library.store, { fen: another })
  assert.deepEqual(next(), offered)
  assert.equal(startAndCompare(library.store, { fen: good }).finished.played.uci, 'g1f3')
  library.store.attempt({ action: 'complete', fen: good, analysis }, '2026-01-01')
  for (const fen of await scanGames(library.db, 'MM')) {
    assert.equal(next().fen, fen)
    startAndCompare(library.store, { fen })
  }
  const status = await settle(practice)
  assert.equal(status.state, 'done')
  assert.deepEqual(practice.request({ kind: 'next' }), status)
})

test('clearing progress is all or nothing and keeps games, checks and runs', async t => {
  const library = reopenable(t)
  library.db.add('pgn', game())
  library.db.saveRun({ state: 'done' })
  await scan(library.store)
  const { fen } = library.store.claim({})
  startAndCompare(library.store, { fen })
  const practice = createPractice(library.store, 'missing.exe')
  assert.equal(practice.request({ kind: 'facets' }).unanalyzed, 1)
  const cleared = practice.request({ kind: 'clear' })
  assert.deepEqual([cleared.games, cleared.unanalyzed, cleared.drafts], [1, 0, []])
  library.reopen()
  assert.equal(library.store.attempt({ action: 'latest' }), null)
  assert.equal(library.store.progress({}).completed, 1, 'checked games stay checked')
  assert.deepEqual(library.db.loadRun(), { state: 'done' })
  assert.equal(library.store.claim({}).fen, fen)
})

test('late matches follow shuffle order through the last unchecked side', t => {
  const library = reopenable(t)
  library.reopen(`
    WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM ids WHERE n < 1100)
    INSERT INTO game(id, source, fingerprint, white, black, date, result, moves, pgn, user_sides, speed, scanned)
      SELECT n, 'pgn', 'game' || n, 'Ada', 'Bo', '2024.02.29', '0-1', 'e4 e5', '', 3,
        CASE WHEN n <= 513 THEN 'rapid' ELSE 'blitz' END, 1 FROM ids;
    INSERT INTO shuffle SELECT (1100 - max(id, 2)) / 1100.0, id FROM game;
  `)
  const { store } = library
  // The first match lies beyond both 512-row limits. The last two tie on rank.
  for (const id of [...Array.from({ length: 511 }, (_, i) => 513 - i), 1, 2]) {
    const next = store.pending(rapid)
    assert.equal(next.id, id)
    store.finish(next)
  }
  assert.equal(store.pending(rapid), null)
  assert.equal(store.pending({}).id, 1100)
})

test('late filtered reserves and claims include ties only through the first unchecked rank', t => {
  // The 51st match ranks ahead of the first 50, so a partial set would miss it.
  for (const count of [50, 51]) {
    const library = reopenable(t)
    library.reopen(`
      WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM ids WHERE n < 1100)
      INSERT INTO game(id, source, fingerprint, white, black, date, result, moves, pgn, user_sides, speed, scanned)
        SELECT n, 'pgn', 'game' || n, 'Ada', 'Bo', '2024.02.29', '0-1', 'e4 e5', '', 1,
          CASE WHEN n BETWEEN 513 AND 512 + ${count} THEN 'rapid' ELSE 'blitz' END, n != 513 FROM ids;
      INSERT INTO shuffle SELECT CASE WHEN id <= 512 THEN 0.1 WHEN id <= 517 THEN 0.5 WHEN id = 563 THEN 0.4 ELSE 0.9 END, id FROM game;
      INSERT INTO practice SELECT id, 1, 'position' || id, 'mistake', 10, '{}' FROM game WHERE id != 513;
    `)
    const { store } = library
    if (count === 51) assert.equal(store.claim(rapid, true).gameId, 563)
    assert.equal(store.claim(rapid, true).gameId, 514)
    assert.equal(store.claim(rapid, true), null)
    // After engine failure, checked games beyond the unfinished game are available.
    for (let id = 515; id <= 518; id++) assert.equal(store.claim(rapid).gameId, id)
  }
})

test('the picker groups games by month and speed without sending the games', t => {
  const { db } = memory(t)
  for (const [i, options] of [
    { clock: '1800' }, { clock: '1800' }, { clock: '180' }, { date: '2024.03.01', clock: '60' }, { date: '????.??.??' }, { date: '2024.03.02', clock: '1/86400' }
  ].entries()) db.add('pgn', game({ ...options, site: 'https://www.chess.com/game/live/' + (i + 1) }))
  const { buckets, ...rest } = db.practice.facets('2026-01-01')
  assert.deepEqual(rest, { kind: 'facets', games: 6, drafts: [], unanalyzed: 0, done: { date: '2026-01-01', count: 0 } })
  assert.deepEqual(buckets.map(({ month, speed, games }) => [month, speed, games].join()).sort(), [
    '2024-02,blitz,1', '2024-02,rapid,2', '2024-03,,1', '2024-03,bullet,1', ',rapid,1'
  ].sort())
  assert.equal(db.practice.progress({ speeds: ['other'] }).games, 1)
  assert.equal(db.practice.progress({ from: '2024-02-01', to: '2024-02-29', speeds: ['rapid', 'other'] }).games, 2)
})

const years = Array.from({ length: 7 }, (_, i) => String(2019 + i))
const yearly = 12

function addYears(db, order = years) {
  for (const year of order) {
    for (let i = 0; i < yearly; i++) addGame(db, { date: `${year}.0${1 + i % 9}.10` })
  }
}

async function scanNext(store, filter) {
  const game = store.pending(filter)
  await scan(store, ranking(game.id % 3 ? [1] : [1, 3], game.moves), filter)
  return game.id
}

async function practise(store, filter, count) {
  const played = []
  const scanned = []
  while (played.length < count) {
    const scanning = store.pending(filter) !== null
    const pick = store.claim(filter, scanning)
    if (pick) played.push({ fen: pick.fen, ...startAndCompare(store, pick).finished.played })
    else if (scanning) scanned.push(await scanNext(store, filter))
    else assert.fail('Ran out after ' + played.length)
  }
  return { played, scanned }
}

const tally = played => Object.fromEntries(years.map(year => [year, played.filter(({ date }) => date.startsWith(year)).length]))

function assertMixed(played) {
  const early = tally(played.slice(0, 14))
  assert.ok(Object.values(early).filter(Boolean).length >= 5, 'years of the first 14: ' + JSON.stringify(early))
  assert.deepEqual(new Set(played.slice(0, 14).map(({ speed }) => speed)), new Set(['rapid', 'blitz']))
}

test('early positions span every year and speed whichever way the games were imported', async t => {
  seedRandom(t)
  for (const order of [years, years.toReversed()]) {
    const { db } = memory(t)
    addYears(db, order)
    const { played, scanned } = await practise(db.practice, {}, 28)
    assertMixed(played)
    assert.ok(Object.values(tally(played)).every(count => count >= 1 && count <= 8), JSON.stringify(tally(played)))
    assert.ok(scanned.length < 56, 'most games stay unchecked')
  }
})

test('equal shuffle ranks, priorities and plies favor the lowest game ID in sparse and dense queues', t => {
  for (const count of [1024, 1025]) {
    const library = reopenable(t)
    library.reopen(`
      WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n + 1 FROM ids WHERE n < ${count + 32})
      INSERT INTO game(id, source, fingerprint, white, black, result, moves, pgn, user_sides, scanned)
        SELECT n, 'pgn', 'game' || n, 'Ada', 'Bo', '0-1', 'f3 e5 g4', '', 1, 1 FROM ids;
      INSERT INTO shuffle SELECT CASE WHEN id <= 32 THEN 0.1 ELSE 0.5 END, id FROM game;
      INSERT INTO practice SELECT id, 3, 'position' || id, 'mistake', 10, '{}' FROM game WHERE id > 32;
    `)
    assert.equal(library.store.claim({}).gameId, 33, `${count} mistakes`)
  }
})

test('identical libraries each draw games in their own random order', async t => {
  const scanOrder = ({ practice }) => Array.from({ length: 24 }, () => {
    const game = practice.pending({})
    practice.finish(game)
    return game.id
  })
  const claimOrder = ({ practice }) => Array.from({ length: 24 }, () => practice.claim({}).gameId)
  const twice = (path, order) => [1, 2].map(copy => {
    const file = path(copy)
    const db = openLibrary(file)
    try {
      if (!db.count()) for (let i = 0; i < 24; i++) addGame(db)
      return order(db)
    } finally { db.close() }
  })
  assert.notDeepEqual(...twice(() => ':memory:', scanOrder), 'importing')

  for (const [kinds, order] of [['', scanOrder], ['M'.repeat(24), claimOrder]]) {
    const file = profile(t)
    const db = openLibrary(file)
    await scanGames(db, kinds, 24 - kinds.length)
    db.close()
    const old = new DatabaseSync(file)
    old.exec(toVersion3)
    old.close()
    const orders = twice(copy => {
      copyFileSync(file, file + copy)
      return file + copy
    }, order)
    assert.notDeepEqual(...orders, 'upgrading ' + (kinds ? 'checked' : 'unchecked') + ' games')
    assert.deepEqual(...orders.map(ids => ids.toSorted((a, b) => a - b)))
  }
})

test('several mistakes in one game do not crowd out the other games', async t => {
  seedRandom(t)
  const { db } = memory(t)
  for (const first of ['a3', 'b3', 'c3', 'd3', 'e3', 'g3']) {
    const line = `1. ${first} e5 2. Nf3 Nc6 3. h3 d6 4. h4`
    addGame(db, { line })
    await scan(db.practice, ranking([1], line))
  }
  const games = Array.from({ length: 6 }, () => {
    const pick = db.practice.claim({})
    startAndCompare(db.practice, pick)
    return pick.gameId
  })
  assert.equal(new Set(games).size, 6)
  assert.ok(db.practice.claim({}), 'another round keeps the other mistakes available')
})

test('the scanner keeps looking when one game supplies a whole reserve', async t => {
  seedRandom(t)
  const { db } = memory(t)
  const line = '1. e4 e5 2. Nf3 Nc6 3. Bc4 Bc5 4. O-O Nf6 5. d3 d6 6. Bg5 h6 7. Bh4 g5 8. Nxg5 hxg5 9. Bxg5 Rg8 10. h4 Nd4 11. Qh5 Nxh5'
  for (const site of [chesscom, lichess]) db.add('pgn', game({ site, line }))
  await scan(db.practice, ranking([15, 17, 19, 21], line))
  assert.equal(db.practice.stocked({}), false)
  assert.ok(db.practice.claim({}, true), 'the first position does not wait for a second game')
})

test('a later import does not jump ahead of a full practice queue', async t => {
  seedRandom(t)
  for (const waiting of [0, 24]) {
    const { db } = memory(t)
    const filter = { from: '2024-01-01', to: '2024-06-30' }
    for (let i = 0; i < 24; i++) addGame(db, { date: '2019.01.01' })
    for (let i = 0; i < 60 + waiting; i++) addGame(db, { clock: '180' })
    for (let i = 0; i < 60; i++) await scanNext(db.practice, filter)
    for (let i = 0; i < 30; i++) startAndCompare(db.practice, db.practice.claim(filter))
    assert.ok(db.practice.stocked(filter))
    db.transaction(() => {
      for (let i = 0; i < 12; i++) addGame(db, { date: '2024.06.01', clock: '600' })
    })
    assert.ok(db.practice.stocked(filter), 'the first rapid import preserves the ready blitz queue')
    assert.ok(db.practice.claim(filter, true))
  }
})

test('a fully checked library mixes years without checking anything again', async t => {
  seedRandom(t)
  const { db } = memory(t)
  addYears(db)
  while (db.practice.pending({})) await scanNext(db.practice, {})
  const { played, scanned } = await practise(db.practice, {}, 28)
  assertMixed(played)
  assert.deepEqual(scanned, [])
})

test('upgrading version 3 with a full queue of recent games mixes the whole range and loses no work', async t => {
  seedRandom(t)
  const library = reopenable(t)
  const recent = { from: '2025-01-01' }
  addYears(library.db)
  const checked = []
  while (library.store.pending(recent)) checked.push(await scanNext(library.store, recent))
  const compared = library.store.claim(recent)
  startAndCompare(library.store, compared)
  library.store.attempt({ action: 'complete', fen: compared.fen, analysis }, '2026-01-01')
  const { fen } = library.store.claim(recent)
  library.store.attempt({ action: 'start', fen }, '2026-01-01')
  library.store.attempt({ action: 'save', fen, first: null, second: null, confidence: 25, note: 'Kept' }, '2026-01-01')
  const work = () => [
    library.store.progress({}), library.store.unfinished({}), library.store.facets('2026-01-01'),
    checked.map(id => [...library.store.seen({ id })])
  ]
  const before = work()
  assert.equal(library.store.stocked(recent), true)

  library.reopen(toVersion3)
  assert.deepEqual(work(), before)
  const { played, scanned } = await practise(library.store, {}, 36)
  assertMixed(played)
  assert.ok(!scanned.some(id => checked.includes(id)), 'checked games are not searched again')
  assert.equal(new Set([compared.fen, fen, ...played.map(pick => pick.fen)]).size, 38)
  const cached = tally(played)['2025']
  assert.ok(cached >= 2 && cached <= 9, 'the old queue takes its share: ' + cached)
})

test('a recent queue waits for its turn during a scan and still serves without an engine', async t => {
  seedRandom(t)
  const { db, practice } = memory(t)
  addYears(db)
  while (db.practice.pending({ from: '2025-01-01' })) await scanNext(db.practice, { from: '2025-01-01' })
  practice.request(start({}))
  assert.equal(practice.request({ kind: 'next' }).kind, 'status', 'older games are checked before a waiting recent position appears')
  assert.equal((await settle(practice)).state, 'engine')
  assert.equal(practice.request({ kind: 'next' }).kind, 'pick')
})

test('a failed recheck upgrade rolls back and retry preserves the entire library and partial scans', async t => {
  const file = profile(t)
  const db = openLibrary(file)
  await scanGames(db, 'MMMMMMMM', 1)
  const store = db.practice
  for (const stage of ['complete', 'compare', 'save', 'ready', 'timed']) {
    const { fen } = store.claim({})
    if (stage === 'ready') continue
    store.attempt({ action: 'start', fen })
    if (stage === 'timed') continue
    store.attempt({ action: stage === 'save' ? stage : 'compare', fen, first: null, second: 'g1f3',
      confidence: 0, note: 'Keep this' }, '2026-01-01')
    if (stage === 'complete') store.attempt({ action: stage, fen, analysis })
  }
  const partial = store.pending({})
  store.checkpoint(partial, 1, new Chess().fen(), 'forced')
  db.close()

  using sql = new DatabaseSync(file)
  sql.exec(`
    PRAGMA user_version = 4;
    UPDATE practice SET outcome = CASE WHEN game_id % 2 THEN 'forced' ELSE 'decided' END, detail = NULL
      WHERE ply = 3 AND game_id NOT IN (SELECT game_id FROM claimed);
    INSERT INTO merged_pgn VALUES (1, 'pgn', 'original');
    CREATE TRIGGER interrupt BEFORE DELETE ON practice BEGIN SELECT raise(ABORT, 'interrupted'); END;
  `)
  const rows = query => sql.prepare('SELECT ' + query).all()
  const saved = () => [
    rows('id, source, provider_id, fingerprint, started, round, white, black, date, result, time_control, moves, pgn, user_sides, speed_label, speed FROM game'),
    ...['merged_pgn', 'claimed', 'attempt', 'shuffle'].map(table => rows('* FROM ' + table))
  ]
  const before = saved()
  const scans = rows('* FROM practice')
  assert.throws(() => openLibrary(file).close(), /interrupted/)
  assert.equal(sql.prepare('PRAGMA user_version').get().user_version, 4)
  assert.deepEqual(rows('* FROM practice'), scans)
  assert.deepEqual(saved(), before)
  sql.exec('DROP TRIGGER interrupt')
  const next = openLibrary(file)
  assert.deepEqual(next.practice.progress({}), { games: 9, completed: 5 })
  assert.equal(next.practice.seen(partial).size, 0)
  const pending = next.practice.pending({})
  next.practice.checkpoint(pending, pending.id === partial.id ? 1 : 3, new Chess().fen(), 'forced')
  next.close()
  const resumed = rows('* FROM practice')
  openLibrary(file).close()
  assert.deepEqual(rows('* FROM practice'), resumed)
  assert.deepEqual(saved(), before)
  assert.deepEqual(rows('* FROM pragma_foreign_key_check'), [])
})

test('finding mate counts as good play, the only legal move never does', async () => {
  for (const [line, last, expected] of [
    ['f3 e5 g4 Qh4#', 'd8h4', 'good'],
    ['e4 e5 Qh5 Nc6 Qxf7+ Kxf7', null, 'forced']
  ]) {
    const ply = line.split(' ').length
    let result
    const store = {
      seen: () => new Set([2, ...(ply === 6 ? [4] : [])]),
      checkpoint: (game, at, fen, decision) => { result = decision.verdict ?? decision },
      finish() {}
    }
    await scanGame(store, { id: 1, sides: 2, moves: line }, async () => {
      assert.ok(last)
      return [{ uci: last, unit: 'mate', value: 1 }, { uci: 'b8c6', unit: 'cp', value: 950 }]
    }, new AbortController().signal)
    assert.equal(result, expected)
  }
})

test('review agrees with practice when a winning move misses mate in one', async () => {
  const best = { uci: 'd8h4', unit: 'mate', value: 1 }
  for (const alternative of [{ unit: 'cp', value: 950 }, { unit: 'mate', value: 3 }]) {
    const played = { uci: 'b8c6', ...alternative }
    const ranking = [best, played]
    let pick
    await scanGame({
      seen: () => new Set([2]),
      checkpoint: (game, ply, fen, decision) => { pick = decision },
      finish() {}
    }, { id: 1, sides: 2, moves: 'f3 e5 g4 Nc6' }, async () => ranking, new AbortController().signal)
    assert.equal(pick.verdict, 'mistake')
    const analysis = ranking.map(({ uci, ...score }) => ({ uci, score, line: [uci] }))
    const { rows } = reviewRows(pick.fen, pick.side, { first: played, second: best }, pick.played.uci, analysis)
    assert.deepEqual(rows.map(row => row.grade), ['miss', 'best', 'miss', 'best'])
  }
})

test('recheck and Compare include the moves before a possible third occurrence', async t => {
  const library = reopenable(t)
  const line = 'Nf3 Nf6 Ng1 Ng8 Nf3 Nf6 Ng1 Ng8'
  library.db.add('pgn', game({ line, player: 'Bo' }))
  const even = ranking([2, 4, 6, 8], line)
  await scan(library.store, async query => (await even(query)).map(move => ({ ...move, value: 0 })))
  library.reopen('PRAGMA user_version = 4')
  const rank = ranking([], line)
  await scan(library.store, query => {
    assert.equal(query.history, 'g1f3 g8f6 f3g1 f6g8 g1f3 g8f6 f3g1')
    return rank(query)
  })
  const pick = library.store.claim({})
  assert.equal(pick.ply, 8)
  assert.equal(startAndCompare(library.store, pick).finished.played.history, 'g1f3 g8f6 f3g1 f6g8 g1f3 g8f6 f3g1')
})

test('a recapture stays well played but waits behind other good moves', async t => {
  const library = reopenable(t)
  t.mock.method(Math, 'random', () => 0)
  for (const [line, best] of [['e4 d5 exd5 Qxd5', [2, 4]], ['e4 e5 Nf3 Nc6', [2, 4]], ['d4 g5', []]]) {
    addGame(library.db, { player: 'Bo', line })
    await scan(library.store, ranking(best, line))
  }
  library.reopen("UPDATE practice SET priority = 4 WHERE game_id = 1 AND outcome = 'good'; PRAGMA user_version = 4")
  assert.equal(library.store.claim({}).played.san, 'Nc6')
  assert.equal(library.store.claim({}).played.san, 'Qxd5')
})

test('a mistake blocked by a claim cannot hide the next turn', async t => {
  const { db, store } = reopenable(t)
  const line = 'e4 e5 Nf3 Nc6 Bc4'
  addGame(db, { line })
  const rank = ranking([], line)
  await scan(store, async query => {
    const lines = await rank(query)
    if (query.only) lines[0].value = -100 * Number(query.fen.split(' ')[5])
    return lines
  })
  assert.equal(store.claim({}).ply, 5)
  assert.equal(store.claim({}).ply, 1)
  assert.equal(store.claim({}), null)
})

test('Resume prefers a calculation to a newer unstarted position', async t => {
  const { db, store } = reopenable(t)
  await scanGames(db, 'MM')
  const { fen } = store.claim(rapid)
  store.attempt({ action: 'start', fen })
  store.attempt({ action: 'save', fen, first: null, second: null, note: 'My draft', confidence: 0 })
  store.claim({ speeds: ['blitz'] })
  assert.equal(store.unfinished({}).note, 'My draft')
})

test('a merged copy keeps its place in the next round', async t => {
  let rank = 0
  t.mock.method(Math, 'random', () => rank += 0.1)
  const { db, store } = reopenable(t)
  db.add('pgn', game({ date: '?', clock: '600' }))
  db.add('pgn', game({ site: '?', clock: '600' }))
  addGame(db, { line: 'd4 d5 Nf3', clock: '1800' })
  await scan(store, ranking(), rapid)
  await scan(store, ranking([1], 'd4 d5 Nf3'), rapid)
  const first = store.claim(rapid)
  assert.equal(first.gameId, 2)
  startAndCompare(store, first)
  db.transaction(() => db.add('pgn', game({ clock: '600' })))
  assert.equal(store.claim(rapid).gameId, 3)
})

test('widening the filter mixes unplayed recent games back into this round', async t => {
  const { db, store } = reopenable(t)
  let rank = 0
  t.mock.method(Math, 'random', () => rank += 0.01)
  for (let i = 0; i < 16; i++) addGame(db, { date: i < 8 ? '2023.01.01' : '2025.01.01' })
  while (store.pending({})) await scanNext(store, {})
  const recent = { from: '2025-01-01' }
  const { played } = await practise(store, recent, 4)
  seedRandom(t)
  const practice = createPractice(store, '')
  practice.request(start({}))
  await setImmediate()
  const widened = await practise(store, {}, 6)
  assert.ok(widened.played.some(pick => pick.date === '2025-01-01'))
  assert.ok(widened.played.every(pick => !played.some(old => old.fen === pick.fen)))
  await practice.stop()
})

test('reopening the same selection keeps the ready reserve ahead of unchecked games', async t => {
  const library = reopenable(t)
  seedRandom(t)
  await scanGames(library.db, 'MMGMMGMMG', 36)
  const practice = createPractice(library.store, '')
  practice.request(start({}))
  await setImmediate()
  startAndCompare(library.store, library.store.claim({}, true))
  assert.ok(library.store.stocked({}))
  await practice.stop()
  library.reopen()
  const resumed = createPractice(library.store, '')
  resumed.request(start({}))
  await setImmediate()
  assert.ok(library.store.stocked({}))
  assert.equal(resumed.request({ kind: 'next' }).kind, 'pick')
  await resumed.stop()
})
