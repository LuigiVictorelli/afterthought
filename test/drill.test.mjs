import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import crypto from 'node:crypto'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import claude from '../build/claude.js'
import { createAnalyst } from '../build/analyst.js'
import { createCoach } from '../build/coach.js'
import { advance, decide, present, restore } from '../build/drill.js'
import engine, { startEngine, withEngine } from '../build/engine.js'
import { locate, positionAt, replay, sample } from '../build/position.js'
import { reviewRows, whiteScore } from '../build/review.js'
import { createSession } from '../build/session.js'
import { openStore } from '../build/storage.js'

const position = positionAt(sample.fen)
const { moves } = position
const ready = { kind: 'ready' }
const start = advance(ready, { kind: 'start', seconds: 5 }, 43, moves)
const root = sample.fen
const lock = { kind: 'lock', root, uci: 'f6e4' }
const compare = { kind: 'compare', root, uci: 'c5c4', confidence: 0, note: ' Plan ' }

test('only the first legal move strictly before the deadline counts', () => {
  assert.equal(start.deadline, 5043)
  const early = advance(start, lock, 5042.99, moves)
  assert.equal(early.first.san, 'Nxe4')
  assert.throws(() => advance(start, { ...lock, uci: 'f6f4' }, 5042, moves))
  assert.throws(() => advance(early, lock, 5042.995, moves))
  for (const time of [5043, 5044]) {
    assert.equal(advance(start, lock, time, moves).first, null)
  }
})

test('different first moves give identical calculation views and no early analysis', () => {
  const one = advance(start, lock, 50, moves)
  const two = advance(start, { ...lock, uci: 'c5c4' }, 51, moves)
  const view = state => present(state, position)
  const board = { side: 'b', root: sample.fen, last: null, moves }
  const draft = { second: null, confidence: null, note: '' }
  assert.deepEqual(view(ready), { kind: 'ready', side: 'b' })
  assert.deepEqual(view(start), { ...board, kind: 'timed', seconds: 5, deadline: 5043 })
  assert.deepEqual(view(one), view(two))
  assert.deepEqual(view(one), { ...board, ...draft, kind: 'calculate', timedOut: false })
  for (const confidence of [-25, '0', 1, 101]) {
    assert.throws(() => decide(one, { ...compare, confidence }, moves))
    assert.throws(() => advance(one, { ...compare, kind: 'draft', confidence }, 53, moves))
  }
  assert.throws(() => decide(one, { ...compare, confidence: null }, moves))
  assert.throws(() => decide(one, { ...compare, uci: null }, moves))
  assert.throws(() => decide(one, { ...compare, uci: 'a1a8' }, moves))
  const choices = decide(one, compare, moves)
  assert.equal(choices.confidence, 0)
  assert.equal(choices.note, 'Plan')
  assert.equal(choices.first.san, 'Nxe4')
  assert.equal(choices.second.san, 'c4')
})

const unplayed = { fen: sample.fen, last: null, started: false, first: null, second: null, confidence: null, note: '', finished: null }
const analysis = ['c6e4', 'c5d4', 'c5c4', 'f6e4'].map((uci, i) =>
  ({ uci, score: { unit: 'cp', value: 40 - 200 * i }, line: [uci] }))

function open(saver, { clock = () => 0, analyze = async () => analysis, saved = unplayed } = {}) {
  const session = createSession(clock, analyze)
  session.show(saved, {
    start: async () => {}, save: async () => {}, compare: async () => sample.played, complete: async () => {}, ...saver
  })
  return session
}

test('the clock starts after the start is saved and a move counts from the moment it arrives', async () => {
  let now = 1000
  const [started, saved] = [Promise.withResolvers(), Promise.withResolvers()]
  const session = open({ start: () => started.promise, save: () => saved.promise }, { clock: () => now })
  const starting = session.send({ kind: 'start', seconds: 5 })
  assert.deepEqual(session.view(), { kind: 'ready', side: 'b', sample: false }, 'the board waits for the save')
  await assert.rejects(session.send({ kind: 'load' }))
  now = 9000
  started.resolve()
  assert.equal((await starting).deadline, 14000)
  now = 13999
  const locking = session.send(lock)
  now = 60000
  saved.resolve()
  assert.equal((await locking).timedOut, false)
  assert.equal((await session.send({ kind: 'recall' })).first.uci, 'f6e4')
})

