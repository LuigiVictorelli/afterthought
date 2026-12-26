import { DatabaseSync } from 'node:sqlite'
import { normalName, type Provider, type Run, type Skip } from './import'
import { recaptures } from './practice'
import { fingerprint, userSides, type Game } from './pgn'
import { installAttempts, installPractice, installShuffle, practiceStore, prepareSpeeds } from './practice-store'

const schema = 6

function upgrade(db: DatabaseSync, empty: boolean) {
  const found = db.prepare('PRAGMA user_version').get()?.user_version
  if (found === schema) return
  if (found === 0 && empty) {
    db.exec(`
      CREATE TABLE game (
        id INTEGER PRIMARY KEY, source TEXT NOT NULL, provider_id TEXT UNIQUE,
        fingerprint TEXT NOT NULL, started TEXT, round TEXT,
        white TEXT NOT NULL, black TEXT NOT NULL, date TEXT, result TEXT NOT NULL,
        time_control TEXT, moves TEXT NOT NULL, pgn TEXT NOT NULL,
        user_sides INTEGER NOT NULL CHECK (user_sides IN (1, 2, 3))
      ) STRICT;
      CREATE INDEX game_fingerprint ON game (fingerprint);
      CREATE TABLE merged_pgn (
        game_id INTEGER NOT NULL REFERENCES game(id), source TEXT NOT NULL, pgn TEXT NOT NULL
      ) STRICT;
      CREATE TABLE latest_run (id INTEGER PRIMARY KEY CHECK (id = 1), run TEXT NOT NULL) STRICT;
      CREATE TABLE cooldown (provider TEXT PRIMARY KEY, until INTEGER NOT NULL) STRICT;
    `)
    installPractice(db)
    installAttempts(db)
  } else if (found !== 3 && found !== 4 && found !== 5) throw Error('Unknown library version')
  if (found < 4) installShuffle(db)
  db.exec(`
    CREATE TABLE IF NOT EXISTS copy (
      game_id INTEGER NOT NULL REFERENCES game(id) ON DELETE CASCADE, source TEXT NOT NULL, pgn TEXT NOT NULL,
      provider_id TEXT, started TEXT, round TEXT, time_control TEXT, speed_label TEXT,
      user_sides INTEGER NOT NULL CHECK (user_sides IN (1, 2, 3))
    ) STRICT;
    CREATE INDEX IF NOT EXISTS copy_game ON copy (game_id);
    PRAGMA user_version = ${schema};
  `)
  if (found === 5) return
  db.exec(`
    CREATE TABLE IF NOT EXISTS selection (id INTEGER PRIMARY KEY CHECK(id = 1), filter TEXT NOT NULL) STRICT;
    UPDATE game SET scanned = 0 WHERE id IN (SELECT game_id FROM practice WHERE outcome IN ('forced', 'decided'));
    DELETE FROM practice WHERE outcome IN ('forced', 'decided');
  `)
  const demote = db.prepare("UPDATE practice SET priority = -1 WHERE game_id = ? AND ply = ? AND outcome = 'good'")
  const forget = db.prepare('DELETE FROM practice WHERE game_id = ? AND ply = ?')
  const reopen = db.prepare('UPDATE game SET scanned = 0 WHERE id = ?')
  for (const { id, moves } of db.prepare('SELECT id, moves FROM game NOT INDEXED').iterate()) {
    let quiet = 0
    const line = String(moves).split(' ')
    for (const [index, san] of line.entries()) {
      if (recaptures(san, line[index - 1])) demote.run(Number(id), index + 1)
      if (quiet >= 6 && forget.run(Number(id), index + 1).changes) reopen.run(Number(id))
      quiet = /^[KQRBN]/.test(san) && !san.includes('x') ? quiet + 1 : 0
    }
  }
}

const conflicts = (saved: unknown, name: string) =>
  saved !== '?' && name !== '?' && normalName(String(saved)) !== normalName(name)

const differs = (saved: unknown, value: string | null) => saved !== null && value !== null && saved !== value

type Copy = Pick<Game, 'providerId' | 'started' | 'round' | 'timeControl' | 'speedLabel' | 'pgn'> & {
  gameId: number | null
  source: string
  sides: number
}
type Merged = Copy & { copies: Copy[] }
const details = ['providerId', 'started', 'round', 'timeControl'] as const
const contradicts = (a: Copy, b: Copy) => details.some(key => differs(a[key], b[key]))
const covers = (a: Copy, b: Copy) => (a.sides & b.sides) === b.sides && details.every(key => b[key] === null || a[key] === b[key])
const combine = (a: Copy, b: Copy): Copy => ({
  ...a, providerId: a.providerId ?? b.providerId, started: a.started ?? b.started, round: a.round ?? b.round,
  timeControl: a.timeControl ?? b.timeControl, speedLabel: a.speedLabel ?? b.speedLabel, sides: a.sides | b.sides
})

