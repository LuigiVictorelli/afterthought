import assert from 'node:assert/strict'
import { once } from 'node:events'
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { Chess } from 'chess.js'
import { parseRequest } from '../build/import.js'
import { createImporter, isLocalFile } from '../build/importer.js'
import { openLibrary } from '../build/library.js'
import { MainlineCache, readClocks, readLines, splitGames } from '../build/pgn.js'

const mate = '1. f3 e5 2. g4 Qh4#'
function pgn(tags = {}, movetext = mate + ' 0-1') {
  const all = { Event: 'Synthetic', Site: '?', Date: '2020.01.01', Round: '-', White: 'Ada', Black: 'Bo', Result: '0-1', ...tags }
  return Object.entries(all).filter(([, value]) => value !== null)
    .map(([name, value]) => `[${name} "${value}"]\n`).join('') + `\n${movetext}\n\n`
}
const chesscomUrl = id => 'https://www.chess.com/game/live/' + id
const chesscom = (id, tags = {}, more = {}) => ({
  url: chesscomUrl(id), rules: 'chess',
  white: { username: tags.White ?? 'Ada', result: 'checkmated' }, black: { username: tags.Black ?? 'Bo', result: 'win' },
  pgn: pgn({ Site: 'Chess.com', Link: chesscomUrl(id), Round: String(id), ...tags }), ...more
})
const user = name => name ? { user: { name, id: name.toLowerCase() } } : {}
const lichess = (id, tags = {}, more = {}) => ({
  id, variant: 'standard', status: 'mate', winner: 'black',
  players: { white: user(tags.White ?? 'Ada'), black: user(tags.Black ?? 'Bo') },
  pgn: pgn({ Site: 'https://lichess.org/' + id, ...tags }), ...more
})
const ndjson = (...games) => games.map(game => JSON.stringify(game) + '\n').join('')
const reasons = skipped => Object.fromEntries(Object.entries(skipped).filter(([, count]) => count))
const states = run => run.units.map(({ state }) => state)

// Windows cannot remove a profile while SQLite holds its file.
const databases = new Set()
async function profile(t) {
  const dir = await mkdtemp(join(tmpdir(), 'afterthought-import-'))
  t.after(async () => {
    for (const close of databases) close()
    await rm(dir, { recursive: true, force: true, maxRetries: 8 })
  })
  return dir
}

function open(t, dir, network = {}, libraryOptions) {
  const library = openLibrary(join(dir, 'games.sqlite'), libraryOptions)
  const importer = createImporter(library, {
    fetch: () => assert.fail('Unexpected request'), now: Date.now, sleep: () => assert.fail('Unexpected wait'),
    userAgent: 'Afterthought/test', idleLimit: 5000, ...network
  })
  function close() {
    if (databases.delete(close)) library.close()
  }
  databases.add(close)
  async function finish() {
    await importer.finished()
    return importer.status()
  }
  return {
    ...importer, close, finish,
    run(source) {
      importer.start(source)
      return finish()
    },
    again() {
      importer.retry()
      return finish()
    }
  }
}

const importText = (t, dir, ...texts) => importAs(t, dir, 'Bo', ...texts)
async function importAs(t, dir, player, ...texts) {
  const files = await Promise.all(texts.map(async (text, i) => {
    const file = join(dir, `games-${i}.pgn`)
    await writeFile(file, text)
    return file
  }))
  const importer = open(t, dir)
  const status = await importer.run({ kind: 'pgn', player, files })
  importer.close()
  return status
}

function readTable(dir, table = 'game') {
  const db = new DatabaseSync(join(dir, 'games.sqlite'))
  try {
    return db.prepare('SELECT * FROM ' + table).all().map(row => ({ ...row }))
  } finally { db.close() }
}
const players = dir => readTable(dir).map(({ white, black, user_sides }) => [white, black, user_sides])