test('choices survive every failed save and reach storage before analysis', async () => {
  const log = []
  let failing = 'start'
  const step = (name, reply) => async (...args) => {
    if (failing === name) throw Error('disk')
    log.push([name, ...args])
    return reply
  }
  const session = open({
    start: step('start'), save: step('save'), compare: step('compare', sample.played), complete: step('complete')
  }, { analyze: step('analyze', analysis) })
  const send = command => session.send(command)
  const kinds = () => log.map(([name]) => name)

  assert.deepEqual(await send({ kind: 'start', seconds: 5 }), { kind: 'writeFailed' })
  assert.equal(session.view().kind, 'ready')
  failing = 'save'
  await send({ kind: 'start', seconds: 5 })
  assert.equal((await send(lock)).unsaved, true)
  const draft = { kind: 'draft', root, uci: 'c5c4', confidence: null, note: '' }
  assert.equal((await send(draft)).unsaved, true)
  failing = 'compare'
  assert.equal((await send({ ...draft, confidence: 25 })).unsaved, false)
  assert.equal(log.at(-1)[1], 'f6e4', 'a later save carries the first move')
  assert.deepEqual(await send(compare), { kind: 'writeFailed' })
  assert.equal(session.view().kind, 'calculate')
  failing = 'analyze'
  const failed = await send(compare)
  assert.equal(failed.kind, 'failed')
  assert.deepEqual(failed.rows.map(row => [row.san, row.score, row.grade]), [['Nxe4', null, null], ['c4', null, null], ['cxd4', null, null]])
  assert.deepEqual(kinds(), ['start', 'save', 'compare'])
  failing = 'complete'
  assert.equal((await send({ kind: 'analyze' })).storageError, true)
  failing = null
  assert.equal((await send({ kind: 'analyze' })).kind, 'review')
  assert.deepEqual(kinds(), ['start', 'save', 'compare', 'analyze', 'analyze', 'complete'])
  assert.deepEqual(log[3].slice(1, 4), [sample.fen, sample.played, ['f6e4', 'c5c4']])
})

test('a retry writes the newest draft and only its own save clears the unsaved mark', async () => {
  const writes = []
  let stored = ''
  const session = open({ save: (_first, { note }) => {
    const { promise, resolve, reject } = Promise.withResolvers()
    writes.push({ fail: () => reject(Error('locked')), land: () => { stored = note; resolve() } })
    return promise
  } })
  const edit = note => session.send({ kind: 'draft', root, uci: 'c5c4', confidence: null, note })
  await session.send({ kind: 'start', seconds: 5 })
  const locking = session.send(lock)
  writes.shift().land()
  assert.equal((await locking).unsaved, false)
  assert.equal(session.unsaved(), false)

  const edits = [edit('older'), edit('newest')]
  assert.equal(session.unsaved(), true, 'an edit on its way to storage is not saved yet')
  writes.shift().land()
  await edits[0]
  assert.equal(session.unsaved(), true, 'an older save says nothing about the newest edit')
  writes.shift().fail()
  assert.equal((await edits[1]).unsaved, true)
  assert.equal(session.view().unsaved, true)

  const retry = session.send({ kind: 'save' })
  writes.shift().land()
  assert.deepEqual(await retry, { unsaved: false })
  assert.equal(stored, 'newest')
  assert.equal(session.unsaved(), false)
  assert.deepEqual(await session.send({ kind: 'save' }), { unsaved: false })
  assert.equal(writes.length, 0, 'a stored draft is not written again')
})

test('a draft made for one position is never accepted or retried for another', async () => {
  const session = createSession(() => 0, async () => analysis)
  const stored = { a: [], b: [] }
  let locked = false
  const saverFor = name => ({
    start: async () => {}, complete: async () => {}, compare: async () => assert.fail('a misplaced Compare was stored'),
    save: async (first, { second, note }) => {
      if (locked) throw Error('locked')
      stored[name].push([first, second?.uci ?? null, note])
    }
  })
  // The same moves are legal in both positions, so only their identity can tell them apart.
  const [a, b] = ['4k3/8/8/8/8/8/P7/4K3 w - - 0 1', '4k3/7p/8/8/8/8/P7/4K3 w - - 0 1']
  const saved = { ...unplayed, started: true, first: 'a2a3' }
  const draft = { kind: 'draft', uci: 'a2a4', confidence: 50 }
  session.show({ ...saved, fen: a, note: 'A' }, saverFor('a'))
  await session.send({ ...draft, root: a, note: 'A edited' })
  session.show({ ...saved, fen: b, note: 'B' }, saverFor('b'))
  const before = session.view()

  locked = true
  for (const root of [a, undefined]) {
    await assert.rejects(session.send({ ...draft, root, note: 'A, late' }))
    await assert.rejects(session.send({ ...draft, kind: 'compare', root, note: 'A, late' }))
  }
  assert.deepEqual(session.view(), before)
  locked = false
  assert.deepEqual(await session.send({ kind: 'save' }), { unsaved: false })
  assert.deepEqual(stored, { a: [['a2a3', 'a2a4', 'A edited']], b: [] })

  locked = true
  assert.equal((await session.send({ ...draft, root: b, note: 'B edited' })).unsaved, true)
  await assert.rejects(session.send({ ...draft, root: a, note: 'A, later' }))
  locked = false
  assert.deepEqual(await session.send({ kind: 'save' }), { unsaved: false })
  assert.deepEqual(stored.b, [['a2a3', 'a2a4', 'B edited']])

  session.show({ ...unplayed, fen: a }, saverFor('a'))
  await session.send({ kind: 'start', seconds: 5 })
  await assert.rejects(session.send({ kind: 'lock', root: b, uci: 'a2a3' }))
  assert.equal(session.view().kind, 'timed', 'a first move for another position leaves the clock running')
})

