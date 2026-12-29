import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import crypto from 'node:crypto'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import claude from '../build/claude.js'
import { createCoach } from '../build/coach.js'
import { advance, decide, present, restore } from '../build/drill.js'
import { positionAt, replay, sample } from '../build/position.js'
import { reviewRows, whiteScore } from '../build/review.js'
import { createSession } from '../build/session.js'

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
  assert.deepEqual(log[3].slice(1), [sample.fen, sample.played, ['f6e4', 'c5c4']])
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

function coachFixture(t) {
  const review = { root: sample.fen, rows: [] }
  const coach = createCoach(process.execPath)
  t.after(coach.reset)
  const score = () => coach.send(review, { kind: 'score', path: [] })
  let searching
  const result = 'info depth 14 score cp 20 pv f6e4\nbestmove f6e4\n'
  const commands = []
  const hashes = t.mock.method(crypto, 'createHash', () => ({
    update() {},
    digest: () => '45bc8e4969147db9c2eb533810637994619bff0eacc81ccfd9854394901bcbd0'
  }))
  const reads = t.mock.method(fs, 'createReadStream', () => [])
  const launches = t.mock.method(childProcess, 'spawn', () => {
    const child = new EventEmitter()
    child.stdout = new PassThrough()
    child.stdin = new PassThrough()
    child.kill = t.mock.fn(() => {
      child.stdout.end()
      child.emit('close')
    })
    child.stdin.on('data', data => {
      const command = data.toString().trim()
      commands.push(command)
      if (command === 'uci') child.stdout.write('uciok\n')
      if (command === 'isready') child.stdout.write('readyok\n')
      if (command === 'go depth 14') {
        if (searching) {
          searching.resolve(child)
          searching = undefined
        } else child.stdout.write(result)
      }
    })
    return child
  })

  function holdNext() {
    searching = Promise.withResolvers()
    return searching.promise
  }
  return { review, coach, score, commands, hashes, launches, holdNext, reads, result }
}

test('scores reuse only a completed search, outlive the chat and stop the engine with the review', async t => {
  const { review, coach, score, commands, hashes, launches, holdNext } = coachFixture(t)
  const expected = { kind: 'score', score: '-0.20' }
  assert.deepEqual(await score(), expected)
  assert.deepEqual(await score(), expected)
  assert.equal(launches.mock.callCount(), 1)
  assert.equal(commands.filter(command => command === 'ucinewgame').length, 2)
  const searching = holdNext()
  const stale = score()
  const busy = await searching
  assert.deepEqual(await score(), expected)
  assert.equal((await stale).kind, 'error')
  assert.equal(busy.kill.mock.callCount(), 1)
  await coach.send(review, { kind: 'close' })
  assert.deepEqual(await score(), expected)
  coach.reset()
  assert.equal(hashes.mock.callCount(), 2)
  assert.equal(launches.mock.callCount(), 2)
  for (const { result } of launches.mock.calls) assert.equal(result.kill.mock.callCount(), 1)
})

test('PLAY reuses the display engine and keeps it when a concurrent score finishes later', async t => {
  const { review, coach, score, commands, launches, holdNext, reads, result } = coachFixture(t)
  t.mock.method(claude, 'claude', async (signal, { check }) => {
    const [board] = await check(['ROOT'])
    assert.equal(board.score, '-0.20')
    return 'ANSWER Take the pawn.\nSHOW Nxe4'
  })
  const ask = () => coach.send(review, { kind: 'ask', path: [], question: 'Why?', model: 'Opus', effort: 'Low' })
  assert.equal((await score()).kind, 'score')
  const searching = holdNext()
  const answer = ask()
  const busy = await searching
  assert.equal(launches.mock.callCount(), 1)

  const hash = Promise.withResolvers()
  reads.mock.mockImplementationOnce(() => [hash.promise])
  const concurrent = score()
  assert.equal(reads.mock.callCount(), 2)
  busy.stdout.write(result)
  assert.equal((await answer).kind, 'answer')
  hash.resolve()
  assert.equal((await concurrent).kind, 'score')
  assert.equal(launches.mock.calls[1].result.kill.mock.callCount(), 1)
  assert.equal(busy.kill.mock.callCount(), 0)
  assert.equal((await ask()).kind, 'answer')
  assert.equal(launches.mock.callCount(), 2)
  assert.equal(commands.filter(command => command === 'ucinewgame').length, 4)
  coach.reset()
  assert.equal(busy.kill.mock.callCount(), 1)
})

