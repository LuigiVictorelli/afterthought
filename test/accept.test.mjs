import assert from 'node:assert/strict'
import test from 'node:test'
import { Chess } from 'chess.js'
import claude from '../build/claude.js'
import { createCoach } from '../build/coach.js'
import { skips } from '../build/import.js'
import { createImporter } from '../build/importer.js'
import { openLibrary } from '../build/library.js'

// A check may refuse data only for what its purpose needs. Each refusal here has valid data that differs in some other detail.

const mate = '1. f3 e5 2. g4 Qh4# 0-1'
let games = 0
function record({ white = 'Ada', black = 'Bo', whiteThen = white, blackThen = black, id = ++games, tags = '', result = '0-1', moves = mate } = {}) {
  const url = 'https://www.chess.com/game/live/' + id
  return {
    url, rules: 'chess', time_class: 'blitz', time_control: '300',
    white: { username: white, result: result === '1-0' ? 'win' : 'lost' }, black: { username: black, result: result === '0-1' ? 'win' : 'lost' },
    pgn: `[White "${whiteThen}"]\n[Black "${blackThen}"]\n[Date "2020.01.01"]\n[Link "${url}"]\n${tags}\n${moves}\n`
  }
}
async function importGames(t, username, ...months) {
  const library = openLibrary(':memory:')
  t.after(() => library.close())
  const added = t.mock.method(library, 'add')
  let body
  const importer = createImporter(library, {
    fetch: async url => Response.json(url.endsWith('/archives')
      ? { archives: [`https://api.chess.com/pub/player/${username}/games/2020/01`] } : { games: body }),
    now: Date.now, sleep: async () => {}, userAgent: 'Afterthought/test', idleLimit: 5000
  })
  for (body of months) {
    importer.start({ kind: 'chesscom', username })
    await importer.finished()
  }
  const { run } = importer.status()
  const skipped = Object.fromEntries(Object.entries(run.skipped).filter(([, count]) => count))
  return { imported: run.imported, skipped, saved: added.mock.calls.map(({ arguments: [, game] }) => [game.white, game.black, game.sides]) }
}

const nearest = {
  duplicate: [record({ tags: '[Round "1"]\n' }), record({ tags: '[Round "2"]\n' })],
  idConflict: [record({ id: 700 }), record({ id: 701, moves: '1. e4 e5 0-1' })],
  noPlayer: [record({ white: 'ADA' })],
  playerConflict: [record({ black: 'NewName', blackThen: 'OldName' })],
  resultConflict: [record({ tags: '[Result "?"]\n' })],
  variant: [record({ tags: '[Variant "Chess"]\n' })],
  customStart: [record({ tags: '[SetUp "1"]\n[FEN "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1"]\n' })],
  unfinished: [record({ moves: '1. e4 e5 0-1' })],
  noMoves: [record({ moves: '1. e4 0-1' })],
  cutOff: [record({ tags: '[Termination "Bo won on time"]\n', moves: '1. e4 0-1' })],
  illegal: [record({ moves: '1. Ng1f3 d5 2. g3 Nc6 3. Bg2 e5 4. 0-0 0-1' })],
  oversized: [record({ moves: `1. e4 {${'x'.repeat(1000 << 10)}} e5 0-1` })],
  unreadable: [record({ blackThen: 'Bo', tags: '[Event "The "Open""]\n' })]
}

for (const reason of skips) {
  test(`${reason}: the nearest valid game is still imported`, async t => {
    assert.ok(nearest[reason], `Add a valid game to \`nearest\` that differs from a ${reason} game only in a detail the reason does not need.`)
    const { imported, skipped } = await importGames(t, 'ada', nearest[reason])
    assert.deepEqual([imported, skipped], [nearest[reason].length, {}])
  })
}

test('a game is imported when only the opponent changed their username or closed their account', async t => {
  const { imported, skipped, saved } = await importGames(t, 'ada', [
    record({ black: 'NewName', blackThen: 'OldName' }),
    record({ white: 'x-1234567890', whiteThen: 'ClosedName', black: 'Ada' })
  ])
  assert.deepEqual([imported, skipped, saved], [2, {}, [['Ada', 'OldName', 1], ['ClosedName', 'Ada', 2]]])
})

test('a renamed opponent does not make a saved game conflict with itself', async t => {
  const id = 800
  const { skipped } = await importGames(t, 'ada', [record({ id, black: 'OldName' })], [record({ id, black: 'NewName', blackThen: 'OldName' })])
  assert.deepEqual(skipped, { duplicate: 1 })
})