test('nothing before Compare names the game move, and other positions cannot interrupt the clock', async () => {
  const session = open({})
  const refused = async (...kinds) => {
    for (const kind of kinds) await assert.rejects(session.send({ ...compare, seconds: 5, kind }), kind)
  }
  const keys = view => Object.keys(view).sort().join()
  await refused('lock', 'draft', 'compare', 'analyze', 'recall', 'retry')
  const timed = await session.send({ kind: 'start', seconds: 5 })
  assert.equal(keys(timed), 'deadline,kind,last,moves,root,sample,seconds,side')
  await refused('start', 'draft', 'compare', 'analyze', 'recall')
  assert.throws(() => session.replacePosition(async () => session.show(unplayed, {})))
  const calculate = await session.send(lock)
  assert.equal(keys(calculate), 'confidence,kind,last,moves,note,root,sample,second,side,timedOut,unsaved')
  await refused('start', 'lock', 'analyze')
  assert.equal(session.view().kind, 'calculate')
})

test('a saved attempt reopens where it stopped', () => {
  const started = { ...unplayed, started: true }
  const chosen = { ...started, first: 'f6e4', second: 'c5c4', confidence: 0, note: 'Plan' }
  const played = { played: sample.played, analysis: null }
  assert.equal(restore(unplayed, moves).kind, 'ready')
  assert.equal(present(restore(started, moves), position).timedOut, true, 'a locked timeout is a calculation')
  const calculate = present(restore(chosen, moves), position)
  assert.deepEqual([calculate.second, calculate.confidence, calculate.note], ['c5c4', 0, 'Plan'])
  assert.equal(restore({ ...chosen, finished: played }, moves).kind, 'pending')
  assert.equal(restore({ ...chosen, finished: { ...played, analysis } }, moves).kind, 'review')
})

test('reviews grade each move, show scores for White and put the best line last', () => {
  assert.deepEqual([25, -150, 0].map(value => whiteScore({ unit: 'cp', value }, 'w')), ['+0.25', '-1.50', '0.00'])
  assert.deepEqual([25, -150, 0].map(value => whiteScore({ unit: 'cp', value }, 'b')), ['-0.25', '+1.50', '0.00'])
  assert.deepEqual([3, -12].map(value => whiteScore({ unit: 'mate', value }, 'w')), ['#3', '#-12'])
  assert.deepEqual([3, -12].map(value => whiteScore({ unit: 'mate', value }, 'b')), ['#-3', '#12'])
  const choices = { first: moves.find(move => move.uci === 'f6e4'), second: moves.find(move => move.uci === 'c5c4') }
  const { rows } = reviewRows(sample.fen, 'b', choices, 'c5d4', analysis)
  assert.deepEqual(rows.map(row => [row.san, row.score, row.grade]),
    [['Nxe4', '+5.60', 'miss'], ['c4', '+3.60', 'miss'], ['cxd4', '+1.60', 'miss'], ['Bxe4', '-0.40', 'best']])
  const others = analysis.map(row => ({ ...row, score: { unit: 'cp', value: row.uci === 'c5d4' ? 39 : row.score.value } }))
  assert.equal(reviewRows(sample.fen, 'b', choices, 'c5d4', others).rows[2].grade, 'good')
  assert.equal(reviewRows(sample.fen, 'b', choices, 'c6e4', analysis).rows[2].grade, 'best')
})

test('boards face either side and offer captures and every promotion', () => {
  const white = positionAt('6nr/7P/8/8/8/8/k7/6K1 w - - 0 1', 'a7a6')
  assert.deepEqual([white.side, white.last], ['w', 'a7a6'])
  assert.deepEqual(white.moves.filter(move => move.uci.startsWith('h7')).map(move => move.uci).sort(),
    ['h7g8b', 'h7g8n', 'h7g8q', 'h7g8r'])
  assert.equal(white.moves.find(move => move.uci === 'h7g8n').san, 'hxg8=N')
})

test('a different immediate checkmate earns Good', () => {
  const root = '7k/5K2/8/8/8/8/8/6Q1 w - - 0 1'
  const analysis = ['g1g7', 'g1h2'].map(uci => ({ uci, line: [uci], score: { unit: 'mate', value: 1 } }))
  const { rows } = reviewRows(root, 'w', { first: null, second: analysis[0] }, 'g1h2', analysis)
  assert.deepEqual([rows[2].san, rows[2].grade], ['Qh2#', 'good'])
})

// Answers the UCI handshake. Each test prints the search output itself.
function fakeEngines(t) {
  const engines = []
  t.mock.method(crypto, 'createHash', () => ({
    update() {}, digest: () => '45bc8e4969147db9c2eb533810637994619bff0eacc81ccfd9854394901bcbd0'
  }))
  const reads = t.mock.method(fs, 'createReadStream', () => [])
  t.mock.method(childProcess, 'spawn', () => {
    const child = new EventEmitter()
    child.stdout = new PassThrough()
    child.stdin = new PassThrough()
    const engine = {
      commands: [], alive: true, searching: false,
      get search() { return this.commands.findLast(command => command.startsWith('go ')) ?? '' },
      print: rows => child.stdout.write(rows.join('\n') + '\n'),
      // Every line is [move, score] or [move, score, depth], where the depth differs in a mixed group.
      depth(depth, lines) {
        this.print(lines.map(([move, score, own = depth], i) => `info depth ${own} seldepth 9 multipv ${i + 1} score ${score} nodes 1 pv ${move}`))
      },
      finish(move) {
        this.searching = false
        this.print([`bestmove ${move} ponder a7a6`])
      }
    }
    child.kill = () => {
      engine.alive = false
      child.stdout.end()
      child.emit('close')
    }
    child.stdin.on('data', data => {
      for (const command of data.toString().trim().split('\n')) {
        engine.commands.push(command)
        if (command === 'uci') engine.print(['uciok'])
        if (command === 'isready') engine.print(['readyok'])
        if (command.startsWith('go ')) engine.searching = true
        if (command === 'stop' && engine.searching) engine.finish('a2a3')
        if (command === 'quit') child.kill()
      }
    })
    engines.push(engine)
    return child
  })
  return { engines, reads }
}
const settled = async () => { for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve)) }
const idle = () => new AbortController().signal

