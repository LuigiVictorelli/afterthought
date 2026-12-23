import { DatabaseSync } from 'node:sqlite'
import type { Provider, Run, Skip } from './import'
import { fingerprint, type Game } from './pgn'

export function openLibrary(file: string) {
  const db = new DatabaseSync(file, { timeout: 2000 })
  db.exec(`
    CREATE TABLE IF NOT EXISTS game (
      id INTEGER PRIMARY KEY, source TEXT NOT NULL, provider_id TEXT UNIQUE,
      fingerprint TEXT NOT NULL, started TEXT, round TEXT,
      white TEXT NOT NULL, black TEXT NOT NULL, date TEXT, result TEXT NOT NULL,
      time_control TEXT, moves TEXT NOT NULL, pgn TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS game_fingerprint ON game (fingerprint);
    CREATE TABLE IF NOT EXISTS latest_run (id INTEGER PRIMARY KEY CHECK (id = 1), run TEXT NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS cooldown (provider TEXT PRIMARY KEY, until INTEGER NOT NULL) STRICT;
  `)

  const byProvider = db.prepare('SELECT id, white, black, date, moves, result FROM game WHERE provider_id = ?')
  const identify = db.prepare('UPDATE game SET white = ?, black = ?, date = ?, fingerprint = ? WHERE id = ?')
  const byContent = db.prepare(`
    SELECT id FROM game WHERE fingerprint = :fingerprint
      AND (provider_id IS NULL OR :providerId IS NULL)
      AND (started IS NULL OR :started IS NULL OR started = :started)
      AND (round IS NULL OR :round IS NULL OR round = :round)
      AND (time_control IS NULL OR :timeControl IS NULL OR time_control = :timeControl)
    LIMIT 1
  `)
  const fill = db.prepare(`
    UPDATE game SET provider_id = coalesce(provider_id, :providerId),
      started = coalesce(started, :started), round = coalesce(round, :round),
      time_control = coalesce(time_control, :timeControl) WHERE id = :id
  `)
  const insert = db.prepare(`
    INSERT INTO game (source, provider_id, fingerprint, started, round, white, black, date, result, time_control, moves, pgn)
    VALUES (:source, :providerId, :fingerprint, :started, :round, :white, :black, :date, :result, :timeControl, :moves, :pgn)
  `)

  function add(source: string, game: Game): 'imported' | Skip {
    const { providerId, started, round, timeControl } = game
    const saved = providerId ? byProvider.get(providerId) : undefined
    if (saved && (saved.moves !== game.moves || saved.result !== game.result)) return 'idConflict'
    if (saved && (saved.white === '?' || saved.black === '?' || !saved.date)) {
      const white = saved.white === '?' ? game.white : String(saved.white)
      const black = saved.black === '?' ? game.black : String(saved.black)
      const date = saved.date ? String(saved.date) : game.date
      identify.run(white, black, date, fingerprint({ ...game, white, black, date }), saved.id as number)
    }
    const match = saved ?? byContent.get({ fingerprint: game.fingerprint, providerId, started, round, timeControl })
    if (match) {
      fill.run({ id: match.id as number, providerId, started, round, timeControl })
      return 'duplicate'
    }
    insert.run({ source, ...game })
    return 'imported'
  }

  return {
    add,
    transaction(write: () => void) {
      db.exec('BEGIN IMMEDIATE')
      try {
        write()
        db.exec('COMMIT')
      } catch (error) {
        if (db.isTransaction) db.exec('ROLLBACK')
        throw error
      }
    },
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