test('games from before the player changed their own username are imported', async t => {
  const { imported, skipped, saved } = await importGames(t, 'ada', [
    record({ whiteThen: 'OldAda' }), record({ white: 'Bo', black: 'Ada', blackThen: 'OldAda' })
  ])
  assert.deepEqual([imported, skipped, saved], [2, {}, [['OldAda', 'Bo', 1], ['Bo', 'OldAda', 2]]])
})

test('a game is still skipped when the player’s side is in doubt', async t => {
  const { imported, skipped } = await importGames(t, 'ada', [
    record({ whiteThen: 'Bo', blackThen: 'Ada' }), record({ whiteThen: 'Bo', blackThen: 'OldAda' }),
    record({ whiteThen: 'OldAda', blackThen: 'OldName' }), record({ black: 'NewName', blackThen: 'Ada' }), record({ black: 'Ada' })
  ])
  assert.deepEqual([imported, skipped], [0, { playerConflict: 5 }])
})

const start = new Chess().fen()
function longLine(length) {
  const chess = new Chess()
  for (let seed = 7; chess.history().length < length; seed = seed * 48271 % 2147483647) {
    const moves = chess.moves({ verbose: true }).filter(move => !move.captured && !new Chess(move.after).isGameOver())
    chess.move(moves[seed % moves.length])
  }
  return chess.history()
}
// Answers as Claude, after `play` was sent to be checked.
function ask(t, { path = [], play, say = 'Develop first.', show }) {
  const checked = []
  t.mock.restoreAll()
  t.mock.method(claude, 'claude', async (_signal, { check }) => {
    if (play) checked.push(...await check([play.join(' ')]))
    return `ANSWER ${say}\nSHOW ${show.join(' ')}`
  })
  const coach = createCoach('', () => undefined)
  return coach.send({ root: start, rows: [], depth: 14, lines: [] },
    { kind: 'ask', ply: 0, path, question: 'Why?', model: 'Opus', effort: 'Low' }).then(reply => ({ ...reply, checked }))
}

test('Claude’s answer is shown however many moves follow the practice position', async t => {
  const line = longLine(121)
  for (const asked of [0, 46, 47, 48, 120]) {
    const show = line.slice(0, asked + 1)
    const { kind, reason, lines } = await ask(t, { path: line.slice(0, asked), show })
    assert.deepEqual([kind, reason, lines], ['answer', undefined, [show]], `${asked} half-moves after the practice position`)
  }
})

test('Claude can check a line however many moves it has', async t => {
  const shuffle = 'Nf3 Nf6 Ng1 Ng8'.split(' ')
  const { checked } = await ask(t, { play: Array(13).fill(shuffle).flat(), show: ['e4'] })
  assert.deepEqual(checked.map(({ score }) => score), ['Draw'])
})

test('a legal move counts however fully Claude names its square', async t => {
  const pinned = 'e4 e5 Nf3 Nc6 Bb5 d6 d4'.split(' ')
  for (const knight of ['Ne7', 'Nge7', 'N8e7', 'Ng8e7']) {
    const { reason, lines } = await ask(t, { show: [...pinned, knight] })
    assert.deepEqual([reason, lines], [undefined, [[...pinned, 'Ne7']]], knight)
  }
  for (const [line, why] of [
    ['d4 d5 Nf3 Nf6 Nd2', 'two knights reach d2'], ['e4 e5 Nf3 Nc6 Bb5 d6 d4 Nce7', 'the knight on c6 is pinned'],
    ['e4 d5 d5', 'the pawn can only capture'], ['--', 'a pass is not a move']
  ]) assert.equal((await ask(t, { show: line.split(' ') })).reason, 'invalid', why)
})

test('Claude’s explanation can name moves in a row, but its line must be legal', async t => {
  const say = 'White trades with Bxc6 dxc6, and Nxe5 Qd4 only wins the pawn back.'
  const show = 'e4 e5 Nf3 Nc6 Bb5 a6 Bxc6 dxc6 Nxe5 Qd4'.split(' ')
  const { answer, lines } = await ask(t, { say, show })
  assert.deepEqual([answer, lines], [say, [show]])
  assert.equal((await ask(t, { say, show: [...show, 'Nxe5'] })).reason, 'invalid')
})