test('a depth counts only when one group holds every line at that depth without a bound', async t => {
  const { engines } = fakeEngines(t)
  const { search } = await startEngine(process.execPath, idle(), true)
  const seen = []
  const result = search({ fen: sample.fen, depth: 16, count: 3, onDepth: (depth, lines) => seen.push([depth, ...lines.map(({ value }) => value)]) })
  await settled()
  const [engine] = engines
  engine.depth(14, [['a', 'cp 9'], ['b', 'cp 8'], ['c', 'cp 7']])
  engine.depth(15, [['a', 'cp 99'], ['b', 'cp 8', 14], ['c', 'cp 7', 14]])
  engine.depth(15, [['a', 'cp 19'], ['b', 'cp 18'], ['c', 'cp 7', 14]])
  engine.depth(15, [['a', 'cp 19'], ['b', 'cp 18 lowerbound'], ['c', 'cp 17']])
  await settled()
  assert.deepEqual(seen, [[14, 9, 8, 7]])
  engine.depth(15, [['a', 'cp 19'], ['b', 'cp 18'], ['c', 'cp 17']])
  engine.depth(15, [['a', 'cp 1'], ['b', 'cp 1'], ['c', 'cp 1']])
  engine.depth(16, [['b', 'cp 29'], ['a', 'cp 28'], ['c', 'mate -7']])
  engine.finish('b')
  assert.deepEqual((await result).map(({ uci, unit }) => [uci, unit]), [['b', 'cp'], ['a', 'cp'], ['c', 'mate']])
  assert.deepEqual(seen, [[14, 9, 8, 7], [15, 19, 18, 17], [16, 29, 28, -7]])
})

test('a stopped search drains before the next one starts on the same process', async t => {
  const { engines } = fakeEngines(t)
  const { search } = await startEngine(process.execPath, idle(), true)
  const stop = new AbortController()
  const seen = []
  const first = search({ fen: 'one', depth: 30, count: 1, signal: stop.signal, onDepth: depth => seen.push(depth) })
  await settled()
  const [engine] = engines
  engine.depth(1, [['a', 'cp 1']])
  await settled()
  stop.abort()
  engine.depth(2, [['a', 'cp 1']])
  const second = search({ fen: 'two', depth: 1, count: 1 })
  assert.ok(!engine.commands.includes('position fen two'))
  await assert.rejects(first, { name: 'AbortError' })
  await settled()
  engine.depth(1, [['b', 'cp 2']])
  engine.finish('b')
  assert.equal((await second)[0].uci, 'b')
  assert.deepEqual(seen, [1])
  assert.equal(engines.length, 1)
  assert.deepEqual(engine.commands.filter(command => /^(?:stop|position|ucinewgame)/.test(command)), ['position fen one', 'stop', 'position fen two'])
})

test('past ten million nodes only the last ranking of a depth counts', async t => {
  const { engines } = fakeEngines(t)
  const { search } = await startEngine(process.execPath, idle(), true)
  const seen = []
  const result = search({ fen: sample.fen, depth: 27, count: 2, onDepth: (depth, lines) => seen.push([depth, ...lines.map(({ uci }) => uci)]) })
  await settled()
  const [engine] = engines
  const deep = (depth, moves) => engine.print(moves.map((move, i) =>
    `info depth ${depth} seldepth 40 multipv ${i + 1} score cp ${50 - i} nodes 10000001 nps 1 pv ${move}`))
  deep(25, ['a', 'b'])
  deep(25, ['c', 'a'])
  engine.print(['info depth 25 currmove a currmovenumber 1'])
  await settled()
  assert.deepEqual(seen, [], 'a full group can still be unfinished')
  engine.print(['info depth 26 currmove a currmovenumber 1'])
  await settled()
  assert.deepEqual(seen, [[25, 'c', 'a']])
  deep(26, ['c', 'a'])
  deep(27, ['a', 'c'])
  deep(27, ['b', 'c'])
  engine.finish('b')
  assert.deepEqual((await result).map(({ uci }) => uci), ['b', 'c'])
  assert.deepEqual(seen, [[25, 'c', 'a'], [26, 'c', 'a'], [27, 'b', 'c']])
})

test('silence stops the scan’s Stockfish but never a live search', async t => {
  const { engines } = fakeEngines(t)
  const live = await startEngine(process.execPath, idle(), true)
  const scan = await startEngine(process.execPath, idle())
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const deep = live.search({ fen: 'one', depth: 30, count: 1 })
  const failed = assert.rejects(scan.search({ fen: 'one', depth: 10, count: 1 }), /Engine stopped/)
  await settled()
  t.mock.timers.tick(30000)
  await failed
  assert.deepEqual(engines.map(({ alive }) => alive), [true, false])
  t.mock.timers.tick(600000)
  engines[0].depth(30, [['a', 'cp 1']])
  engines[0].finish('a')
  assert.equal((await deep)[0].uci, 'a')
})

