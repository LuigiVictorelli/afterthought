import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { Chess } from 'chess.js'
import { parseRequest } from '../build/import.js'
import { createImporter } from '../build/importer.js'
import { openLibrary } from '../build/library.js'
import { readGame, readLines, splitGames } from '../build/pgn.js'

const mate = '1. f3 e5 2. g4 Qh4#'
function pgn(tags = {}, movetext = mate + ' 0-1') {
  const all = { Event: 'Synthetic', Site: '?', Date: '2020.01.01', Round: '-', White: 'Ada', Black: 'Bo', Result: '0-1', ...tags }
  return Object.entries(all).filter(([, value]) => value !== null)
    .map(([name, value]) => `[${name} "${value}"]\n`).join('') + `\n${movetext}\n\n`
}
const chesscomUrl = id => 'https://www.chess.com/game/live/' + id
const chesscom = (id, tags = {}, more = {}) => ({
  url: chesscomUrl(id), rules: 'chess', white: { result: 'checkmated' }, black: { result: 'win' },
  pgn: pgn({ Site: 'Chess.com', Link: chesscomUrl(id), Round: String(id), ...tags }), ...more
})
const lichess = (id, tags = {}, more = {}) => ({
  id, variant: 'standard', status: 'mate', winner: 'black',
  pgn: pgn({ Site: 'https://lichess.org/' + id, White: 'Ada ' + id, ...tags }), ...more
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

function open(t, dir, network = {}) {
  const library = openLibrary(join(dir, 'games.sqlite'))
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

async function importText(t, dir, ...texts) {
  const files = await Promise.all(texts.map(async (text, i) => {
    const file = join(dir, `games-${i}.pgn`)
    await writeFile(file, text)
    return file
  }))
  const importer = open(t, dir)
  const status = await importer.run({ kind: 'pgn', files })
  importer.close()
  return status
}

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
    const stream = () => {
      response.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8' })
      response.flushHeaders()
      return response
    }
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

test('requests accept only the two providers, PGN files and a plain username', () => {
  for (const kind of ['status', 'stop', 'retry']) assert.deepEqual(parseRequest({ kind, extra: 1 }), { kind })
  assert.deepEqual(parseRequest({ kind: 'start', source: { kind: 'lichess', username: 'a_B-9', url: 'x' } }),
    { kind: 'start', source: { kind: 'lichess', username: 'a_B-9' } })
  assert.deepEqual(parseRequest({ kind: 'start', source: { kind: 'pgn', files: ['C:/private.pgn'] } }),
    { kind: 'start', source: { kind: 'pgn' } })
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
    resultConflict: [pgn({ Result: '1-0' }), pgn({ Result: '1-0' }, mate + ' 1-0')],
    variant: [pgn({ Variant: 'Chess960' }), pgn({ Variant: 'Crazyhouse' })],
    customStart: [pgn({ SetUp: '1', FEN: '4k3/8/8/8/8/8/8/4K2R w K - 0 1' }), pgn({ Variant: 'From Position' })],
    unfinished: [pgn({ Result: '*' }, '1. e4 e5 *')],
    noMoves: [pgn({}, '0-1')],
    cutOff: [pgn({}, '1. f3 e5 2. g4')],
    illegal: [pgn({}, '1. e4 e5 2. Ke3 0-1'), pgn({}, '1. e4 -- 0-1'.replace('--', 'Zz9'))],
    unreadable: [pgn({}, '1. e4 @@ 0-1'), pgn({}, '1. e4 (1. d4)) e5 0-1'), pgn({ Event: 'Broken' }).replace('"]', '')],
    oversized: [pgn({}, `1. e4 {${'x'.repeat(2 << 20)}} e5 0-1`), pgn({}, `1. e4 {${'line\n'.repeat(3 << 18)}} e5 0-1`)]
  }
  const mixed = Object.values(rejected).flatMap((games, i) => [...games, accepted[i] ?? '']).join('')
  const expected = Object.fromEntries(Object.entries(rejected).map(([reason, games]) => [reason, games.length]))
  for (const text of [mixed, '\ufeff' + mixed.replaceAll('\n', '\r\n')]) {
    const { games, run } = await importText(t, await profile(t), text)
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
  assert.deepEqual(await collect(one()), await collect(whole()))
  assert.equal((await collect(one())).length, 2)

  const dir = await profile(t)
  const bare = `${mate} 0-1\n1. e4 e5 1-0\n`
  const { run } = await importText(t, dir, bytes, bare + pgn({ White: 'Lost' }, '1. e4 {never closed') + pgn({ White: 'Next' }),
    Buffer.from(pgn({ White: 'Jönsson' }), 'latin1'))
  assert.deepEqual([run.state, run.imported, reasons(run.skipped)], ['done', 6, { cutOff: 1 }])
  const db = new DatabaseSync(join(dir, 'games.sqlite'))
  const saved = db.prepare('SELECT white, moves FROM game ORDER BY id').all()
  db.close()
  assert.deepEqual(saved.map(({ white }) => white), [...names, '?', '?', 'Next', 'Jönsson'])
  assert.equal(saved[0].moves, 'f3 e5 g4 Qh4')
})

test('a file that ends mid-game or cannot be opened leaves the import partial', async t => {
  const dir = await profile(t)
  const file = join(dir, 'cut.pgn')
  await writeFile(file, pgn() + pgn({ White: 'Cut' }).slice(0, -8))
  const importer = open(t, dir)
  const first = await importer.run({ kind: 'pgn', files: [join(dir, 'missing.pgn'), file] })
  assert.equal(first.run.state, 'partial')
  assert.deepEqual(first.run.units, [{ label: 'missing.pgn', state: 'file' }, { label: 'cut.pgn', state: 'truncated' }])
  assert.deepEqual([first.run.imported, reasons(first.run.skipped)], [1, { cutOff: 1 }])
  assert.ok(!JSON.stringify(first).includes(JSON.stringify(dir).slice(1, -1)), 'The page never receives a path')

  await writeFile(file, pgn() + pgn({ White: 'Cut' }))
  await writeFile(join(dir, 'missing.pgn'), pgn({ White: 'Found' }))
  const second = await importer.again()
  assert.deepEqual([second.run.state, second.run.imported, second.games], ['done', 2, 3])
  assert.deepEqual(reasons(second.run.skipped), { duplicate: 1 })
})

test('provider IDs and game details separate rematches from copies', async t => {
  const dir = await profile(t)
  const plain = pgn({ Site: '?' })
  const linked = id => pgn({ Link: chesscomUrl(id) })
  const steps = [
    [plain + plain, 1, { duplicate: 1 }],
    [plain.replace('Ada', 'ADA') + mate + ' 0-1\n', 1, { duplicate: 1 }],
    [linked(1), 0, { duplicate: 1 }],
    [linked(2) + linked(3), 2, {}],
    [plain + linked(1) + linked(2), 0, { duplicate: 3 }],
    [pgn({ Link: chesscomUrl(2), Result: '1-0' }, '1. e4 e5 1-0'), 0, { idConflict: 1 }],
    [pgn({ Site: 'https://lichess.org/abcdefgh' }) + pgn({ Site: 'https://lichess.org/abcdefghWXYZ#7' }), 1, { duplicate: 1 }],
    [pgn({ White: 'Control', TimeControl: '60' }) + pgn({ White: 'Control', TimeControl: '300' }), 2, {}],
    [pgn({ White: 'Cy', Round: '1' }) + pgn({ White: 'Cy', Round: '2' }), 2, {}],
    [pgn({ White: 'Di', UTCDate: '2020.01.01', UTCTime: '10:00:00' }) + pgn({ White: 'Di', UTCDate: '2020.01.01', UTCTime: '10:05:00' }), 2, {}],
    [pgn({ White: 'Di' }) + pgn({ White: 'Di', Date: '2020.01.02' }), 1, { duplicate: 1 }]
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
  await importText(t, dir, original + pgn({ Link: chesscomUrl(2), White: 'Other' }, '1. d4 d5 0-1'))
  const site = await provider(t, ({ json, url }) => url.endsWith('/archives')
    ? json({ archives: [archive('2020/01')] })
    : json({ games: [chesscom(1, { TimeControl: '60' }), chesscom(2, { White: 'Other' })] }))
  const importer = open(t, dir, { fetch: site.fetch })
  const { run } = await importer.run({ kind: 'chesscom', username: 'ada' })
  assert.deepEqual(reasons(run.skipped), { duplicate: 1, idConflict: 1 })
  importer.close()
  const db = new DatabaseSync(join(dir, 'games.sqlite'))
  try {
    assert.equal(db.prepare("SELECT moves FROM game WHERE white = 'Other'").get().moves, 'd4 d5')
  } finally { db.close() }
  const again = await importText(t, dir, pgn({ TimeControl: '300' }))
  assert.equal(again.games, 3)
})

test('a linked game acquires missing players and date before an unlinked copy arrives', async t => {
  const dir = await profile(t)
  await importText(t, dir, pgn({ Link: chesscomUrl(7), Date: '????.??.??', White: '?' }))
  const site = await provider(t, ({ json, url }) => url.endsWith('/archives')
    ? json({ archives: [archive('2020/01')] })
    : json({ games: [chesscom(7)] }))
  const importer = open(t, dir, { fetch: site.fetch })
  await importer.run({ kind: 'chesscom', username: 'ada' })
  importer.close()
  const { games, run } = await importText(t, dir, pgn())
  assert.deepEqual([games, reasons(run.skipped)], [1, { duplicate: 1 }])
})

test('local times distinguish rematches and equivalent promotions match', async t => {
  const promotion = '1. a4 h5 2. a5 h4 3. a6 h3 4. axb7 hxg2 5. bxa8=Q 0-1'
  const data = pgn({ Time: '01:00:00' }) + pgn({ Time: '02:00:00' }) +
    pgn({ StartTime: '03:00:00' }) + pgn({}, promotion) + pgn({}, promotion.replace('=Q', 'Q'))
  const { games, run } = await importText(t, await profile(t), data)
  assert.deepEqual([games, reasons(run.skipped)], [4, { duplicate: 1 }])
})

test('oversized games do not swallow later headerless games', async t => {
  for (const moves of ['1. d4 {' + 'x'.repeat(2 << 20) + '} d5 0-1',
    '1. e4 e5{' + 'x'.repeat(2 << 20) + '}0-1', '1. d4 {' + 'chunk\n'.repeat(200000) + '} d5 0-1']) {
    const { games, run } = await importText(t, await profile(t),
      moves + ' {end}\n1. e4 e5 1-0\n1. f3 e5 2. g4 Qh4# 0-1\n')
    assert.deepEqual([games, reasons(run.skipped)], [2, { oversized: 1 }])
  }
})

test('a truncated final header leaves the file available for retry', async t => {
  const { games, run } = await importText(t, await profile(t), pgn() + '[Event "Synth')
  assert.deepEqual([games, run.state, states(run)], [1, 'partial', ['truncated']])
})

test('invalid provider metadata cannot be mistaken for a variant', async t => {
  for (const kind of ['chesscom', 'lichess']) {
    const site = await provider(t, ({ json, url, stream }) => {
      if (kind === 'lichess') return stream().end(ndjson({ variant: null, error: 'failed' }))
      if (url.endsWith('/archives')) return json({ archives: [archive('2020/01')] })
      json({ games: [{ rules: null, error: 'failed' }] })
    })
    const { run } = await open(t, await profile(t), { fetch: site.fetch }).run({ kind, username: 'ada' })
    assert.deepEqual([run.state, reasons(run.skipped)], ['partial', { unreadable: 1 }])
  }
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
      chesscom(5, {}, { white: { result: 'win' }, black: { result: 'resigned' } }), ...(healthy ? [] : [null, {}])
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
  assert.deepEqual(reasons(first.run.skipped), { duplicate: 1, resultConflict: 1, variant: 1, unreadable: 2 })

  healthy = true
  const second = await importer.again()
  assert.deepEqual([second.run.state, second.run.imported, second.games], ['done', 1, 4])
  assert.equal(second.run.skipped.duplicate, 4)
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
  const good = ndjson(lichess('aaaaaaaa'), lichess('bbbbbbbb'))
  const cases = [
    [good, 'done', 'done', 2, {}],
    [good.trimEnd(), 'done', 'done', 2, {}],
    [good + '{"error":"export failed"}\n', 'partial', 'badResponse', 2, { unreadable: 1 }],
    ['', 'done', 'done', 0, {}],
    [good + '{"id":"cccc', 'partial', 'truncated', 2, { unreadable: 1 }],
    ['{"id":\n' + good, 'partial', 'badResponse', 2, { unreadable: 1 }],
    [ndjson({ id: 'x'.repeat(2 << 20) }) + good, 'done', 'done', 2, { oversized: 1 }],
    [ndjson(lichess('dddddddd', { Variant: 'Atomic' }, { variant: 'atomic' }), lichess('eeeeeeee', {}, { variant: 'fromPosition' }),
      lichess('ffffffff', {}, { status: 'aborted', winner: undefined }), lichess('gggggggg', {}, { winner: 'white' }), {}, 7) + good,
      'partial', 'badResponse', 2, { variant: 1, customStart: 1, unfinished: 1, resultConflict: 1, unreadable: 2 }]
  ]
  for (const [body, state, unit, imported, skipped] of cases) {
    const site = await provider(t, ({ stream }) => stream().end(body))
    const { run } = await open(t, await profile(t), { fetch: site.fetch }).run({ kind: 'lichess', username: 'Ada_1' })
    assert.deepEqual([run.state, run.units[0].state, run.imported, reasons(run.skipped)], [state, unit, imported, skipped])
    assert.deepEqual(site.urls(), ['/api/games/user/Ada_1?pgnInJson=true&ongoing=false&finished=true'])
    assert.equal(site.requests[0].headers.accept, 'application/x-ndjson')
  }
  const html = await provider(t, ({ response }) => response.writeHead(200, { 'Content-Type': 'text/html' }).end('<p>\n<p>'))
  const { run } = await open(t, await profile(t), { fetch: html.fetch }).run({ kind: 'lichess', username: 'ada' })
  assert.deepEqual([states(run), reasons(run.skipped)], [['badResponse'], {}])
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

test('stopping keeps saved games, and only an explicit retry continues', async t => {
  const dir = await profile(t)
  let hold = true
  const site = await provider(t, ({ stream }) => {
    const response = stream()
    response.write(ndjson(lichess('aaaaaaaa')))
    if (!hold) response.end(ndjson(lichess('bbbbbbbb')))
  })
  const importer = open(t, dir, { fetch: site.fetch })
  importer.start({ kind: 'lichess', username: 'ada' })
  while (!importer.status().games) await sleep(10)
  assert.deepEqual([importer.status().run.state, importer.status().run.imported], ['running', 1])
  importer.start({ kind: 'lichess', username: 'other' })
  assert.equal(importer.status().run.source.username, 'ada')
  importer.stop()
  const stopped = await importer.finish()
  assert.deepEqual([stopped.run.state, stopped.games], ['interrupted', 1])
  importer.close()

  hold = false
  const reopened = open(t, dir, { fetch: site.fetch })
  assert.deepEqual(reopened.status(), stopped)
  await sleep(100)
  assert.equal(site.requests.length, 1)
  const retried = await reopened.again()
  assert.deepEqual([retried.run.state, retried.run.imported, retried.run.skipped.duplicate, retried.games], ['done', 1, 1, 2])
})

test('a crash leaves consistent totals marked interrupted', async t => {
  const dir = await profile(t)
  const large = join(dir, 'large.pgn')
  await writeFile(large, Array.from({ length: 6000 }, (_, i) => pgn({ White: 'Player ' + i })).join(''))
  const crashed = open(t, dir)
  crashed.start({ kind: 'pgn', files: [large] })
  while (!crashed.status().run.imported) await sleep(1)
  const copy = await profile(t)
  const db = new DatabaseSync(join(dir, 'games.sqlite'))
  db.exec(`VACUUM INTO '${join(copy, 'games.sqlite').replaceAll("'", "''")}'`)
  db.close()

  const { games, run } = open(t, copy).status()
  assert.equal(run.state, 'interrupted')
  assert.ok(games > 0 && games < 6000)
  assert.equal(run.imported, games)

  const finished = await crashed.finish()
  assert.deepEqual([finished.run.state, finished.run.imported, finished.games], ['done', 6000, 6000])
  const again = await crashed.again()
  assert.deepEqual([again.run.imported, again.run.skipped.duplicate, again.games], [0, 6000, 6000])
})

test('a blocked library reports a storage failure and recovers', async t => {
  const dir = await profile(t)
  const db = new DatabaseSync(join(dir, 'games.sqlite'))
  databases.add(() => db.isOpen && db.close())
  const site = await provider(t, ({ stream }) => {
    db.exec('BEGIN IMMEDIATE')
    stream().end(ndjson(lichess('aaaaaaaa')))
  })
  const importer = open(t, dir, { fetch: site.fetch })
  const blocked = await importer.run({ kind: 'lichess', username: 'ada' })
  assert.deepEqual([blocked.run.state, states(blocked.run), blocked.run.imported, blocked.games], ['partial', ['storage'], 0, 0])
  assert.throws(() => importer.retry())
  db.exec('ROLLBACK')
  const db2 = await provider(t, ({ stream }) => stream().end(ndjson(lichess('aaaaaaaa'))))
  importer.close()
  const recovered = await open(t, dir, { fetch: db2.fetch }).run({ kind: 'lichess', username: 'ada' })
  assert.deepEqual([recovered.run.state, recovered.games], ['done', 1])
})

test('strict and sloppy PGN moves normalize and deduplicate identically', async t => {
  const cases = [
    [
      '1. a4 h5 2. a5 h4 3. a6 h3 4. axb7 hxg2 5. bxa8=Q 0-1',
      '1. a4 h5 2. a5 h4 3. a6 h3 4. axb7 hxg2 5. bxa8Q 0-1',
      'a4 h5 a5 h4 a6 h3 axb7 hxg2 bxa8=Q'
    ],
    [
      '1. e4 e5 2. Nf3 Nc6 3. Bb5 a6 4. Ba4 Nf6 5. O-O 0-1',
      '1. e4 e5 2. Nf3 Nc6 3. Bb5 a6 4. Ba4 Nf6 5. 0-0 0-1',
      'e4 e5 Nf3 Nc6 Bb5 a6 Ba4 Nf6 O-O'
    ],
    [
      '1. d4 d5 2. Nc3 Nc6 3. Bf4 Bf5 4. Qd2 Qd7 5. O-O-O 0-1',
      '1. d4 d5 2. Nc3 Nc6 3. Bf4 Bf5 4. Qd2 Qd7 5. 0-0-0 0-1',
      'd4 d5 Nc3 Nc6 Bf4 Bf5 Qd2 Qd7 O-O-O'
    ],
    [
      '1. e4 d5 2. exd5 0-1',
      '1. e4 d5 2. ed5 0-1',
      'e4 d5 exd5'
    ]
  ]
  for (const [canonical, variant, expectedMoves] of cases) {
    const a = readGame(pgn({}, canonical))
    const b = readGame(pgn({}, variant))
    assert.equal(typeof a, 'object')
    assert.equal(typeof b, 'object')
    assert.equal(a.moves, expectedMoves)
    assert.equal(b.moves, expectedMoves)
    assert.equal(a.fingerprint, b.fingerprint)
  }

  const dir = await profile(t)
  const records = cases.flatMap(([canonical, variant], i) => [
    { variant: 'standard', status: 'resign', winner: 'black', pgn: pgn({ Site: '?', White: `Norm ${i}` }, canonical) },
    { variant: 'standard', status: 'resign', winner: 'black', pgn: pgn({ Site: '?', White: `Norm ${i}` }, variant) }
  ])
  const site = await provider(t, ({ stream }) => stream().end(ndjson(...records)))
  const importer = open(t, dir, { fetch: site.fetch })
  const { games, run } = await importer.run({ kind: 'lichess', username: 'ada' })
  importer.close()
  assert.deepEqual([run.state, games, reasons(run.skipped)], ['done', cases.length, { duplicate: cases.length }])
  const db = new DatabaseSync(join(dir, 'games.sqlite'))
  try {
    const saved = db.prepare('SELECT moves FROM game ORDER BY id').all().map(({ moves }) => moves)
    assert.deepEqual(saved, cases.map(([, , expectedMoves]) => expectedMoves))
  } finally { db.close() }
})

test('strict readGame skips Chess.prototype.history on standard PGN games', t => {
  const original = Chess.prototype.history
  let calls = 0
  Chess.prototype.history = function (...args) {
    calls++
    return original.apply(this, args)
  }
  t.after(() => { Chess.prototype.history = original })

  const strictGames = [
    [pgn(), 'f3 e5 g4 Qh4'],
    [pgn({}, '1. a4 h5 2. a5 h4 3. a6 h3 4. axb7 hxg2 5. bxa8=Q 0-1'), 'a4 h5 a5 h4 a6 h3 axb7 hxg2 bxa8=Q'],
    [pgn({}, '1. a4 h5 2. a5 h4 3. a6 h3 4. axb7 hxg2 5. bxa8Q 0-1'), 'a4 h5 a5 h4 a6 h3 axb7 hxg2 bxa8=Q']
  ]
  for (const [text, expected] of strictGames) {
    const game = readGame(text)
    assert.equal(typeof game, 'object')
    assert.equal(game.moves, expected)
  }
  assert.equal(calls, 0)

  const sloppyGames = [
    [pgn({}, '1. e4 e5 2. Nf3 Nc6 3. Bb5 a6 4. Ba4 Nf6 5. 0-0 0-1'), 'e4 e5 Nf3 Nc6 Bb5 a6 Ba4 Nf6 O-O'],
    [pgn({}, '1. e4 d5 2. ed5 0-1'), 'e4 d5 exd5']
  ]
  for (const [text, expected] of sloppyGames) {
    const game = readGame(text)
    assert.equal(typeof game, 'object')
    assert.equal(game.moves, expected)
  }
  assert.equal(calls, sloppyGames.length)
})