test('a score follows the real game with its history and calls a draw only where the game ended', async t => {
  const { review, coach, commands, launches } = coachFixture(t)
  const shuffle = 'g1f3 g8f6 f3g1 f6g8'
  const line = [...`${shuffle} ${shuffle} e2e4 e7e5`.split(' ')]
  const steps = replay(undefined, line)
  const at = (length, request, drawn = true) => coach.send({ ...review, root: steps[3].fen, record: { ply: 4, steps: steps.slice(0, length), clocks: [], drawn } },
    { kind: 'score', ...request })
  assert.deepEqual(await at(8, { ply: 8 }), { kind: 'score', score: 'Draw' }, 'the game ended on the third repetition')
  assert.deepEqual(await at(8, { path: ['Nf3', 'Nf6', 'Ng1', 'Ng8'] }), { kind: 'score', score: 'Draw' }, 'repeats before the practice position count')
  assert.equal(launches.mock.callCount(), 0)
  assert.deepEqual(await at(8, { ply: 8 }, false), { kind: 'score', score: '+0.20' }, 'a player who lost on time did not draw')
  assert.deepEqual(await at(10, { ply: 8 }), { kind: 'score', score: '+0.20' }, 'the players went on')
  assert.equal(commands.at(-2), 'position startpos moves ' + line.slice(0, 8).join(' '))
  assert.deepEqual(await at(10, { ply: 9 }), { kind: 'score', score: '-0.20' })
  await at(10, { path: ['e4'] })
  assert.equal(commands.at(-2), `position startpos moves ${shuffle} e2e4`)
  await at(10, { ply: 0 })
  assert.equal(commands.at(-2), 'position fen rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1')
  const row = (uci, score) => ({ uci, score, steps: replay(steps[3].fen, [uci]) })
  review.rows = [row('b1c3', '#-4'), row('e2e4', '#3'), row('g1f3', '+1.00'), row('e2e4', '+2.00')]
  const before = commands.length
  for (const [request, score] of [
    [{ path: [] }, '+2.00'], [{ ply: 4 }, '+2.00'], [{ path: ['Nc3'] }, '#-4'], [{ path: ['e4'] }, '#2'], [{ path: ['Nf3'] }, '+1.00'], [{ ply: 5 }, '+1.00']
  ]) assert.deepEqual(await at(10, request), { kind: 'score', score }, 'a saved score needs no engine')
  assert.equal(commands.length, before)
  assert.deepEqual(await coach.send({ root: '7k/5K2/8/6Q1/8/8/8/8 w - - 0 1', rows: [null, { ...row('e2e4', '+9.00'), uci: 'g5g6' }] },
    { kind: 'score', path: ['Qg6'] }), { kind: 'score', score: 'Draw' }, 'stalemate outranks a saved score')
  assert.deepEqual(await coach.send({ root: '4k3/8/8/8/8/8/4R3/4K3 w - - 100 90', rows: [null, null, null, row('e2e4', '+3.48')] },
    { kind: 'score', path: [] }), { kind: 'score', score: 'Draw' }, 'fifty quiet moves outrank a saved score, as chat says')
  for (const ply of [-1, 11, .5, '1', null]) assert.equal((await at(10, { ply })).reason, 'invalid')
  assert.equal((await coach.send(review, { kind: 'score', ply: 0 })).reason, 'invalid', 'the sample has no real game')
})

test('Ask accepts check notation for mate and legal moves after a draw', async () => {
  const coach = createCoach('')
  const score = (root, path) => coach.send({ root, rows: [] }, { kind: 'score', path })
  const mate = 'rnbqkbnr/pppp1ppp/8/4p3/6P1/5P2/PPPPP2P/RNBQKBNR b KQkq - 0 2'
  assert.deepEqual(await score(mate, ['Qh4+']), { kind: 'score', score: 'Checkmate' })
  assert.deepEqual(await score(mate, ['Qh4+', 'a3']), { kind: 'error', reason: 'invalid' })
  assert.deepEqual(await score('7k/8/8/8/8/8/8/K7 w - - 0 1', ['Kb2', 'Kg7']), { kind: 'score', score: 'Draw' })
})

test('a different immediate checkmate earns Good', () => {
  const root = '7k/5K2/8/8/8/8/8/6Q1 w - - 0 1'
  const analysis = ['g1g7', 'g1h2'].map(uci => ({ uci, line: [uci], score: { unit: 'mate', value: 1 } }))
  const { rows } = reviewRows(root, 'w', { first: null, second: analysis[0] }, 'g1h2', analysis)
  assert.deepEqual([rows[2].san, rows[2].grade], ['Qh2#', 'good'])
})

test('leaving the review stops an engine that is still starting', async t => {
  const { review, coach, score, launches, reads } = coachFixture(t)
  const hash = Promise.withResolvers()
  reads.mock.mockImplementationOnce(() => [hash.promise])
  const starting = score()
  await coach.send(review, { kind: 'leave' })
  hash.resolve()
  assert.equal((await starting).kind, 'error')
  assert.equal(launches.mock.callCount(), 0)
  assert.equal((await score()).kind, 'score')
  await coach.send(review, { kind: 'leave' })
  assert.equal(launches.mock.calls[0].result.kill.mock.callCount(), 1)
  assert.equal((await score()).kind, 'score', 'coming back scores again')
})