test('the scan sends Stockfish the same commands as before', async t => {
  const { engines } = fakeEngines(t)
  const ranked = withEngine(process.execPath, idle(), async search => {
    await search({ fen: 'one', depth: 10, count: 2, history: 'e2e4' })
    return search({ fen: 'one', depth: 10, count: 1, only: ['c'], history: 'e2e4' })
  })
  await settled()
  const [engine] = engines
  engine.depth(10, [['a', 'cp 2'], ['b', 'cp 1']])
  engine.finish('a')
  await settled()
  engine.depth(10, [['c', 'cp 0']])
  engine.finish('c')
  assert.equal((await ranked)[0].uci, 'c')
  assert.deepEqual(engine.commands, ['uci', 'setoption name Threads value 1', 'setoption name Hash value 32',
    'ucinewgame', 'setoption name MultiPV value 2', 'isready', 'position startpos moves e2e4', 'go depth 10',
    'setoption name MultiPV value 1', 'isready', 'position startpos moves e2e4', 'go depth 10 searchmoves c', 'quit'])
})

const top = [['c6e4', 'cp 60'], ['c5d4', 'cp 50'], ['a7a5', 'cp 40']]
const picked = [['c5d4', 'cp 48'], ['c5c4', 'cp 45'], ['f6e4', 'cp -20']]
const homeAddress = { ply: 0, path: [] }

// A finished sample comparison, with its two engines still searching.
async function improving(t) {
  const fake = fakeEngines(t)
  const analyst = createAnalyst(process.execPath)
  t.after(analyst.reset)
  const writes = []
  let locked = false
  const session = createSession(() => 0, analyst.compare, analyst.reset)
  session.show({ ...unplayed, started: true, first: 'f6e4', second: 'c5c4', confidence: 50 }, {
    compare: async () => sample.played, save: async () => {}, start: async () => {}, reset: async () => {},
    complete: async analysis => {
      if (locked) throw Error('locked')
      writes.push(analysis)
    }
  })
  const comparing = session.send({ ...compare, confidence: 50 })
  await settled()
  const both = depth => {
    fake.engines.at(-2).depth(depth, top)
    fake.engines.at(-1).depth(depth, picked)
    return settled()
  }
  const watch = (depth, address = homeAddress) => analyst.send(session.review(), { kind: 'watch', depth, ...address })
  return { ...fake, analyst, session, writes, comparing, both, watch, lock: value => { locked = value } }
}

test('Compare opens at depth 14 and every later result keeps all rows at one depth', async t => {
  const { engines, session, comparing, both, watch, writes } = await improving(t)
  const [every, compared] = engines
  assert.deepEqual([every.search, compared.search], ['go depth 30', 'go depth 30 searchmoves f6e4 c5c4 c5d4'])
  await both(13)
  every.depth(14, top)
  await settled()
  assert.equal(session.review(), null)
  compared.depth(14, picked)
  const view = await comparing
  assert.deepEqual([view.kind, view.depth, view.lines.map(line => line.score)], ['review', 14, ['-0.60', '-0.50', '-0.40']])
  assert.deepEqual(view.lines[0].moves, ['Bxe4'])
  assert.deepEqual(view.rows.map(row => [row.san, row.score]), [['Nxe4', '+0.20'], ['c4', '-0.40'], ['cxd4', '-0.50'], ['Bxe4', '-0.60']],
    'a move outside the three lines never outranks them, and a listed one keeps its score there')
  assert.equal(writes.length, 1)

  const next = watch(14)
  compared.depth(15, picked)
  await settled()
  assert.equal(session.view().depth, 14, 'one engine alone changes nothing')
  every.depth(15, [['c5d4', 'cp 70'], ...top.filter(([move]) => move !== 'c5d4')])
  const reply = await next
  assert.deepEqual([reply.kind, reply.depth, reply.lines[0].score, reply.rows[3].san, reply.rows[2].grade], ['lines', 15, '-0.70', 'cxd4', 'best'])
  const { depth, lines, rows } = session.view()
  assert.deepEqual({ kind: 'lines', depth, lines, rows }, reply)
  assert.deepEqual(writes.at(-1).map(row => row.depth), [15, 15, 15, 15, 15])
  assert.equal((await watch(0)).depth, 15, 'a known result answers at once')
  assert.equal(engines.length, 2)
})