async function provider(t, respond) {
  const requests = []
  let active = 0, busiest = 0
  const server = createServer(async (request, response) => {
    requests.push(request)
    busiest = Math.max(busiest, ++active)
    response.once('close', () => active--)
    const json = (value, status = 200) => {
      response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
      response.end(typeof value === 'string' ? value : JSON.stringify(value))
    }
    const stream = () => response.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8' })
    await respond({ url: request.url, response, json, stream, attempt: requests.length })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  return {
    requests, busiest: () => busiest, urls: () => requests.map(({ url }) => url),
    fetch(url, init) {
      const { origin, pathname, search } = new URL(url)
      assert.ok(['https://api.chess.com', 'https://lichess.org'].includes(origin), origin)
      return fetch(`http://127.0.0.1:${server.address().port}${pathname}${search}`, init)
    }
  }
}
const archive = month => 'https://api.chess.com/pub/player/ada/games/' + month
const oneMonth = (...games) => ({ json, url }) => json(url.endsWith('/archives') ? { archives: [archive('2020/01')] } : { games })

test('requests accept only the two providers, PGN files and a plain username', () => {
  for (const kind of ['status', 'stop', 'retry']) assert.deepEqual(parseRequest({ kind, extra: 1 }), { kind })
  assert.deepEqual(parseRequest({ kind: 'start', source: { kind: 'lichess', username: 'a_B-9', url: 'x', player: 'Private Name' } }),
    { kind: 'start', source: { kind: 'lichess', username: 'a_B-9' } })
  for (const username of ['', 'a', '..', 'a/b', 'a?b', 'a b', 'a%2fb', 'é'.repeat(3), 'x'.repeat(31), 7, null]) {
    assert.throws(() => parseRequest({ kind: 'start', source: { kind: 'chesscom', username } }), String(username))
  }
  for (const value of [null, 'status', {}, { kind: 'open' }, { kind: 'start' }, { kind: 'start', source: { kind: 'other', username: 'ada' } }]) {
    assert.throws(() => parseRequest(value))
  }
})

test('every game is imported or counted under one reason', async t => {
  const start = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1'
  const accepted = [
    pgn({ White: 'Bullet', TimeControl: '60' }), pgn({ White: 'Daily', TimeControl: '1/259200' }),
    pgn({ White: 'Start position', SetUp: '1', FEN: start, Variant: 'Standard' }),
    pgn({ White: 'No result tag', Result: null }),
    pgn({ White: 'Quote \\"Q\\" and "R"' }),
    pgn({ White: 'Annotated' }, '{[%clk 0:01:00]\n[Not a tag "x"] 1-0}\n1. f3! {a} {b} (1. e4 e5 (1... c5) 2. Nf3 {1-0}) 1... e5 $1 ; rest 1-0\n2.g4?? Qh4# 0-1 {end}'),
    pgn({ White: 'Draw', Result: '1/2-1/2' }, '1.e4 e5 1/2-1/2')
  ]
  const rejected = {
    noPlayer: [pgn({ Black: 'Cy' }), pgn({ Black: '?' }), pgn({ Black: null })],
    playerConflict: [pgn({ Black: 'Cy"]\n[Black "Bo' })],
    resultConflict: [pgn({ Result: '1-0' }), pgn({ Result: '1-0' }, mate + ' 1-0')],
    variant: [pgn({ Variant: 'Chess960' }), pgn({ Variant: 'Crazyhouse' })],
    customStart: [pgn({ SetUp: '1', FEN: '4k3/8/8/8/8/8/8/4K2R w K - 0 1' }), pgn({ Variant: 'From Position' })],
    unfinished: [pgn({ Result: '*' }, '1. e4 e5 *')],
    noMoves: [pgn({}, '0-1')],
    cutOff: [pgn({}, '1. f3 e5 2. g4')],
    illegal: [pgn({}, '1. e4 e5 2. Ke3 0-1'), pgn({}, '1. e4 Zz9 0-1')],
    unreadable: [pgn({}, '1. e4 @@ 0-1'), pgn({}, '1. e4 (1. d4)) e5 0-1'), pgn({ Event: 'Broken' }).replace('"]', '')],
    oversized: [pgn({}, `1. e4 {${'x'.repeat(2 << 20)}} e5 0-1`), pgn({}, `1. e4 {${('x'.repeat(1024) + '\n').repeat(1024)}} e5 0-1`)]
  }
  const mixed = Object.values(rejected).flatMap((games, i) => [...games, accepted[i] ?? '']).join('')
  const expected = Object.fromEntries(Object.entries(rejected).map(([reason, games]) => [reason, games.length]))
  for (const text of [mixed, '\ufeff' + mixed.replaceAll('\n', '\r\n')]) {
    const dir = await profile(t)
    const { games, run } = await importText(t, dir, text)
    assert.ok(players(dir).every(([, black, sides]) => black === 'Bo' && sides === 2))
    assert.deepEqual([run.state, run.imported, games], ['done', accepted.length, accepted.length])
    assert.deepEqual(reasons(run.skipped), expected)
    assert.equal(run.progress.done, run.progress.total)
  }
})

test('games survive any chunk boundary, missing headers and an unclosed comment', async t => {
  const names = ['Zoë', 'Łukasz']
  const bytes = Buffer.from(names.map(White => pgn({ White }).replaceAll('\n', '\r\n')).join(''))
  async function* one() { for (const byte of bytes) yield Uint8Array.of(byte) }
  async function* whole() { yield bytes }
  const collect = async chunks => Array.fromAsync(splitGames(readLines(chunks)))
  const split = await collect(one())
  assert.deepEqual(split, await collect(whole()))
  assert.equal(split.length, 2)
  assert.doesNotMatch(split.join(''), /\r/)

  const dir = await profile(t)
  const bare = `${mate} 0-1\n1. e4 e5 1-0\n`
  const { run } = await importText(t, dir, bytes, bare + pgn({ White: 'Lost' }, '1. e4 {never closed') + pgn({ White: 'Next' }))
  assert.deepEqual([run.state, run.imported, reasons(run.skipped)], ['done', 3, { cutOff: 1, noPlayer: 2 }])
  assert.deepEqual(players(dir), [...names, 'Next'].map(white => [white, 'Bo', 2]))
  assert.equal(readTable(dir)[0].moves, 'f3 e5 g4 Qh4')
})

test('a file that ends mid-game or cannot be opened leaves the import partial until a retry after reopening', async t => {
  const dir = await profile(t)
  const file = join(dir, 'cut.pgn')
  await writeFile(file, pgn() + pgn({ White: 'Cut' }).slice(0, -8))
  const importer = open(t, dir)
  const first = await importer.run({ kind: 'pgn', player: 'Bo', files: [join(dir, 'missing.pgn'), file] })
  assert.equal(first.run.state, 'partial')
  assert.deepEqual(first.run.units, [{ label: 'missing.pgn', state: 'file' }, { label: 'cut.pgn', state: 'truncated' }])
  assert.deepEqual([first.run.imported, reasons(first.run.skipped)], [1, { cutOff: 1 }])
  assert.ok(!JSON.stringify(first).includes(JSON.stringify(dir).slice(1, -1)), 'The page never receives a path')

  await writeFile(file, pgn() + pgn({ White: 'Cut' }))
  await writeFile(join(dir, 'missing.pgn'), pgn({ White: 'Found' }))
  importer.close()
  const reopened = open(t, dir)
  assert.deepEqual(reopened.status(), first)
  assert.deepEqual(first.run.source, { kind: 'pgn', player: 'Bo' })
  const second = await reopened.again()
  assert.deepEqual([second.run.source, second.run.state, second.run.imported, second.games], [first.run.source, 'done', 2, 3])
  assert.deepEqual(reasons(second.run.skipped), { duplicate: 1 })
})

test('a network file asks for a local copy before trying to read it', async t => {
  const importer = open(t, await profile(t))
  const { run } = await importer.run({ kind: 'pgn', player: 'Bo', files: ['//example.invalid/share/game.pgn'] })
  assert.deepEqual(run.units, [{ label: 'game.pgn', state: 'share' }])
})

test('Windows opens files only by drive letter, and other systems only by a single leading slash', () => {
  for (const [file, windows, other] of [
    ['C:\\games\\a.pgn', true, false], ['z:/games/a.pgn', true, false], ['C:a.pgn', false, false],
    ['/games/a.pgn', false, true], ['\\games\\a.pgn', false, false], ['a.pgn', false, false], ['', false, false],
    ['//server/share/a.pgn', false, false], ['\\\\server\\share\\a.pgn', false, false], ['\\\\?\\C:\\a.pgn', false, false]
  ]) assert.deepEqual([isLocalFile(file, 'win32'), isLocalFile(file, 'darwin')], [windows, other], file)
})

test('a read-only library is refused until it can be written', async t => {
  const dir = await profile(t)
  const file = join(dir, 'games.sqlite')
  await importText(t, dir, pgn())
  await chmod(file, 0o444)
  try {
    assert.throws(() => openLibrary(file).close(), { code: 'ERR_SQLITE_ERROR' })
  } finally {
    await chmod(file, 0o666)
  }
  const { run, games } = await importText(t, dir, pgn({ White: 'Next' }))
  assert.deepEqual([run.state, games], ['done', 2])
})

test('provider IDs and game details separate rematches from copies', async t => {
  const dir = await profile(t)
  const plain = pgn({ Site: '?' })
  const linked = id => pgn({ Link: chesscomUrl(id) })
  const promotion = '1. a4 h5 2. a5 h4 3. a6 h3 4. axb7 hxg2 5. bxa8=Q 0-1'
  const steps = [
    [plain + plain, 1, { duplicate: 1 }],
    [plain.replace('Ada', 'ADA') + mate + ' 0-1\n', 0, { duplicate: 1, noPlayer: 1 }],
    [linked(1), 0, { duplicate: 1 }],
    [linked(2) + linked(3), 2, {}],
    [plain + linked(1) + linked(2), 0, { duplicate: 3 }],
    [pgn({ Link: chesscomUrl(2), Result: '1-0' }, '1. e4 e5 1-0'), 0, { idConflict: 1 }],
    [pgn({ Site: 'https://lichess.org/abcdefgh' }) + pgn({ Site: 'https://lichess.org/abcdefghWXYZ#7' }), 1, { duplicate: 1 }],
    [pgn({ White: 'Control', TimeControl: '60' }) + pgn({ White: 'Control', TimeControl: '300' }), 2, {}],
    [pgn({ White: 'Cy', Round: '1' }) + pgn({ White: 'Cy', Round: '2' }), 2, {}],
    [pgn({ White: 'Di', UTCDate: '2020.01.01', UTCTime: '10:00:00' }) + pgn({ White: 'Di', UTCDate: '2020.01.01', UTCTime: '10:05:00' }), 2, {}],
    [pgn({ White: 'Di' }) + pgn({ White: 'Di', Date: '2020.01.02' }), 1, { duplicate: 1 }],
    [pgn({ White: 'Ed', Time: '01:00:00' }) + pgn({ White: 'Ed', Time: '02:00:00' }) + pgn({ White: 'Ed', StartTime: '03:00:00' }), 3, {}],
    [pgn({}, promotion) + pgn({}, promotion.replace('=Q', 'Q')), 1, { duplicate: 1 }]
  ]
  let total = 0
  for (const [text, imported, skipped] of steps) {
    const { games, run } = await importText(t, dir, text)
    total += imported
    assert.deepEqual([run.imported, reasons(run.skipped), games], [imported, skipped, total], text)
  }
})

test('an API duplicate adds missing rematch details without replacing saved games', async t => {
  const dir = await profile(t)
  const original = pgn({ Link: chesscomUrl(1) })
  await importText(t, dir, original)
  await importAs(t, dir, 'Ada', pgn({ Link: chesscomUrl(2), Black: 'Other' }, '1. d4 d5 0-1'))
  const site = await provider(t, oneMonth(chesscom(1, { TimeControl: '60' }, { time_class: 'blitz' }), chesscom(2, { Black: 'Other' })))
  const importer = open(t, dir, { fetch: site.fetch })
  const { run } = await importer.run({ kind: 'chesscom', username: 'ada' })
  assert.deepEqual(reasons(run.skipped), { duplicate: 1, idConflict: 1 })
  importer.close()
  assert.deepEqual(players(dir), [['Ada', 'Bo', 3], ['Ada', 'Other', 1]])
  assert.deepEqual(readTable(dir).map(({ moves, time_control, speed }) => [moves, time_control, speed]),
    [['f3 e5 g4 Qh4', '60', 'blitz'], ['d4 d5', null, null]], 'The site’s own speed outranks the clock')
  const again = await importText(t, dir, pgn({ TimeControl: '300' }))
  assert.equal(again.games, 3)
})

test('a linked game acquires missing players and date before an unlinked copy arrives', async t => {
  const dir = await profile(t)
  await importText(t, dir, pgn({ Link: chesscomUrl(7), Date: '????.??.??', White: '?' }))
  await importAs(t, dir, 'Ada', chesscom(7).pgn)
  const { games, run } = await importText(t, dir, pgn())
  assert.deepEqual([games, reasons(run.skipped)], [1, { duplicate: 1 }])
  assert.deepEqual(players(dir), [['Ada', 'Bo', 3]])
})

test('tags and moves on one line keep every game whole', async t => {
  const game = (White, tags, moves) => pgn({ Event: White + ' Open', White, ...tags }, moves).trimEnd()
  const inline = White => game(White).replaceAll('\n', '')
  const tagText = '1. f3 {0-1[Event "Fake"][White "Cy"]} e5 ; 0-1[Event "Fake"]\n% 0-1[Event "Fake"]\n2. g4 {open\n0-1[Event "Fake"] 1. e4\n} Qh4# 0-1'
  const cases = [
    [game('A') + game('B') + game('C'), ['A', 'B', 'C'], {}],
    [game('A') + '\ufeff' + game('B') + ' {end}' + game('C'), ['A', 'B', 'C'], {}],
    [game('A', { Round: 1 }) + game('A', { Round: 2 }) + game('A', { Round: 2 }), ['A', 'A'], { duplicate: 1 }],
    [game('A', { Result: '1-0' }) + game('B', {}, '1. f3 e5') + game('C'), ['C'], { resultConflict: 1, cutOff: 1 }],
    [game('A').replace('\n\n', ' ') + '\n\n' + inline('B') + '\n' + inline('C').replace('1. ', '{note} 1. '), ['A', 'B', 'C'], {}],
    [game('Long', { Note: 'x'.repeat(1100) }).replace('\n\n', ' '), ['Long'], {}],
    [inline('A').replace(mate, '') + inline('B'), ['B'], { noMoves: 1 }],
    [inline('A') + inline('B') + game('C'), ['A', 'B', 'C'], {}],
    [pgn({}, '1. e4 {never closed') + inline('B'), ['B'], { cutOff: 1 }],
    [game('A', {}, tagText), ['A'], {}],
    [game('A "B"] {C'), ['A "B"] {C'], {}],
    [game('A', { Site: 'Cup [Section "A"] Final' }), ['A'], {}],
    [game('A', { Site: 'Cup [Section "A"] Final' }).replace(']\n[Site', '] [Site'), ['A'], {}],
    [game('A').replace('Qh4#', 'Qh4# {note\n[%clk 0:01]}') + game('B'), ['A', 'B'], {}],
    [inline('C').replace('f3', 'f3 {note [%clk 0:01]\n}'), ['C'], {}]
  ]
  for (const [text, names, skipped] of cases) {
    const dir = await profile(t)
    const { run } = await importText(t, dir, text)
    const rows = readTable(dir)
    assert.deepEqual([run.state, rows.map(row => row.white), reasons(run.skipped)], ['done', names, skipped], text)
    for (const { white, moves, pgn } of rows) {
      assert.ok(text.replace(/^%.*\n/gm, '').includes(pgn.trim()), pgn)
      assert.deepEqual([moves, pgn.match(/\[Event "(.*?) Open"\]/)?.[1]], ['f3 e5 g4 Qh4', white])
    }
  }
})

test('zero castling keeps the original PGN and matches the same game in SAN', async t => {
  const dir = await profile(t)
  const game = pgn({}, '1. e4 d5 2. Nf3 Nc6 3. Bc4 Bf5 4. d3 Qd7 5.0-0! 5...0-0-0 0-1')
  const copy = game.replace('0-0!', 'O-O').replace('0-0-0', 'O-O-O')
  const { run } = await importText(t, dir, game + copy + pgn({}, '1. 0-0 0-1'))
  assert.deepEqual(reasons(run.skipped), { duplicate: 1, illegal: 1 })
  const [saved] = readTable(dir)
  assert.equal(saved.moves, 'e4 d5 Nf3 Nc6 Bc4 Bf5 d3 Qd7 O-O O-O-O')
  assert.equal(saved.pgn.trim(), game.trim())
})

test('UCI exports deduplicate against SAN and require exact promotions and results', async t => {
  const castle = '1. e2e4 {0.12/15} e7e5 2. g1f3 b8c6 3. f1c4 g8f6 4. e1g1'
  const promote = 'a2a4 h7h5 a4a5 h5h4 a5a6 h4h3 a6b7 h3g2 b7a8'
  const finish = 'f2f3 e7e5 g2g4 d8h4'
  const games = [
    castle, 'e4 e5 Nf3 Nc6 Bc4 Nf6 O-O', promote + 'n', promote + '=N',
    finish, mate, promote, 'e2e4q', 'b1c3 e7e4'
  ].map(line => pgn({}, line + ' 0-1'))
  const dir = await profile(t)
  const { run } = await importText(t, dir, games.join('') + pgn({ Result: '1-0' }, finish + ' 1-0'))
  assert.deepEqual(reasons(run.skipped), { duplicate: 3, illegal: 3, resultConflict: 1 })
  assert.deepEqual(readTable(dir).map(game => game.moves), [
    'e4 e5 Nf3 Nc6 Bc4 Nf6 O-O', 'a4 h5 a5 h4 a6 h3 axb7 hxg2 bxa8=N', 'f3 e5 g4 Qh4'
  ])
})

test('recorded clocks follow the mainline and are never guessed', () => {
  const read = (movetext, timeControl = '600', tags = {}, id = 'chesscom:live:1') =>
    readClocks('pgn', id, [pgn(tags, movetext + ' 0-1')], timeControl).clocks.map(({ w, b }) => [w, b])
  const clk = (...times) => ['f3', 'e5', 'g4', 'Qh4#'].map((san, i) => san + (times[i] ? ` {[%clk ${times[i]}]}` : '')).join(' ')
  assert.deepEqual(read(clk('0:09:58.9', '0:10:00', '0:00:05.3', '1:05:00')),
    [['10:00', '10:00'], ['9:58', '10:00'], ['9:58', '10:00'], ['0:05.3', '10:00'], ['0:05.3', '1:05:00']])
  const last = time => read(clk(time))[1][0]
  for (const [time, shown] of [['0:03:09.9', '3:09'], ['0:00:10.9', '0:10'], ['0:00:10.0', '0:10'], ['0:00:09.99', '0:09.9'], ['0:00:09.9999999999999999', '0:09.9'],
    ['0:00:09.4', '0:09.4'], ['0:00:09', '0:09'], ['0:00:00.1', '0:00.1'], ['1:00:09.9', '1:00:09'], ['0:01:00.05', '1:00']]) {
    assert.equal(last(time), shown, 'tenths show only below ten seconds, cut and never rounded')
  }
  assert.deepEqual(read(clk('00:59.0', '90:00', '0:00:00', '12:00:01'), '5400').slice(1),
    [['0:59', '1:30:00'], ['0:59', '90:00'], ['0:00', '90:00'], ['0:00', '12:00:01']])

  assert.deepEqual(read(mate), [])
  assert.deepEqual(read(clk('0:09:50', '0:09:40', '', '0:09:20')).slice(2),
    [['9:50', '9:40'], [null, '9:40'], [null, '9:20']], 'an older time never covers a gap')

  const varied = '{[%clk 0:00:01]} 1. f3 {[%eval 0.1] [%clk 0:09:50] [%clk 0:00:02]} (1. e4 {[%clk 0:00:03]} e5 {[%clk 0:00:04]}) '
    + 'e5 (1... d5 {[%clk 0:00:05]}) {[%clk 0:09:40]} 2. g4 $4 (2. d4 {[%clk 0:00:06]}) Qh4# ; [%clk 0:09:30]\n'
  assert.deepEqual(read(varied), [['10:00', '10:00'], ['9:50', '10:00'], ['9:50', '9:40'], [null, '9:40'], [null, '9:30']])
  assert.deepEqual(readClocks('pgn', '', [pgn({}, mate + ' 0-1 {[%clk 0:00:09]}')], '600').clocks, [], 'a clock after the result belongs to no move')
  for (const junk of ['junk', '10', '0:60:00', '0:9:5', '-0:09:00', '0:09:00.', '0:09:00,5', '1:0:09:00:00', '<b>0:09:00</b>', '0:09:00 x']) {
    assert.deepEqual(read(clk(junk)), [], junk)
  }

  const start = (timeControl, ...times) => read(clk(...times), timeControl)[0]
  assert.deepEqual(start('180+2', '0:03:01.9', '0:02:59'), ['3:00', '3:00'])
  assert.deepEqual(start('5400+30', '1:30:20', '1:29:59'), ['1:30:00', '1:30:00'])
  for (const unclear of [null, '?', '-', '0', '0+5', '1/86400', '40/7200:3600', '180+', 'x180', '180.5']) {
    assert.deepEqual(start(unclear, '0:03:01', '0:03:00'), [null, null], String(unclear))
  }

  assert.deepEqual(read(clk('1:30:20', '1:29:59'), '90+30').slice(0, 3),
    [[null, null], ['1:30:20', null], ['1:30:20', '1:29:59']], 'a time control in minutes is not a start in seconds')
  assert.deepEqual(start('90+30', '', '', '1:30:20', '1:30:25'), [null, null], 'a start needs a first clock')
  assert.deepEqual(start('600', '0:09:50'), ['10:00', null])

  for (const Site of ['Chess.com', 'https://www.chess.com/', 'HTTPS://WWW.Chess.com:443/game', 'chess.com.']) {
    assert.deepEqual(read(clk('0:04:58', '0:02:20'), '300+3', { Site }, '')[0], ['5:00', '5:00'], Site)
  }
  for (const Site of ['London ENG', 'https://chess.com.example/', 'https://example.com/chess.com', 'notchess.com', '/chess.com/game/live/7', '']) {
    assert.deepEqual(read(clk('0:04:58', '0:02:20'), '300+3', { Site }, '')[0], [null, null], Site)
  }

  const site = { Site: 'https://lichess.org/AAAAAAAA' }
  for (const [tags, id] of [[site, ''], [{ Site: '?', Link: 'https://Lichess.org:443/AAAAAAAA' }, ''], [{ Site: '?' }, ''], [{ Site: 'lichess.org' }, ''], [{ Site: '?' }, 'lichess:AAAAAAAA']]) {
    assert.deepEqual(read(clk('0:05:00', '0:02:30', '0:05:01', '0:02:20'), '300+3', tags, id),
      [['5:00', null], ['5:00', null], ['5:00', '2:30'], ['5:01', '2:30'], ['5:01', '2:20']], 'Black went berserk')
    assert.deepEqual(read(clk('0:05:00', '0:04:59'), '300+3', tags, id)[0], ['5:00', null], 'only Chess.com runs the clock on a first move')
  }
  assert.deepEqual(read(clk('0:05:00'), '300', site, '')[0], ['5:00', null])
})

test('move times come from two recorded clocks and any increment, and are never guessed', () => {
  const read = (timeControl, clocks, id = 'chesscom:live:1') => {
    const line = clocks.map((clock, i) => ['f3', 'e5', 'g4', 'd5', 'h3', 'h5'][i] + (clock ? ` {[%clk ${clock}]}` : '')).join(' ')
    return readClocks('pgn', id, [pgn({}, line + ' 0-1')], timeControl).times.map(time => time?.text ?? null)
  }
  const lichess = 'lichess:AAAAAAAA'
  assert.deepEqual(read('60', ['0:00:59.9', '0:00:59.99', '0:00:58.1', '0:00:50', '0:00:48']), ['0.1s', '0.0s', '1.8s', '9.9s', '10s'])
  assert.deepEqual(read('7200', ['2:00:00', '1:59:00', '0:57:57', '1:58:55']), ['0s', '1:00', '1:02:03', '5s'])
  assert.deepEqual(read('300+5', ['0:05:03', '0:05:00', '0:05:01', '0:04:50']), ['2s', '5s', '7s', '15s'])
  assert.deepEqual(read('300+5', ['', '0:05:00', '0:05:01', '0:04:56', '0:05:03', '0:04:51']), [null, '5s', null, '9s', '3s', '10s'],
    'without its first clock, a game still adds the increment')
  assert.deepEqual(read('60', ['0:00:59.0000', '0:00:59.9001', '0:00:49.0001', '0:00:59.9002']), ['1.0s', '0.0s', '9.9s', null])
  assert.deepEqual(read('60', ['0:00:59.9000000001', '', '0:00:49.9000000002', '']), [null, null, null, null], 'digits past nanoseconds settle nothing')
  assert.deepEqual(read('300+5', ['0:05:00', '0:02:30', '0:04:55', '0:02:20'], lichess), [null, null, '10s', null], 'Black went berserk')
  assert.deepEqual(read('300', ['0:05:00', '0:02:30', '0:04:55', '0:02:20'], lichess), [null, null, '5s', '10s'], 'Lichess runs no clock on a first move')
  assert.deepEqual(read('300', ['0:04:50', '', '0:04:40', '0:04:30', '0:04:45', '0:04:10']), ['10s', null, '10s', null, null, '20s'],
    'a gap or a clock that went up gives no time')
  for (const control of [null, '-', '1/86400', '40/7200:3600']) assert.deepEqual(read(control, ['0:04:50', '0:04:50', '0:04:40']), [null, null, null])
  assert.deepEqual(readClocks('pgn', '', [pgn({}, 'f3 {[%clk 0:04:58]} e5 0-1')], '300').times, [null, null])
  assert.deepEqual(readClocks('chesscom', '', [pgn({}, 'f3 {[%clk 0:04:58]} e5 0-1')], '300').times, [{ text: '2s', ms: 2000 }, null])
})

test('a promotion is saved only as the piece the file names', async t => {
  const game = (move, i) => pgn({ White: move, Round: i }, `1. d4 e5 2. dxe5 d6 3. exd6 a6 4. dxc7 h6 5. ${move} Rxb8 0-1`)
  const named = {
    'cxb8=Q': 'Q', 'cxb8(Q)!': 'Q', 'cxb8=(Q)': 'Q', 'c7xb8(Q)': 'Q', cxb8Q: 'Q', 'cxb8=q': 'Q', 'cxb8=Qch': 'Q',
    'cxb8=N': 'N', 'cxb8(N)': 'N', 'cxb8=R': 'R', 'cxb8(B)': 'B'
  }
  const unclear = ['cxb8', 'cxb8=D', 'c7xb8', 'c7b8', 'cxb8=K', 'cxb8==Q', 'cxb8=NQ', 'cxb8=N=Q', 'cxb8 (Q)', 'cxb8 {=Q}']
  const novelty = pgn({ White: 'Novelty' }, '1. e4 e5 2. Nf3 Nc6 3. Bc4 Bc5 4. O-O Nf6 5. Re1 O-O 6. Kh1(N) Re8(N) 0-1')
  const dir = await profile(t)
  const { run } = await importText(t, dir, [...Object.keys(named), ...unclear].map(game).join('') + novelty)
  assert.deepEqual(readTable(dir).map(({ white, moves }) => [white, moves.match(/=(.)/)?.[1]]),
    [...Object.entries(named), ['Novelty', undefined]])
  assert.deepEqual(reasons(run.skipped), { illegal: unclear.length })
})

test('a file cut inside its final result is reported as cut short', async t => {
  const draw = marker => pgn({ White: 'Draw', Result: '1/2-1/2' }, '1. e4 e5 ' + marker)
  const cases = [
    ...['0', '0-', '1', '1-', '1/', '1/2', '1/2-', '1/2-1', '1/2-1/'].map(marker =>
      [pgn() + draw(marker).trimEnd(), 'partial', 1, { cutOff: 1 }]),
    [pgn() + draw('1/2-1/2').trimEnd(), 'done', 2, {}],
    [draw('1/2 e4 1/2-1/2').trimEnd(), 'done', 0, { unreadable: 1 }],
    [draw('1/2') + pgn(), 'done', 1, { unreadable: 1 }],
    [pgn({}, mate + ' 0-1 1/2').trimEnd(), 'done', 0, { unreadable: 1 }]
  ]
  for (const [text, state, imported, skipped] of cases) {
    const { run } = await importText(t, await profile(t), text)
    assert.deepEqual([run.state, run.imported, reasons(run.skipped)], [state, imported, skipped], text)
  }
})

test('fragmented lines preserve split UTF-8 and game boundaries at the byte limit', async () => {
  const line = 'x'.repeat((1 << 19) - 1) + '♞' + 'y'.repeat((1 << 19) - 2)
  const bytes = Buffer.from(line + '\n{' + line + '} 1-0\nnext')
  async function* chunks() {
    for (let i = 0; i < bytes.length; i += 512) yield bytes.subarray(i, i + 512)
  }
  assert.deepEqual(await Array.fromAsync(readLines(chunks())), [line, { oversized: true, endsGame: true }, 'next'])
})

const recordLimit = 1 << 20
function sized(bytes, filler, tags = {}) {
  const [head, tail] = pgn(tags, '1. e4 {|} e5 0-1').trimEnd().split('|')
  const width = Buffer.byteLength(filler)
  const room = bytes - Buffer.byteLength(head + tail)
  const lines = Math.floor(room / (100 * width + 1)) - 1
  return head + (filler.repeat(100) + '\n').repeat(lines) + 'x'.repeat(room - lines * (100 * width + 1)) + tail
}

test('the 1 MiB limit counts bytes, not characters, and is the same for either line ending', async t => {
  const next = '\n\n' + pgn({ White: 'Next' })
  for (const filler of ['x', 'é', '♞']) {
    const fits = sized(recordLimit - 1, filler), over = sized(recordLimit + 1, filler)
    assert.deepEqual([fits, over].map(text => Buffer.byteLength(text)), [recordLimit - 1, recordLimit + 1])
    for (const [text, imported, skipped] of [
      [fits, 1, {}], [fits + next, 2, {}], [(fits + next).replaceAll('\n', '\r\n'), 2, {}],
      [over, 0, { oversized: 1 }], [over + next, 1, { oversized: 1 }], [(over + next).replaceAll('\n', '\r\n'), 1, { oversized: 1 }]
    ]) {
      const { run } = await importText(t, await profile(t), text)
      assert.deepEqual([run.state, run.imported, reasons(run.skipped)], ['done', imported, skipped], filler)
    }
  }
  for (const [bytes, imported, skipped] of [[recordLimit - 1, 1, {}], [recordLimit + 1, 0, { oversized: 1 }]]) {
    const latin1 = Buffer.from(sized(bytes, 'x').replaceAll('xxx', 'éxx'), 'latin1')
    assert.equal(latin1.length, bytes)
    const { run } = await importText(t, await profile(t), latin1)
    assert.deepEqual([run.imported, reasons(run.skipped)], [imported, skipped], 'Windows-1252')
  }
})

test('games that share a line are measured separately', async t => {
  const latin1 = text => Buffer.from(text, 'latin1')
  const [first, next] = [pgn({ White: 'First' }).trimEnd() + ' ', pgn({ Event: 'Été', White: 'Next' })]
  const accents = sized(recordLimit + 1, 'é').trimEnd() + ' '
  for (const [text, white, skipped] of [
    [latin1(first + sized(recordLimit - 1, 'x', { Event: 'Ete', White: 'Next' }).replace('Ete', 'Été')), ['First', 'Next'], {}],
    [Buffer.concat([Buffer.from(accents), latin1(next)]), ['Next'], { oversized: 1 }]
  ]) {
    const dir = await profile(t)
    const { run } = await importText(t, dir, text)
    assert.deepEqual([readTable(dir).map(row => row.white), reasons(run.skipped)], [white, skipped])
  }
})

test('a Chess.com game over 1 MiB is skipped without losing the rest of its month', async t => {
  const game = (id, bytes) => chesscom(id, {}, { pgn: sized(bytes, 'é', { Round: id }) })
  const site = await provider(t, oneMonth(game(1, recordLimit + 1), game(2, recordLimit), chesscom(3)))
  const { run } = await open(t, await profile(t), { fetch: site.fetch }).run({ kind: 'chesscom', username: 'ada' })
  assert.deepEqual([run.state, run.imported, reasons(run.skipped)], ['done', 2, { oversized: 1 }])
})

test('oversized games do not swallow later headerless games', async t => {
  for (const moves of ['1. d4 {' + 'x'.repeat(2 << 20) + '} d5 0-1',
    '1. e4 e5{' + 'x'.repeat(2 << 20) + '}0-1', '1. d4 {' + ('x'.repeat(1024) + '\n').repeat(1024) + '} d5 0-1']) {
    const { games, run } = await importText(t, await profile(t),
      moves + ' {end}\n1. e4 e5 1-0\n1. f3 e5 2. g4 Qh4# 0-1\n')
    assert.deepEqual([games, reasons(run.skipped)], [0, { noPlayer: 2, oversized: 1 }])
  }
})

test('a truncated final header leaves the file available for retry', async t => {
  const { games, run } = await importText(t, await profile(t), pgn() + '[Event "Synth')
  assert.deepEqual([games, run.state, states(run)], [1, 'partial', ['truncated']])
})

test('Chess.com months load one at a time from fixed routes, and a retry fills the gaps', async t => {
  const dir = await profile(t)
  let healthy = false
  const site = await provider(t, async ({ url, json }) => {
    if (url.endsWith('/archives')) {
      return json({ archives: [archive('2020/01'), archive('2020/02'), archive('2020/03'), ...(healthy ? [] : ['https://evil.example/games/2020/04'])] })
    }
    await sleep(20)
    if (url.endsWith('/2020/01')) return json({ games: [chesscom(1), chesscom(1), chesscom(2), chesscom(9, {}, { rules: 'chess960', pgn: undefined })] })
    if (url.endsWith('/2020/02')) return healthy ? json({ games: [chesscom(3)] }) : json('{"games":[{"url":')
    return json({ games: [
      chesscom(4, { TimeControl: '1/86400' }, { url: 'https://www.chess.com/game/daily/4' }),
      chesscom(5, {}, { white: { result: 'win' }, black: { result: 'resigned' } }), ...(healthy ? [] : [null, {}, { rules: null }])
    ] })
  })
  const importer = open(t, dir, { fetch: site.fetch })
  const first = await importer.run({ kind: 'chesscom', username: 'Ada' })
  assert.deepEqual(site.urls(), ['archives', '2020/03', '2020/02', '2020/01'].map(path => '/pub/player/ada/games/' + path))
  assert.equal(site.busiest(), 1)
  for (const { method, headers } of site.requests) {
    assert.deepEqual([method, headers['user-agent'], headers.accept], ['GET', 'Afterthought/test', 'application/json'])
    assert.deepEqual([headers.cookie, headers.authorization, headers.referer], [undefined, undefined, undefined])
  }
  assert.equal(first.run.state, 'partial')
  assert.deepEqual(states(first.run), ['badResponse', 'badResponse', 'badResponse', 'done'])
  assert.equal(first.run.units[2].label, 'February 2020')
  assert.deepEqual([first.run.imported, first.games], [3, 3])
  assert.deepEqual(reasons(first.run.skipped), { duplicate: 1, resultConflict: 1, variant: 1, unreadable: 3 })

  healthy = true
  const second = await importer.again()
  assert.deepEqual([second.run.state, second.run.imported, second.games], ['done', 1, 4])
  assert.equal(second.run.skipped.duplicate, 4)
  assert.deepEqual(players(dir), Array(4).fill(['Ada', 'Bo', 1]))
})

test('Chess.com reports a missing player, a redirect and a lost connection without guessing', async t => {
  for (const [respond, expected, count] of [
    [({ json }) => json({}, 404), ['notFound'], 1],
    [({ response }) => response.writeHead(301, { Location: '/pub/player/other/games/archives' }).end(), ['badResponse'], 1],
    [({ json }) => json({ archives: 'none' }), ['badResponse'], 1],
    [({ json }) => json({ archives: [] }), ['done'], 1],
    [({ url, json, response }) => url.endsWith('archives')
      ? json({ archives: ['01', '02', '03', '04'].map(month => archive('2020/' + month)) }) : response.destroy(),
      ['done', 'network', 'network', 'pending', 'pending'], 3]
  ]) {
    const site = await provider(t, respond)
    const { run } = await open(t, await profile(t), { fetch: site.fetch }).run({ kind: 'chesscom', username: 'ada' })
    assert.deepEqual(states(run), expected)
    assert.equal(run.state, expected.every(state => state === 'done') ? 'done' : 'partial')
    assert.equal(site.requests.length, count)
  }
})

test('Lichess streams one bounded record at a time and reports damage', async t => {
  const good = ndjson(lichess('aaaaaaaa', { White: 'ada_1' }), lichess('bbbbbbbb', { White: 'Bo', Black: 'Ada_1' }))
  const cases = [
    [good, 'done', 'done', 2, {}],
    [good.trimEnd(), 'done', 'done', 2, {}],
    [good + '{"error":"export failed"}\n', 'partial', 'badResponse', 2, { unreadable: 1 }],
    ['', 'done', 'done', 0, {}],
    [good + '{"id":"cccc', 'partial', 'truncated', 2, { unreadable: 1 }],
    ['{"id":\n' + good, 'partial', 'badResponse', 2, { unreadable: 1 }],
    [ndjson({ id: 'x'.repeat(2 << 20) }) + good, 'done', 'done', 2, { oversized: 1 }],
    [ndjson(lichess('dddddddd', { Variant: 'Atomic' }, { variant: 'atomic' }), lichess('eeeeeeee', {}, { variant: 'fromPosition' }),
      lichess('ffffffff', {}, { status: 'aborted', winner: undefined }), lichess('gggggggg', {}, { winner: 'white' }), {}, { variant: null }, 7) + good,
      'partial', 'badResponse', 2, { variant: 1, customStart: 1, unfinished: 1, resultConflict: 1, unreadable: 3 }]
  ]
  for (const [body, state, unit, imported, skipped] of cases) {
    const site = await provider(t, ({ stream }) => stream().end(body))
    const dir = await profile(t)
    const { run } = await open(t, dir, { fetch: site.fetch }).run({ kind: 'lichess', username: 'Ada_1' })
    assert.deepEqual([run.state, run.units[0].state, run.imported, reasons(run.skipped)], [state, unit, imported, skipped])
    assert.deepEqual(readTable(dir).map(({ user_sides }) => user_sides), [1, 2].slice(0, imported))
    assert.deepEqual(site.urls(), ['/api/games/user/Ada_1?pgnInJson=true&ongoing=false&finished=true&clocks=true'])
    assert.equal(site.requests[0].headers.accept, 'application/x-ndjson')
  }
  const html = await provider(t, ({ response }) => response.writeHead(200, { 'Content-Type': 'text/html' }).end('<p>\n<p>'))
  const { run } = await open(t, await profile(t), { fetch: html.fetch }).run({ kind: 'lichess', username: 'ada' })
  assert.deepEqual([states(run), reasons(run.skipped)], [['badResponse'], {}])
})

test('an offline retry keeps the last useful import until another one replaces it', async t => {
  const original = ndjson(lichess('aaaaaaaa'))
  let body = original
  const importer = open(t, await profile(t), {
    async fetch() {
      if (!body) throw new Error('Offline')
      return new Response(body, { headers: { 'Content-Type': 'application/x-ndjson' } })
    }
  })
  await importer.run({ kind: 'lichess', username: 'Ada' })
  body = ''
  assert.deepEqual(states((await importer.again()).run), ['network'])
  const replay = t.mock.method(Chess.prototype, 'loadPgn')
  body = original
  assert.equal((await importer.again()).run.skipped.duplicate, 1)
  assert.equal(replay.mock.callCount(), 0)
  body = ndjson(lichess('bbbbbbbb', {}, { pgn: pgn({}, '1. e4 e5 0-1') }))
  assert.equal((await importer.again()).run.imported, 1)
  body = original
  await importer.again()
  assert.equal(replay.mock.callCount(), 2)
})

test('each import budgets distinct keys by both count and total characters', t => {
  const replay = t.mock.method(Chess.prototype, 'loadPgn', () => {})
  for (const limit of [8192, 512]) {
    const lines = new MainlineCache()
    function validate(i) {
      const moves = [...i.toString(2).padStart(14, '0')].map(bit => bit === '0' ? 'Nf3' : 'Nc3')
      // 512 three-character moves with one extra disambiguation character fill 2,048.
      if (limit === 512) moves.push(...Array(497).fill('Nf6'), 'Nbd2')
      lines.validate(moves, '1/2-1/2')
    }
    validate(0)
    for (let i = 0; i <= limit; i++) validate(i)
    replay.mock.resetCalls()
    validate(limit - 1)
    assert.equal(replay.mock.callCount(), 0)
    validate(limit)
    assert.equal(replay.mock.callCount(), 1)
    lines.beginImport()
    validate(limit - 1)
    validate(limit)
    validate(limit)
    assert.equal(replay.mock.callCount(), 2)
  }
})

test('a retry checks fresh claims, tags and result markers even for the same moves', async t => {
  const original = lichess('aaaaaaaa')
  let body = ndjson(original)
  const site = await provider(t, ({ stream }) => stream().end(body))
  const dir = await profile(t)
  const importer = open(t, dir, { fetch: site.fetch })
  const first = await importer.run({ kind: 'lichess', username: 'Ada' })
  assert.equal(first.run.imported, 1)

  body = ndjson(
    original,
    { ...original, winner: 'white' },
    { ...original, players: { white: user('Other') } },
    { ...original, pgn: pgn({ Result: '1-0' }) },
    { ...original, winner: 'white', pgn: pgn({ Result: '1-0' }, mate + ' 1-0') },
    { ...original, pgn: pgn({ SetUp: '1' }) },
    { ...original, pgn: pgn({}, '1. e4 e5 0-1') },
    lichess('bbbbbbbb', { White: 'Bo', Black: 'Ada' })
  )
  const { run } = await importer.again()
  assert.deepEqual([run.state, run.imported, reasons(run.skipped)], ['done', 1, {
    duplicate: 1, resultConflict: 3, playerConflict: 1, customStart: 1, idConflict: 1
  }])
  assert.deepEqual(players(dir), [['Ada', 'Bo', 1], ['Bo', 'Ada', 2]])
})

test('only silence times out a long Lichess export', async t => {
  const ids = ['aaaaaaaa', 'bbbbbbbb', 'cccccccc', 'dddddddd', 'eeeeeeee']
  let silent = false
  const site = await provider(t, async ({ stream }) => {
    const response = stream()
    for (const id of ids) {
      response.write(ndjson(lichess(id)))
      await sleep(150)
    }
    if (!silent) response.end()
  })
  const dir = await profile(t)
  const importer = open(t, dir, { fetch: site.fetch, idleLimit: 400 })
  const { run } = await importer.run({ kind: 'lichess', username: 'ada' })
  assert.deepEqual([run.state, run.imported], ['done', 5])
  silent = true
  const second = await importer.again()
  assert.deepEqual([second.run.state, second.run.units[0].state, second.run.skipped.duplicate], ['partial', 'network', 5])
})

test('a 429 pauses the provider for at least a minute, even after reopening', async t => {
  const dir = await profile(t)
  let clock = Date.UTC(2020, 0, 1)
  let limits = [null, '90']
  const waits = []
  const site = await provider(t, ({ response, stream }) => {
    if (!limits.length) return stream().end(ndjson(lichess('aaaaaaaa')))
    const limit = limits.shift()
    response.writeHead(429, limit ? { 'Retry-After': limit } : {}).end()
  })
  const network = { fetch: site.fetch, now: () => clock, sleep: async ms => { waits.push(ms); clock += ms } }
  const importer = open(t, dir, network)
  const { run } = await importer.run({ kind: 'lichess', username: 'ada' })
  assert.deepEqual([run.state, run.imported, run.waitUntil], ['done', 1, null])
  assert.deepEqual(waits, [60000, 90000])

  limits = [new Date(clock + 3600000).toUTCString()]
  const limited = await importer.again()
  assert.deepEqual([limited.run.state, states(limited.run), limited.run.waitUntil], ['partial', ['rateLimited'], clock + 3600000])
  importer.close()

  const requests = site.requests.length
  const reopened = open(t, dir, network)
  const early = await reopened.run({ kind: 'lichess', username: 'someone' })
  assert.deepEqual([early.run.state, site.requests.length], ['partial', requests])
  clock += 3600001
  assert.equal((await reopened.again()).run.state, 'done')
  assert.equal(waits.length, 2)
})

test('stopping before or after a batch commit saves only the games already parsed', async t => {
  const body = ndjson(lichess('aaaaaaaa'), lichess('bbbbbbbb'))
  let now
  t.mock.method(performance, 'now', () => now)
  for (const [elapsed, saved] of [[25, 0], [250, 1]]) {
    now = 0
    const importer = open(t, await profile(t), { fetch: async () => {
      now = elapsed
      return new Response(body, { headers: { 'Content-Type': 'application/x-ndjson' } })
    } })
    importer.start({ kind: 'lichess', username: 'ada' })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(importer.status().games, saved)
    importer.stop()
    const { run, games } = await importer.finish()
    assert.deepEqual([run.state, run.imported, games], ['interrupted', 1, 1])
  }
})

test('stopping or crashing keeps committed games and only an explicit retry continues', async t => {
  const dir = await profile(t)
  let hold = true
  const site = await provider(t, ({ stream }) => {
    const response = stream()
    response.write(ndjson(lichess('aaaaaaaa')))
    if (!hold) response.end(ndjson(lichess('bbbbbbbb')))
  })
  const importer = open(t, dir, { fetch: site.fetch })
  importer.start({ kind: 'lichess', username: 'ada' })
  while (!importer.status().games && importer.status().run.state === 'running') await sleep(10)
  assert.deepEqual([importer.status().run.state, importer.status().run.imported], ['running', 1])
  importer.start({ kind: 'lichess', username: 'other' })
  assert.equal(importer.status().run.source.username, 'ada')

  // Reopen a snapshot taken after a commit while the server still holds the stream open.
  const copy = await profile(t)
  using db = new DatabaseSync(join(dir, 'games.sqlite'))
  db.exec(`VACUUM INTO '${join(copy, 'games.sqlite').replaceAll("'", "''")}'`)
  const { run, games } = open(t, copy).status()
  assert.deepEqual([run.state, run.imported, games], ['interrupted', 1, 1])

  importer.stop()
  const stopped = await importer.finish()
  assert.deepEqual([stopped.run.state, stopped.games], ['interrupted', 1])
  importer.close()

  hold = false
  const reopened = open(t, dir, { fetch: site.fetch })
  assert.deepEqual(reopened.status(), stopped)
  assert.equal(site.requests.length, 1)
  const retried = await reopened.again()
  assert.equal(site.requests.length, 2)
  assert.deepEqual([retried.run.state, retried.run.imported, retried.run.skipped.duplicate, retried.games], ['done', 1, 1, 2])
})

test('a blocked library reports a storage failure and recovers', async t => {
  const dir = await profile(t)
  const db = new DatabaseSync(join(dir, 'games.sqlite'))
  databases.add(() => db.isOpen && db.close())
  const site = await provider(t, ({ stream, attempt }) => {
    if (attempt === 1) db.exec('BEGIN IMMEDIATE')
    stream().end(ndjson(lichess('aaaaaaaa')))
  })
  const importer = open(t, dir, { fetch: site.fetch }, { timeout: 0 })
  const blocked = await importer.run({ kind: 'lichess', username: 'ada' })
  assert.deepEqual([blocked.run.state, states(blocked.run), blocked.run.imported, blocked.games], ['partial', ['storage'], 0, 0])
  assert.throws(() => importer.retry())
  db.exec('ROLLBACK')
  const recovered = await importer.again()
  assert.deepEqual([recovered.run.state, recovered.games], ['done', 1])
})

test('a PGN request needs a player name that could identify someone', () => {
  const start = player => parseRequest({ kind: 'start', source: { kind: 'pgn', player, files: ['C:/private.pgn'], username: 'ada' } })
  assert.deepEqual(start('  Łukasz van  Bo '), { kind: 'start', source: { kind: 'pgn', player: 'Łukasz van  Bo' } })
  for (const player of [undefined, null, 7, '', ' \t ', '?', '-', '...', 'N.N.', 'nn', 'Unknown', 'Anonymous',
    'Ada\0Bo', 'Ada\nBo', 'Ada\rBo', 'Ada\u2028Bo', 'x'.repeat(201)]) {
    assert.throws(() => start(player), String(player))
  }
})

test('a PGN game is saved with the side that carries the exact player name', async t => {
  const dir = await profile(t)
  const { run } = await importAs(t, dir, ' zoë  VAN bo ',
    pgn({ White: 'Zoë van Bo' }) + pgn({ White: 'Cy', Black: 'ZOE\u0308 van   Bo' }) + pgn({ White: 'Zoë van Bo', Black: 'Zoë van Bo' }),
    pgn({ White: 'Zoe van Bo' }) + pgn({ White: 'Zoë van Bo Jr' }) + pgn({ White: 'Bo, Zoë van' })
      + pgn({ White: '?', Black: null }) + mate + ' 0-1\n' + pgn({ White: 'Zoë van Bo' }).replace('[Black', '[white "Cy"]\n[Black'))
  assert.deepEqual(readTable(dir).map(({ user_sides }) => user_sides), [1, 2, 3])
  assert.deepEqual([run.imported, reasons(run.skipped)], [3, { noPlayer: 5, playerConflict: 1 }])
})

test('a corrected PGN name validates previously skipped games and a cut-off tail stays partial', async t => {
  const dir = await profile(t)
  const file = join(dir, 'tournament.pgn')
  await writeFile(file, pgn() + pgn({}, '1. e5 0-1') + pgn({ Result: '1-0' }, mate + ' 1-0')
    + pgn({ Result: '1-0' }) + pgn({ Result: '*' }, '1. e4 *') + pgn({}, '0-1')
    + pgn({}, '1. e4 @@ 0-1') + pgn({}, '1. e4'))
  const importer = open(t, dir)
  const scan = player => importer.run({ kind: 'pgn', player, files: [file] })
  const first = await scan('Cy')
  const common = { unfinished: 1, noMoves: 1, unreadable: 1, cutOff: 1 }
  assert.deepEqual([first.games, states(first.run), reasons(first.run.skipped)],
    [0, ['truncated'], { ...common, noPlayer: 3, resultConflict: 1 }])
  const second = await scan('Ada')
  assert.deepEqual([players(dir), second.run.state, reasons(second.run.skipped)],
    [[['Ada', 'Bo', 1]], 'partial', { ...common, illegal: 1, resultConflict: 2 }])
})

test('PGN player names survive Windows-1252, Latin-1 and UTF-8 exports', async t => {
  const dir = await profile(t)
  const encoded = tags => Buffer.from(pgn(tags), 'latin1')
  const { run } = await importAs(t, dir, 'Žiga O’Neil',
    encoded({ White: '\x8eiga O\x92Neil', Black: 'Jönsson' }),
    encoded({ White: '\x8cuvre', Black: '\x8eiga O\x92Neil' }),
    Buffer.from(pgn({ White: 'Žiga O’Neil', Black: 'Šárka' })))
  assert.deepEqual([run.imported, reasons(run.skipped)], [3, {}])
  assert.deepEqual(players(dir), [
    ['Žiga O’Neil', 'Jönsson', 1], ['Œuvre', 'Žiga O’Neil', 2], ['Žiga O’Neil', 'Šárka', 1]
  ])
})

test('a repeated placeholder cannot carry a name over from an incomplete header', async t => {
  for (const color of ['White', 'Black']) {
    const dir = await profile(t)
    const extra = (a, b) => '[' + color + ' "' + a + '"]\n\n' + pgn({ Event: null, [color]: b })
    const { run } = await importAs(t, dir, 'Ada', extra('Ada', '?') + extra('Unknown', 'Ada'))
    assert.deepEqual([players(dir), reasons(run.skipped)], [[], { playerConflict: 2 }])
  }
})

test('a placeholder name gives way to the real name in a later copy', async t => {
  const dir = await profile(t)
  const copies = ['?', '-', 'NN', 'N.N.', 'Unknown', 'Anonymous', 'Ada'].map(White => pgn({ Link: chesscomUrl(1), White }))
  const { run } = await importText(t, dir, copies.join(''))
  assert.deepEqual([players(dir), reasons(run.skipped)], [[['Ada', 'Bo', 2]], { duplicate: 6 }])
})

test('provider games are saved only when every source agrees on the requested player', async t => {
  const swapped = { White: 'Bo', Black: 'Ada' }
  const bare = { White: null, Black: '?' }
  const cases = [
    [['Ada', 'Bo'], {}, ['Ada', 'Bo', 1]],
    [['Bo', 'ADA'], swapped, ['Bo', 'ADA', 2]],
    [['Ada', 'Bo'], bare, ['Ada', 'Bo', 1]],
    [[], swapped, ['Bo', 'Ada', 2]],
    [[undefined, 'Bo'], {}, ['Ada', 'Bo', 1]],
    [['Ada', 'Bo'], swapped, 'playerConflict'],
    [['Ada', 'Bo'], { Black: 'Cy' }, 'playerConflict'],
    [[], { White: 'Ada"]\n[White "?' }, 'playerConflict'],
    [[], { White: 'Bo', Black: '?"]\n[Black "Ada' }, 'playerConflict'],
    [['Bo'], {}, 'playerConflict'],
    [['Ada', 'Ada'], bare, 'playerConflict'],
    [['Cy', 'Bo'], { White: 'Cy' }, 'noPlayer'],
    [[], bare, 'noPlayer']
  ]
  const records = {
    chesscom: ([white, black], tags) => chesscom(1, tags, {
      white: { username: white, result: 'checkmated' }, black: { username: black, result: 'win' }
    }),
    lichess: ([white, black], tags) => lichess('aaaaaaaa', tags, { players: { white: user(white), black: user(black) } })
  }
  async function importOne(kind, game, username = 'aDa') {
    const site = await provider(t, kind === 'lichess' ? ({ stream }) => stream().end(ndjson(game)) : oneMonth(game))
    const dir = await profile(t)
    const importer = open(t, dir, { fetch: site.fetch })
    const { run } = await importer.run({ kind, username })
    importer.close()
    return [run.state, players(dir), reasons(run.skipped)]
  }
  for (const [kind, record] of Object.entries(records)) {
    const unrelated = record(['Cy', 'Bo'], { White: 'Cy' })
    unrelated.pgn = pgn({ White: 'Cy' }, '1. e5 0-1')
    assert.deepEqual(await importOne(kind, unrelated), ['done', [], { illegal: 1 }])
    for (const names of [[], ['RooK', 'Bo'], ['Rook', 'Bo']]) {
      const [, saved] = await importOne(kind, record(names, { White: 'RooK' }), 'Rook')
      assert.deepEqual(saved, [], kind + ' must not turn the Kelvin sign into an account letter')
    }
    const label = ([names, tags]) => [kind, ...names, JSON.stringify(tags)].join(' ')
    const actual = await Promise.all(cases.map(async ([names, tags]) => [label([names, tags]), await importOne(kind, record(names, tags))]))
    assert.deepEqual(actual, cases.map(([names, tags, expected]) => [label([names, tags]),
      Array.isArray(expected) ? ['done', [expected], {}] : ['done', [], { [expected]: 1 }]]))
  }
  const game = lichess('aaaaaaaa', {}, { players: { white: { user: { name: 'Ada', id: 'cy' } } } })
  assert.deepEqual(await importOne('lichess', game), ['done', [], { playerConflict: 1 }], 'A Lichess name and ID must agree')
})

test('copies imported under both player names add up to both sides', async t => {
  const linked = pgn({ Link: chesscomUrl(7) })
  for (const [first, second] of [[linked, linked], [linked, pgn()], [pgn(), linked], [pgn(), pgn()]]) {
    const dir = await profile(t)
    for (const [player, text, sides] of [['Bo', first, 2], ['Bo', first, 2], ['Ada', second, 3], ['Bo', second, 3]]) {
      await importAs(t, dir, player, text)
      assert.deepEqual(players(dir), [['Ada', 'Bo', sides]])
    }
  }
})

test('a known game ID with a different player leaves the saved game alone', async t => {
  const dir = await profile(t)
  await importAs(t, dir, 'Ada', pgn({ Link: chesscomUrl(7), Black: '?', Date: null, Round: null }))
  const saved = readTable(dir)
  const clash = await importAs(t, dir, 'Bo', pgn({ Link: chesscomUrl(7), White: 'Cy', Round: '4', TimeControl: '60' }))
  assert.deepEqual([reasons(clash.run.skipped), readTable(dir)], [{ idConflict: 1 }, saved])
  assert.deepEqual(players(dir), [['Ada', '?', 1]])
  const copy = await importAs(t, dir, 'Bo', pgn({ Link: chesscomUrl(7), White: '?' }))
  assert.deepEqual([reasons(copy.run.skipped), players(dir)], [{ duplicate: 1 }, [['Ada', 'Bo', 3]]])
})

test('incomplete copies cannot move a known player to the opposite side', async t => {
  for (const [one, other] of [['White', 'Black'], ['Black', 'White']]) {
    const dir = await profile(t)
    const partial = color => pgn({ Link: chesscomUrl(7), White: '?', Black: '?', [color]: 'Ada' })
    await importAs(t, dir, 'Ada', partial(one))
    const saved = readTable(dir)
    const clash = await importAs(t, dir, 'Ada', partial(other))
    assert.deepEqual([reasons(clash.run.skipped), readTable(dir)], [{ idConflict: 1 }, saved])
  }
})

test('an explicit two-sided game and partial copies agree in either order', async t => {
  const both = pgn({ Link: chesscomUrl(8), Black: 'Ada' })
  for (const color of ['White', 'Black']) {
    const partial = pgn({ Link: chesscomUrl(8), Black: 'Ada', [color]: '?' })
    for (const [first, second] of [[both, partial], [partial, both]]) {
      const dir = await profile(t)
      await importAs(t, dir, 'Ada', first)
      const { run } = await importAs(t, dir, 'Ada', second)
      assert.deepEqual([players(dir), reasons(run.skipped)], [[['Ada', 'Ada', 3]], { duplicate: 1 }])
    }
  }
})

test('a completed linked record joins the matching unlinked copy but keeps rematches', async t => {
  const Link = chesscomUrl(10)
  for (const missing of [{ Date: null }, { Black: '?' }]) {
    for (const reverse of [false, true]) {
      const dir = await profile(t)
      const linked = ['Ada', pgn({ Link, ...missing, Round: '1' })]
      const annotated = pgn({ Round: '1', TimeControl: '300' }, '1. f3 {[%clk 0:04:57] note} e5 2. g4 Qh4# 0-1')
      const unlinked = ['Bo', annotated + pgn({ Round: '2' })]
      for (const [name, text] of reverse ? [unlinked, linked] : [linked, unlinked]) {
        await importAs(t, dir, name, text)
      }
      await importAs(t, dir, 'Ada', pgn({ Link }))
      const rows = readTable(dir).sort((a, b) => a.round.localeCompare(b.round))
      assert.deepEqual(rows.map(row => [row.round, row.time_control, row.provider_id, row.user_sides]),
        [['1', '300', 'chesscom:live:10', 3], ['2', null, null, 2]])
      assert.equal(rows[0].pgn.trim(), linked[1].trim())
      assert.deepEqual(readTable(dir, 'merged_pgn').map(row => [row.game_id, row.source, row.pgn.trim()]),
        [[rows[0].id, 'pgn', annotated.trim()]])
    }
  }
})

test('an interrupted merge restores both original games and their sides', async t => {
  const dir = await profile(t)
  const Link = chesscomUrl(13)
  await importAs(t, dir, 'Ada', pgn({ Link, Black: '?' }))
  await importAs(t, dir, 'Bo', pgn())
  const before = readTable(dir)
  const db = new DatabaseSync(join(dir, 'games.sqlite'))
  try {
    db.exec("CREATE TRIGGER blocked AFTER DELETE ON game BEGIN SELECT RAISE(ABORT, 'blocked'); END")
    await importAs(t, dir, 'Ada', pgn({ Link }))
    assert.deepEqual(readTable(dir), before)
    assert.deepEqual(readTable(dir, 'merged_pgn'), [])
    db.exec('DROP TRIGGER blocked')
    await importAs(t, dir, 'Ada', pgn({ Link }))
    assert.deepEqual(players(dir), [['Ada', 'Bo', 3]])
    assert.equal(readTable(dir, 'merged_pgn').length, 1)
  } finally { db.close() }
})

test('contradictory rematch details cannot collapse two saved games', async t => {
  const Link = chesscomUrl(12)
  for (const [field, first, second] of [
    ['StartTime', '10:00:00', '11:00:00'], ['Round', '1', '2'], ['TimeControl', '60', '300'],
    ['Date', '2020.01.01', '2020.01.02']
  ]) {
    const dir = await profile(t)
    await importAs(t, dir, 'Ada', pgn({ Link, Black: '?', [field]: first }))
    await importAs(t, dir, 'Bo', pgn({ [field]: first }))
    await importAs(t, dir, 'Ada', pgn({ Link, [field]: second }))
    assert.deepEqual(readTable(dir).map(row => [row.provider_id, row.user_sides]),
      [['chesscom:live:12', 1], [null, 2]], field)
  }
})

test('a copy without a round cannot change either of two possible rematches', async t => {
  const dir = await profile(t)
  await importAs(t, dir, 'Bo', pgn({ Round: '1' }) + pgn({ Round: '2' }))
  await importAs(t, dir, 'Ada', pgn() + pgn())
  assert.deepEqual(readTable(dir).map(row => [row.round, row.user_sides]), [['1', 2], ['2', 2], [null, 1]])
  const linked = await profile(t)
  await importAs(t, linked, 'Bo', pgn({ Link: chesscomUrl(1) }) + pgn({ Link: chesscomUrl(2) }))
  await importAs(t, linked, 'Ada', pgn() + pgn())
  assert.deepEqual(readTable(linked).map(row => row.user_sides), [2, 2, 1])
})

test('a plain copy never adds a game to three rematches, whatever the import order', async t => {
  const orders = items => items.length < 2 ? [items]
    : items.flatMap((item, i) => orders(items.toSpliced(i, 1)).map(rest => [item, ...rest]))
  const rematches = [['Ada', pgn({ Round: '1' })], ['Ada', pgn({ Round: '2' })], ['Bo', pgn({ Round: '3' })]]
  for (const player of ['Ada', 'Bo']) {
    for (const order of orders([...rematches, [player, pgn()]])) {
      const dir = await profile(t)
      for (const [name, text] of order) await importAs(t, dir, name, text)
      assert.deepEqual(readTable(dir).map(row => row.round).sort(), ['1', '2', '3'],
        order.map(([name, text]) => name + ' ' + /Round "(.)"/.exec(text)[1]).join(', '))
    }
  }
})

test('an exact copy still adds its side when another rematch has that side', async t => {
  const dir = await profile(t)
  await importAs(t, dir, 'Ada', pgn({ Round: '1' }) + pgn({ Round: '2' }))
  await importAs(t, dir, 'Bo', pgn())
  await importAs(t, dir, 'Ada', pgn())
  assert.deepEqual(readTable(dir).map(row => [row.round, row.user_sides]), [['1', 1], ['2', 1], [null, 3]])
})

test('a new game ID cannot be assigned to an arbitrary rematch', async t => {
  const dir = await profile(t)
  const linked = pgn({ Link: chesscomUrl(11) })
  await importAs(t, dir, 'Bo', pgn({ Round: '1' }) + pgn({ Round: '2' }))
  await importAs(t, dir, 'Ada', linked + linked)
  assert.deepEqual(readTable(dir).map(row => [row.round, row.provider_id, row.user_sides]),
    [['1', null, 2], ['2', null, 2], [null, 'chesscom:live:11', 1]])
})

test('a linked game with two possible rematches never absorbs either one', async t => {
  const dir = await profile(t)
  const Link = chesscomUrl(11)
  await importAs(t, dir, 'Ada', pgn({ Link, Date: null }))
  await importAs(t, dir, 'Bo', pgn({ Round: '1' }) + pgn({ Round: '2' }))
  await importAs(t, dir, 'Ada', pgn({ Link }))
  assert.deepEqual(readTable(dir).map(row => [row.round, row.user_sides]), [[null, 1], ['1', 2], ['2', 2]])
})

test('linked copies check both names and ignore case before combining sides', async t => {
  const dir = await profile(t)
  const Link = chesscomUrl(9)
  await importAs(t, dir, 'Ada', pgn({ Link }))
  const saved = readTable(dir)
  for (const color of ['White', 'Black']) {
    const { run } = await importAs(t, dir, 'Cy', pgn({ Link, [color]: 'Cy' }))
    assert.deepEqual([readTable(dir), reasons(run.skipped)], [saved, { idConflict: 1 }])
  }
  await importAs(t, dir, 'bo', pgn({ Link, White: 'ADA', Black: 'BO' }))
  assert.deepEqual(players(dir), [['Ada', 'Bo', 3]])
})

test('versions 0 through 2 are refused without changing the file', async t => {
  const file = join(await profile(t), 'games.sqlite')
  for (const version of [0, 1, 2]) {
    const db = new DatabaseSync(file)
    db.exec("CREATE TABLE IF NOT EXISTS game (pgn TEXT); INSERT INTO game VALUES ('kept')")
    db.exec('PRAGMA user_version = ' + version)
    db.close()
    const before = await readFile(file)
    assert.throws(() => openLibrary(file).close(), /Unknown library version/)
    assert.deepEqual(await readFile(file), before)
  }
})

test('a locked, damaged or newer library is refused without a change', async t => {
  const dir = await profile(t)
  const before = await importText(t, dir, pgn())
  const file = join(dir, 'games.sqlite')
  const db = new DatabaseSync(file)
  databases.add(() => db.isOpen && db.close())
  const contents = () => ['sqlite_schema', 'game', 'latest_run'].map(table => db.prepare('SELECT * FROM ' + table).all())
  const old = contents()
  db.exec('PRAGMA user_version = 3; BEGIN IMMEDIATE')
  assert.throws(() => openLibrary(file, { timeout: 0 }).close(), /locked/)
  db.exec('ROLLBACK')
  assert.throws(() => openLibrary(file).close(), /shuffle already exists/)
  assert.deepEqual([db.prepare('PRAGMA user_version').get().user_version, contents()], [3, old])
  for (const version of [99, -1]) {
    db.exec('PRAGMA user_version = ' + version)
    assert.throws(() => openLibrary(file).close(), /Unknown library version/)
    assert.deepEqual([db.prepare('PRAGMA user_version').get().user_version, contents()], [version, old])
  }
  db.exec('DROP TABLE shuffle; PRAGMA user_version = 3')
  db.close()
  assert.deepEqual(open(t, dir).status(), before)
})

test('the library itself rejects a game without a valid side', async t => {
  const dir = await profile(t)
  await importText(t, dir, pgn())
  const db = new DatabaseSync(join(dir, 'games.sqlite'))
  try {
    for (const value of ['NULL', 0, 4, -1]) assert.throws(() => db.exec('UPDATE game SET user_sides = ' + value), /constraint/)
  } finally { db.close() }
})