// Turn every known copy of one set of players, date, result and moves into games.
// The answer depends only on the set of copies, never on the order they arrived.
function separate(copies: Copy[]): Merged[] {
  const useful = copies.filter((copy, i) => !copies.some((other, j) => i !== j && covers(other, copy) && (j < i || !covers(copy, other))))
  // Copies describe one game only if they fit exactly the same copies.
  const groups = new Map<string, Copy[]>()
  for (const copy of useful) {
    const fits = useful.map(other => Number(contradicts(copy, other))).join('')
    groups.set(fits, [...groups.get(fits) ?? [], copy])
  }
  const merged = [...groups.values()].map((copies): Merged => ({ ...copies.reduce(combine), copies }))
  const games = merged.filter(game => !merged.some(other => other !== game && covers(other, game)))
  for (const game of merged) if (!games.includes(game)) games.find(other => covers(other, game))!.copies.push(...game.copies)
  return games
}

export function openLibrary(file: string, { timeout = 2000 } = {}) {
  const db = new DatabaseSync(file, { timeout })
  function transaction<T>(write: () => T): T {
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = write()
      db.exec('COMMIT')
      return result
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK')
      throw error
    }
  }
  db.function('random_unit', () => Math.random())
  const refreshSpeeds = prepareSpeeds(db)
  try {
    const empty = db.prepare('PRAGMA page_count').get()?.page_count === 0
    transaction(() => {
      upgrade(db, empty)
      // SQLite opens a read-only file without an error and stays read-only.
      db.exec('DELETE FROM latest_run WHERE 0')
    })
  } catch (error) {
    db.close()
    throw error
  }

  const practice = practiceStore(db, transaction)
  const refreshSpeed = db.prepare(refreshSpeeds + ' WHERE id = ?')
  const byProvider = db.prepare('SELECT id, white, black, date, moves, result, fingerprint FROM game WHERE provider_id = ?')
  const columns = 'source, pgn, provider_id AS providerId, started, round, time_control AS timeControl, speed_label AS speedLabel, user_sides AS sides'
  const ownCopies = db.prepare(`SELECT game_id AS gameId, ${columns} FROM copy WHERE game_id = ? ORDER BY rowid`)
  const byContent = db.prepare(`SELECT id AS gameId, ${columns} FROM game WHERE fingerprint = ? ORDER BY id`)
  const identify = db.prepare('UPDATE game SET white = ?, black = ?, date = ?, fingerprint = ? WHERE id = ?')
  const rename = db.prepare('UPDATE game SET speed_label = ? WHERE id = ?')
  const keepPgn = db.prepare('INSERT INTO merged_pgn SELECT ?, source, pgn FROM game WHERE id = ?')
  const movePgn = db.prepare('UPDATE merged_pgn SET game_id = ? WHERE game_id = ?')
  const remove = db.prepare('DELETE FROM game WHERE id = ?')
  const unlink = db.prepare('UPDATE game SET provider_id = NULL WHERE id = ?')
  const fill = db.prepare(`
    UPDATE game SET source = :source, pgn = :pgn, provider_id = :providerId, started = :started, round = :round,
      time_control = :timeControl, speed_label = :speedLabel, user_sides = :sides WHERE id = :id
  `)
  const insert = db.prepare(`
    INSERT INTO game (source, provider_id, fingerprint, started, round, white, black, date, result, time_control, moves, pgn, user_sides, speed_label)
    VALUES (:source, :providerId, :fingerprint, :started, :round, :white, :black, :date, :result, :timeControl, :moves, :pgn, :sides, :speedLabel)
  `)
  const forgetCopies = db.prepare('DELETE FROM copy WHERE game_id = ?')
  const keepCopy = db.prepare(`
    INSERT INTO copy (game_id, source, pgn, provider_id, started, round, time_control, speed_label, user_sides)
    VALUES (:id, :source, :pgn, :providerId, :started, :round, :timeControl, :speedLabel, :sides)
  `)
  const shuffle = db.prepare(`
    INSERT INTO shuffle VALUES (CASE WHEN EXISTS (SELECT 1 FROM practice) THEN -1 ELSE random_unit() END, ?)
  `)

  const fields = ({ source, pgn, providerId, started, round, timeControl, speedLabel, sides }: Copy) =>
    ({ source, pgn, providerId, started, round, timeControl, speedLabel, sides })
  type Content = Pick<Game, 'fingerprint' | 'white' | 'black' | 'date' | 'result' | 'moves'>

  function insertGame(copy: Copy, { fingerprint, white, black, date, result, moves }: Content) {
    const id = Number(insert.run({ ...fields(copy), fingerprint, white, black, date, result, moves }).lastInsertRowid)
    refreshSpeed.run(id)
    shuffle.run(id)
    return id
  }

  // A game with a single copy is its own copy. The copy table holds only the others.
  function knownCopies(fingerprint: string) {
    return (byContent.all(fingerprint) as unknown as Copy[]).flatMap(game => {
      const own = ownCopies.all(game.gameId) as unknown as Copy[]
      return own.length ? own : [game]
    })
  }

  function settle(copies: Copy[], content: Content) {
    const rows = new Map((byContent.all(content.fingerprint) as unknown as Copy[]).map(row => [row.gameId!, row]))
    const games = separate(copies)
    const free = new Set(rows.keys())
    const placed = new Map<Merged, number>()
    function place(game: Merged, id: number | null | undefined) {
      if (placed.has(game) || !id || !free.delete(id)) return
      placed.set(game, id)
    }
    for (const copy of copies) {
      const game = games.find(({ copies }) => copies.includes(copy))
      if (game) place(game, copy.gameId)
    }
    for (const game of games) place(game, free.values().next().value)
    for (const id of rows.keys()) {
      unlink.run(id)
      forgetCopies.run(id)
    }
    let added = 0
    for (const game of games) {
      const id = placed.get(game)
      if (id) {
        const row = rows.get(id)!
        const text = copies.find(copy => copy.gameId === id && copy.pgn === row.pgn)
        const { source, pgn } = !text || covers(game, text) ? row : game
        fill.run({ ...fields(game), source, pgn, id })
        refreshSpeed.run(id)
      } else {
        placed.set(game, insertGame(game, content))
        added++
      }
      if (game.copies.length > 1) for (const copy of game.copies) keepCopy.run({ ...fields(copy), id: placed.get(game)! })
    }
    // Practice belongs to a side. When copies separate, it follows the game that has the side.
    for (const [id, row] of rows) {
      const kept = games.find(game => placed.get(game) === id)
      for (const side of [1, 2]) {
        if (!(row.sides & side) || (kept && kept.sides & side)) continue
        const heir = games.find(game => game.sides & side && game.copies.some(copy => copy.gameId === id)) ?? games.find(game => game.sides & side)
        practice.moveSide(id, heir ? placed.get(heir)! : id, side)
      }
      if (kept) continue
      const heir = placed.get(games.find(game => covers(game, row)) ?? games[0]!)!
      keepPgn.run(heir, id)
      movePgn.run(heir, id)
      practice.merge(heir, id)
      remove.run(id)
    }
    return added
  }

  function add(source: string, game: Game): 'imported' | Skip {
    const copy: Copy = { ...game, source, gameId: null }
    const saved = game.providerId ? byProvider.get(game.providerId) : undefined
    if (!saved) {
      const copies = knownCopies(game.fingerprint)
      if (!copies.length) insertGame(copy, game)
      else if (copies.some(other => covers(other, copy)) || !settle([...copies, copy], game)) return 'duplicate'
      return 'imported'
    }
    if (saved.moves !== game.moves || saved.result !== game.result
      || conflicts(saved.white, game.white) || conflicts(saved.black, game.black)) return 'idConflict'
    const id = Number(saved.id)
    const white = saved.white === '?' ? game.white : String(saved.white)
    const black = saved.black === '?' ? game.black : String(saved.black)
    const incomplete = saved.white === '?' || saved.black === '?'
    if (incomplete && game.sides !== userSides.both && normalName(white) === normalName(black)) return 'idConflict'
    const old: Content = { ...game, white: String(saved.white), black: String(saved.black),
      date: saved.date === null ? null : String(saved.date), fingerprint: String(saved.fingerprint) }
    const next: Content = { ...game, white, black, date: old.date ?? game.date }
    next.fingerprint = next.white === old.white && next.black === old.black && next.date === old.date
      ? old.fingerprint : fingerprint(next)
    const moved = next.fingerprint !== old.fingerprint
    const copies = knownCopies(old.fingerprint)
    const linked = copies.find(other => other.providerId === game.providerId)!
    if (moved && (contradicts(linked, copy) || differs(old.date, game.date))) return 'duplicate'
    const others = copies.filter(other => other !== linked)
    const full = { ...combine(linked, copy), gameId: id, speedLabel: game.speedLabel ?? linked.speedLabel }
    if (moved) {
      const left = others.filter(other => other.gameId === id)
      identify.run(white, black, next.date, next.fingerprint, id)
      forgetCopies.run(id)
      if (left.length) settle(others.map(other => other.gameId === id ? { ...other, gameId: null } : other), old)
      const row = knownCopies(next.fingerprint).filter(other => other.gameId !== id)
      settle([full, ...row], next)
    } else if (!covers(linked, copy)) settle([full, ...others], next)
    else if (full.speedLabel !== linked.speedLabel) {
      rename.run(full.speedLabel, id)
      refreshSpeed.run(id)
    }
    return 'duplicate'
  }

  return {
    add, transaction, practice,
    count: () => Number(db.prepare('SELECT count(*) AS games FROM game').get()?.games),
    loadRun(): Run | null {
      const row = db.prepare('SELECT run FROM latest_run').get()
      return row ? JSON.parse(String(row.run)) as Run : null
    },
    saveRun(run: Run) {
      db.prepare('INSERT OR REPLACE INTO latest_run VALUES (1, ?)').run(JSON.stringify(run))
    },
    cooldown: (provider: Provider) =>
      Number(db.prepare('SELECT until FROM cooldown WHERE provider = ?').get(provider)?.until ?? 0),
    cool(provider: Provider, until: number) {
      db.prepare('INSERT OR REPLACE INTO cooldown VALUES (?, ?)').run(provider, until)
    },
    close() { db.close() }
  }
}
export type Library = ReturnType<typeof openLibrary>