test('Compare pauses away from the practice position and goes on when the player returns', async t => {
  const { engines, analyst, session, comparing, both, watch } = await improving(t)
  const [every, compared] = engines
  await both(14)
  await comparing
  const old = watch(14)
  const away = watch(0, { ply: 0, path: ['c4'] })
  assert.deepEqual(await old, { kind: 'passed' })
  await settled()
  assert.ok(every.searching && !compared.searching)
  every.depth(1, [['a3a4', 'cp 5'], ['h2h3', 'cp 4'], ['g2g3', 'cp 3']])
  assert.deepEqual(await away, { kind: 'lines', depth: 1, lines: [['+0.05', 'a4'], ['+0.04', 'h3'], ['+0.03', 'g3']].map(([score, ...moves]) => ({ score, moves })) })
  const searches = every.commands.length
  const again = watch(1, { ply: 0, path: ['c4'] })
  await settled()
  assert.equal(every.commands.length, searches, 'the same position keeps its search')

  const back = watch(14)
  assert.deepEqual(await again, { kind: 'passed' })
  await settled()
  await both(14)
  assert.equal(session.view().depth, 14)
  await both(15)
  assert.deepEqual([(await back).depth, session.view().depth, engines.length], [15, 15, 2])

  const finished = watch(1, { ply: 0, path: ['c4'] })
  await settled()
  every.depth(30, [['a3a4', 'cp 5'], ['h2h3', 'cp 4'], ['g2g3', 'cp 3']])
  every.finish('a3a4')
  assert.equal((await finished).depth, 30)
  const home = watch(15)
  await settled()
  assert.ok(every.searching && compared.searching)
  const done = watch(30, { ply: 0, path: ['c4'] })
  assert.deepEqual(await home, { kind: 'passed' })
  await settled()
  assert.ok(!every.searching && !compared.searching, 'a position that is already finished pauses Compare too')
  await analyst.send(session.review(), { kind: 'leave' })
  assert.deepEqual(await done, { kind: 'passed' })
})

test('leaving stops engines even while they start, and a dead engine is replaced', async t => {
  const { engines, reads, analyst, session, comparing, both, watch } = await improving(t)
  await both(14)
  await comparing
  const waiting = watch(14)
  await analyst.send(session.review(), { kind: 'leave' })
  assert.deepEqual(await waiting, { kind: 'passed' })
  assert.ok(engines.every(engine => !engine.alive))

  const hash = Promise.withResolvers()
  reads.mock.mockImplementation(() => [hash.promise])
  const starting = watch(14)
  await analyst.send(session.review(), { kind: 'leave' })
  hash.resolve()
  assert.deepEqual(await starting, { kind: 'passed' })
  await settled()
  assert.equal(engines.length, 2, 'an engine stopped before its launch never runs')

  reads.mock.restore()
  t.mock.method(fs, 'createReadStream', () => [])
  const broken = watch(14)
  await settled()
  engines[3].finish('a2a3')
  assert.deepEqual(await broken, { kind: 'error' })
  assert.ok(engines.every(engine => !engine.alive))
  const fresh = watch(14)
  await settled()
  await both(15)
  assert.equal((await fresh).depth, 15)
  await session.send({ kind: 'retry' })
  assert.ok(engines.every(engine => !engine.alive), 'another attempt stops them too')
})

test('quitting cancels Compare while its engines start', async t => {
  const { analyst, engines, comparing } = await improving(t)
  analyst.reset()
  assert.equal((await comparing).kind, 'failed')
  assert.ok(engines.every(engine => !engine.alive))
})

test('a failed write of a deeper result is retried and never holds the player or shows as a draft', async t => {
  const { session, comparing, both, writes, lock } = await improving(t)
  await both(14)
  await comparing
  lock(true)
  await both(15)
  await both(16)
  assert.deepEqual([writes.length, session.unsaved('review'), session.unsaved(), 'unsaved' in session.view()], [1, true, false, false])
  assert.deepEqual(await session.send({ kind: 'save' }), { unsaved: false })
  lock(false)
  const other = { ...unplayed, fen: '4k3/8/8/8/8/8/P7/4K3 w - - 0 1' }
  await session.replacePosition(async () => session.show(other, { complete: () => assert.fail('a late result reached another position') }))
  assert.deepEqual(writes.map(([{ depth }]) => depth), [14, 16])
  await both(17)
  assert.equal(writes.length, 2)
  assert.equal(session.view().kind, 'ready')
})

test('a brief lock while the player moves on does not cost the deepest result', async t => {
  const { session, comparing, both, writes, lock } = await improving(t)
  await both(14)
  await comparing
  for (const [depth, locked] of [[29, 250], [30, 985]]) {
    lock(true)
    await both(depth)
    const left = session.replacePosition(async () => {})
    setTimeout(lock, locked, false)
    await left
    assert.equal(writes.at(-1)[0].depth, depth, `a lock of ${locked} ms`)
  }
})

test('a comparison read back from storage keeps its scores while its lines go deeper', async t => {
  const { engines } = fakeEngines(t)
  const store = openStore(':memory:')
  const choices = { first: null, second: moves.find(move => move.uci === 'c5c4'), confidence: 50, note: '' }
  for (const depth of [undefined, 16]) {
    store.save(choices)
    store.complete(analysis.map(row => ({ ...row, ...depth && { depth } })))
    const analyst = createAnalyst(process.execPath)
    t.after(analyst.reset)
    const session = createSession(() => 0, analyst.compare, analyst.reset)
    const before = session.show(store.load(), {})
    assert.deepEqual([before.depth, before.lines.length], depth ? [16, 3] : [14, 1])
    const watch = depth => analyst.send(session.review(), { kind: 'watch', ply: 0, path: [], depth })
    assert.deepEqual(await watch(0), { kind: 'lines', depth: before.depth, lines: before.lines })
    const deeper = watch(before.depth)
    await settled()
    const engine = engines.at(-1)
    assert.equal(engine.search, 'go depth 30')
    engine.depth(before.depth, top)
    engine.depth(before.depth + 1, top)
    assert.deepEqual((({ depth, rows }) => [depth, rows])(await deeper), [before.depth + 1, undefined])
    assert.deepEqual(session.view(), before)
    analyst.reset()
  }
  assert.equal(engines.length, 2)
  store.close()
})

