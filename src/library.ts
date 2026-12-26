import { DatabaseSync } from 'node:sqlite'
import { normalName, type Provider, type Run, type Skip } from './import'
import { recaptures } from './practice'
import { fingerprint, userSides, type Game } from './pgn'
import { installAttempts, installPractice, installShuffle, practiceStore, prepareSpeeds } from './practice-store'

const schema = 5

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
  } else if (found !== 3 && found !== 4) throw Error('Unknown library version')
  if (found < 4) installShuffle(db)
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
  db.exec(`PRAGMA user_version = ${schema}`)
}

const conflicts = (saved: unknown, name: string) =>
  saved !== '?' && name !== '?' && normalName(String(saved)) !== normalName(name)

const differs = (saved: unknown, value: string | null) => saved !== null && value !== null && saved !== value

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
  const byProvider = db.prepare(`
    SELECT id, white, black, date, moves, result, fingerprint, started, round, time_control
    FROM game WHERE provider_id = ?
  `)
  const identify = db.prepare('UPDATE game SET white = ?, black = ?, date = ?, fingerprint = ? WHERE id = ?')
  const byContent = db.prepare(`
    SELECT id, provider_id AS providerId, started, round, time_control AS timeControl, user_sides AS sides, speed_label AS speedLabel FROM game WHERE fingerprint = :fingerprint
      AND (provider_id IS NULL OR :providerId IS NULL)
      AND (started IS NULL OR :started IS NULL OR started = :started)
      AND (round IS NULL OR :round IS NULL OR round = :round)
      AND (time_control IS NULL OR :timeControl IS NULL OR time_control = :timeControl)
    ORDER BY (provider_id IS :providerId AND started IS :started AND round IS :round AND time_control IS :timeControl) DESC
    LIMIT 2
  `)
  const hasSides = db.prepare('SELECT 1 FROM game WHERE fingerprint = ? AND user_sides & ? = ? LIMIT 1')
  const keepPgn = db.prepare('INSERT INTO merged_pgn SELECT ?, source, pgn FROM game WHERE id = ?')
  const removeCopy = db.prepare('DELETE FROM game WHERE id = ? AND provider_id IS NULL')
  const fill = db.prepare(`
    UPDATE game SET provider_id = coalesce(provider_id, :providerId),
      started = coalesce(started, :started), round = coalesce(round, :round),
      time_control = coalesce(time_control, :timeControl),
      speed_label = coalesce(:speedLabel, speed_label),
      user_sides = user_sides | :sides WHERE id = :id
  `)
  const insert = db.prepare(`
    INSERT INTO game (source, provider_id, fingerprint, started, round, white, black, date, result, time_control, moves, pgn, user_sides, speed_label)
    VALUES (:source, :providerId, :fingerprint, :started, :round, :white, :black, :date, :result, :timeControl, :moves, :pgn, :sides, :speedLabel)
  `)
  const shuffle = db.prepare(`
    INSERT INTO shuffle VALUES (CASE WHEN EXISTS (SELECT 1 FROM practice) THEN -1 ELSE random_unit() END, ?)
  `)

  function mergeUnlinkedCopy(saved: NonNullable<ReturnType<typeof byProvider.get>>, game: Game, key: string) {
    if (differs(saved.date, game.date) || differs(saved.started, game.started)
      || differs(saved.round, game.round) || differs(saved.time_control, game.timeControl)) return
    const copies = byContent.all({
      fingerprint: key, providerId: game.providerId, started: saved.started ?? game.started,
      round: saved.round ?? game.round, timeControl: saved.time_control ?? game.timeControl
    })
    const [copy] = copies
    if (!copy || copies.length !== 1) return
    const id = saved.id as number
    fill.run({ ...copy, id, providerId: game.providerId })
    keepPgn.run(id, copy.id as number)
    practice.merge(id, Number(copy.id))
    removeCopy.run(copy.id as number)
  }

  function add(source: string, game: Game): 'imported' | Skip {
    const { providerId, started, round, timeControl, sides } = game
    const saved = providerId ? byProvider.get(providerId) : undefined
    if (saved && (saved.moves !== game.moves || saved.result !== game.result
      || conflicts(saved.white, game.white) || conflicts(saved.black, game.black))) return 'idConflict'
    if (saved && (saved.white === '?' || saved.black === '?' || !saved.date)) {
      const white = saved.white === '?' ? game.white : String(saved.white)
      const black = saved.black === '?' ? game.black : String(saved.black)
      const incomplete = saved.white === '?' || saved.black === '?'
      if (incomplete && sides !== userSides.both && normalName(white) === normalName(black)) return 'idConflict'
      const date = saved.date ? String(saved.date) : game.date
      const key = fingerprint({ ...game, white, black, date })
      if (key !== saved.fingerprint) {
        identify.run(white, black, date, key, saved.id as number)
        mergeUnlinkedCopy(saved, game, key)
      }
    }
    const [copy, other] = saved ? [] : byContent.all({ fingerprint: game.fingerprint, providerId, started, round, timeControl })
    const exact = copy && copy.providerId === providerId && copy.started === started && copy.round === round && copy.timeControl === timeControl
    const match = saved ?? (!other || exact ? copy : undefined)
    if (match) {
      fill.run({ id: match.id as number, providerId, started, round, timeControl, sides, speedLabel: game.speedLabel })
      refreshSpeed.run(Number(match.id))
      return 'duplicate'
    }
    // Without rematch details, every game with this fingerprint is a candidate.
    if (other && !providerId && !started && !round && !timeControl && hasSides.get(game.fingerprint, sides, sides)) return 'duplicate'
    const { lastInsertRowid } = insert.run({ source, ...game })
    refreshSpeed.run(lastInsertRowid)
    shuffle.run(lastInsertRowid)
    return 'imported'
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