test('one position has one address, and only the real game or tried moves can end it', () => {
  const shuffle = 'g1f3 g8f6 f3g1 f6g8'
  const line = `${shuffle} ${shuffle} e2e4 e7e5`.split(' ')
  const steps = replay(undefined, line)
  const at = (length, ply, path = [], drawn = true) =>
    locate({ root: steps[3].fen, record: { ply: 4, steps: steps.slice(0, length), clocks: [], times: [], name: null, drawn } }, { ply, path })
  assert.deepEqual([at(10, 4, ['Nf3', 'Nf6', 'e4']), at(10, 6, ['e4'])].map(place => [place.key, place.fen]), Array(2).fill(['6 e4', at(10, 6, ['e4']).fen]))
  assert.deepEqual([at(10, 4).home, at(10, 3, ['Ng8']).home, at(10, 5).home], [true, true, false])
  assert.equal(at(8, 8).over, 'Draw', 'the game ended on the third repetition')
  assert.equal(at(8, 4, ['Nf3', 'Nf6', 'Ng1', 'Ng8']).over, 'Draw')
  assert.equal(at(8, 8, [], false).over, null, 'a player who lost on time did not draw')
  assert.equal(at(10, 8).over, null, 'the players went on')
  assert.equal(at(10, 4, ['Nc3', 'Nf6', 'Nb1', 'Ng8']).over, 'Draw', 'tried moves repeat boards of the game')
  assert.equal(at(10, 6, ['e4']).history, 'g1f3 g8f6 f3g1 f6g8 g1f3 g8f6 e2e4')
  for (const ply of [-1, 11, .5, '1', null]) assert.throws(() => at(10, ply), /invalid/)
  const mate = 'rnbqkbnr/pppp1ppp/8/4p3/6P1/5P2/PPPPP2P/RNBQKBNR b KQkq - 0 2'
  assert.equal(locate({ root: mate }, { ply: 0, path: ['Qh4+'] }).over, 'Checkmate')
  assert.throws(() => locate({ root: mate }, { ply: 0, path: ['Qh4+', 'a3'] }), /invalid/)
  assert.throws(() => locate({ root: mate }, { ply: 1, path: [] }), /invalid/, 'the sample has no real game')
  assert.equal(locate({ root: '7k/8/8/8/8/8/8/K7 w - - 0 1' }, { ply: 0, path: ['Kb2', 'Kg7'] }).over, 'Draw')
})

test('Ask starts at the practice position or the open game position and sends nothing private', async t => {
  const steps = replay(undefined, 'e4 e5 Nf3 Nc6 Bb5 a6'.split(' '))
  const root = steps[1].fen
  const review = {
    root, rows: [null, { score: '+0.30', steps: replay(root, ['g1f3']) }], depth: 16, lines: [{ score: '+0.30', moves: ['Nf3'] }],
    name: 'Secret', note: 'Secret', confidence: 75, record: { ply: 2, steps, clocks: [], times: [], name: 'Secret', drawn: false }
  }
  const known = { depth: 22, lines: [{ score: '+0.40', moves: ['Bb5'] }] }
  const coach = createCoach('', place => place.key === '4' ? known : undefined)
  const prompts = []
  let show = 'Nf3'
  t.mock.method(claude, 'claude', async (_signal, { prompt }) => {
    prompts.push(JSON.parse(prompt))
    return 'ANSWER Develop first.\nSHOW ' + show
  })
  const ask = (ply, path = []) => coach.send(review, { kind: 'ask', ply, path, question: 'Why?', model: 'Opus', effort: 'Low' })
  assert.deepEqual(await ask(2), { kind: 'answer', ply: 2, answer: 'Develop first.', lines: [['Nf3']] })
  await ask(4)
  show = 'c5 Nf3'
  assert.deepEqual(await ask(1), { kind: 'answer', ply: 1, answer: 'Develop first.', lines: [['c5', 'Nf3']] })
  const [home, later, earlier] = prompts
  assert.deepEqual([home.root, home.path, home.stockfish, 'practicePosition' in home], [root, [], { depth: 16, lines: review.lines }, false])
  assert.deepEqual([later.root, later.path, later.stockfish], [root, ['Nf3', 'Nc6'], known])
  assert.deepEqual([earlier.root, earlier.practicePosition, earlier.path, 'stockfish' in earlier], [steps[0].fen, root, [], false])
  assert.deepEqual([later.history.map(turn => turn.root), earlier.history.map(turn => turn.root)], [[undefined], [root, root]])
  assert.equal(home.playerSide, 'White')
  assert.doesNotMatch(JSON.stringify(prompts), /Secret|75/)
  assert.equal((await ask(7)).reason, 'invalid')
})

// Answers as Claude in a review of a real game, after the lines in `play` were sent to be checked.
async function askInGame(t, { moves, practice, drawn = true, ply = practice, path = [], play = [], show }) {
  t.mock.restoreAll()
  const steps = replay(undefined, moves.split(' '))
  const checked = [], searched = []
  t.mock.method(claude, 'claude', async (_signal, { check }) => {
    if (play.length) checked.push(...await check(play))
    return 'ANSWER Look here.\nSHOW ' + show
  })
  t.mock.method(engine, 'withEngine', (_exe, _signal, work) => work(async query => {
    searched.push(query.history)
    return [{ unit: 'cp', value: 29, uci: 'a2a3', pv: [] }]
  }))
  const review = {
    root: steps[practice - 1].fen, rows: [], depth: 14, lines: [],
    record: { ply: practice, steps, clocks: [], times: [], name: null, drawn }
  }
  const reply = await createCoach('', () => undefined).send(review, { kind: 'ask', ply, path, question: 'Why?', model: 'Opus', effort: 'Low' })
  return { ...reply, scores: checked.map(({ score }) => score), searched }
}
const knights = 'Nf3 Nf6 Ng1 Ng8'

test('Claude’s check counts the repetitions from before the practice position', async t => {
  const moves = `${knights} e4 e5`
  const { scores, searched } = await askInGame(t, { moves, practice: 4, play: ['Nc3 Nf6 Nb1 Ng8', 'Nc3 Nf6 Nb1', 'ROOT'], show: 'e4' })
  assert.deepEqual(scores, ['Draw', '-0.29', '+0.29'])
  const before = 'g1f3 g8f6 f3g1 f6g8'
  assert.deepEqual(searched, [before + ' b1c3 g8f6 c3b1', before], 'Stockfish gets every move so far')
})

test('Claude’s line stops at a draw that ended the game', async t => {
  const moves = `${knights} ${knights}`
  const repeated = knights.split(' ')
  const lines = async asked => (await askInGame(t, { moves, practice: 4, ...asked })).lines
  assert.deepEqual(await lines({ show: knights + ' e4' }), [repeated], 'after the real game')
  assert.deepEqual(await lines({ show: 'Nc3 Nf6 Nb1 Ng8 e4 | e4 e5' }), [['Nc3', 'Nf6', 'Nb1', 'Ng8'], ['e4', 'e5']], 'after tried moves')
  assert.deepEqual((await askInGame(t, { moves, practice: 4, play: [knights + ' e4'], show: 'e4' })).scores, ['Draw'])
  // The players went on in one game, and one of them lost on time in the other.
  assert.deepEqual(await lines({ moves: moves + ' d4 d5', show: knights + ' e4' }), [[...repeated, 'e4']])
  assert.deepEqual(await lines({ moves: moves + ' d4 d5', practice: 8, show: 'e4' }), [['e4']])
  assert.deepEqual(await lines({ drawn: false, ply: 8, show: knights + ' e4' }), [[...repeated, 'e4']])
})

test('Claude’s lines that part only after a draw appear once', async t => {
  const lines = async show => (await askInGame(t, { moves: `${knights} ${knights}`, practice: 4, show })).lines
  assert.deepEqual(await lines(`${knights} e4 | ${knights} d4 d5`), [knights.split(' ')])
  assert.deepEqual(await lines(`${knights} e4 | Nf3 Nf6 e4`), [knights.split(' '), ['Nf3', 'Nf6', 'e4']], 'lines that part before the draw')
})

test('Claude’s line that only goes on from a draw on the board is left out', async t => {
  // King and knight against king, too far from the practice position to start there.
  const moves = 'Na3 e6 c4 Bxa3 c5 Bxc5 a3 h6 h4 Bxf2+ Kxf2 Qxh4+ Kf3 Qxh1 Kf4 Qxg2 Bxg2 Kd8 Bxb7 Na6 Bxc8 Rxc8 b4 d5 d4 Nxb4 axb4 Ra8 b5 Ne7 '
    + 'Rxa7 Rxa7 Qd3 Kc8 Qh3 Kb8 Qxh6 Rxh6 Kg3 f5 Bxh6 gxh6 e3 Ra5 Kf3 Ra7 Ne2 Nc6 Nf4 Nxd4+ exd4 Ra4 Nxd5 Rxd4 Nxc7 Re4 Nxe6 Rf4+ '
    + 'Kxf4 Ka7 Kxf5 h5 Ng7 h4 Ke4 Kb6 Nf5 Kxb5 Nxh4'
  const far = async show => (await askInGame(t, { moves, practice: 12, drawn: false, ply: 69, show })).lines
  assert.deepEqual(await far('Nxh4 Kc5 Ng6'), [])
  assert.deepEqual(await far('Nxh4 Kc5 Ng6 | Kd3 Kc5'), [['Kd3', 'Kc5']], 'the other line stays')
  assert.deepEqual(await far('Nxh4'), [['Nxh4']], 'a line that ends on the board is complete')
  const near = async asked => (await askInGame(t, { moves: `${knights} ${knights}`, practice: 4, ...asked })).lines
  assert.deepEqual(await near({ ply: 8, show: knights + ' e4' }), [])
  assert.deepEqual(await near({ path: ['Nc3', 'Nf6', 'Nb1', 'Ng8'], show: 'Nc3 Nf6 Nb1 Ng8 e4' }), [], 'after tried moves')
})
