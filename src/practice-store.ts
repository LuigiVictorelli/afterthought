import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { Chess, DEFAULT_POSITION } from 'chess.js'
import { gameSpeed, readClocks } from './pgn'
import { replay as replayMoves } from './position'
import { drawGood } from './practice'
import type { Decision, Evaluation, Facets, Filter, PickPosition, Played, SavedAttempt } from './practice'

export function installPractice(db: DatabaseSync) {
  db.exec(`
    ALTER TABLE game ADD COLUMN speed_label TEXT;
    ALTER TABLE game ADD COLUMN speed TEXT;
    ALTER TABLE game ADD COLUMN scanned INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE game ADD COLUMN played_on TEXT GENERATED ALWAYS AS (
      CASE WHEN date GLOB '????.??.??' AND date(replace(date, '.', '-')) = replace(date, '.', '-')
        THEN replace(date, '.', '-') END
    );
    CREATE TABLE practice (
      game_id INTEGER REFERENCES game(id) ON DELETE CASCADE, ply INTEGER,
      position TEXT NOT NULL, outcome TEXT NOT NULL, priority REAL NOT NULL, detail TEXT, PRIMARY KEY(game_id, ply)
    ) STRICT;
    CREATE INDEX practice_outcome ON practice(outcome, game_id DESC, priority DESC, ply);
    CREATE TABLE claimed (
      position TEXT PRIMARY KEY, game_id INTEGER REFERENCES game(id), ply INTEGER NOT NULL, outcome TEXT NOT NULL
    ) STRICT;
    CREATE INDEX claimed_game ON claimed(game_id, ply);
  `)
}

export function installAttempts(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE attempt (
      position TEXT PRIMARY KEY REFERENCES claimed(position), changed INTEGER NOT NULL,
      stage TEXT NOT NULL DEFAULT 'ready' CHECK(stage IN ('ready', 'timed', 'locked')),
      first TEXT, second TEXT, confidence INTEGER, note TEXT NOT NULL DEFAULT '',
      finished TEXT, analysis TEXT
    ) STRICT;
    CREATE INDEX attempt_changed ON attempt(changed);
    CREATE UNIQUE INDEX attempt_clock ON attempt(stage) WHERE stage = 'timed';
    CREATE INDEX attempt_finished ON attempt(finished);
    CREATE INDEX attempt_unanalyzed ON attempt(changed) WHERE finished IS NOT NULL AND analysis IS NULL;
  `)
}

export function installShuffle(db: DatabaseSync) {
  db.exec(`
    DROP INDEX IF EXISTS game_pending;
    DROP INDEX IF EXISTS game_progress;
    CREATE INDEX game_progress ON game(id, played_on, speed, scanned, user_sides);
    CREATE TABLE shuffle (
      rank REAL, game_id INTEGER UNIQUE REFERENCES game(id) ON DELETE CASCADE, PRIMARY KEY(rank, game_id)
    ) STRICT, WITHOUT ROWID;
    INSERT INTO shuffle SELECT random_unit(), id FROM game;
  `)
}

const positionKey = (fen: string) => fen.split(' ', 4).join(' ')

export type AttemptCommand =
  | { action: 'latest' }
  | { action: 'start'; fen: string }
  | { action: 'find'; fen: string }
  | { action: 'save' | 'compare'; fen: string; first: string | null; second: string | null; confidence: number | null; note: string }
  | { action: 'complete'; fen: string; analysis: Evaluation[] }

export type AttemptReply = 'saved' | SavedAttempt | null

export type ScanGame = { id: number; moves: string; sides: number }

const matches = `
  (:from IS NULL OR g.played_on >= :from) AND (:to IS NULL OR g.played_on <= :to)
  AND (:speeds IS NULL OR coalesce(g.speed, 'other') IN (SELECT value FROM json_each(:speeds)))
`
const params = ({ from, to, speeds }: Filter) => ({
  from: from ?? null, to: to ?? null, speeds: speeds ? JSON.stringify(speeds) : null
})

const shuffled = 'shuffle s CROSS JOIN game g INDEXED BY game_progress ON g.id = s.game_id'

export function prepareSpeeds(db: DatabaseSync) {
  db.function('game_speed', (source, id, pgn, clock, label) =>
    gameSpeed(String(source), String(id ?? ''), String(pgn), clock === null ? null : String(clock), label === null ? null : String(label)))
  return 'UPDATE game SET speed = game_speed(source, provider_id, pgn, time_control, speed_label)'
}

export function practiceStore(db: DatabaseSync, transaction: <T>(write: () => T) => T) {
  const progress = db.prepare(`
    SELECT count(*) games, count(*) FILTER (WHERE scanned = user_sides) completed
    FROM game g INDEXED BY game_progress WHERE ${matches}
  `)
  // A short rank prefix keeps early hits cheap even for games late in the
  // progress index. After a miss, use that index to collect a small tail.
  // If the limit is reached, an unseen game could still rank first.
  const unchecked = `WHERE s.rank >= 0 AND g.scanned != g.user_sides AND ${matches}`
  const findPending = (source: string) => db.prepare(`
    SELECT g.id, g.moves, g.user_sides AS sides, s.rank FROM ${source}
    ${unchecked} ORDER BY s.rank, s.game_id LIMIT 1
  `)
  const pendingFront = findPending(`
    (SELECT rank, game_id FROM shuffle WHERE rank >= 0 ORDER BY rank, game_id LIMIT 512) s
    CROSS JOIN game g INDEXED BY game_progress ON g.id = s.game_id
  `)
  const pendingLimit = 512
  const tail = db.prepare(`
    WITH candidates AS (
      SELECT g.id, s.rank FROM game g INDEXED BY game_progress CROSS JOIN shuffle s ON s.game_id = g.id
      ${unchecked} ORDER BY g.id LIMIT ${pendingLimit}
    ), best AS (
      SELECT id, rank, count(*) OVER () AS total FROM candidates ORDER BY rank, id LIMIT 1
    )
    SELECT id, moves, user_sides AS sides, rank, total FROM best JOIN game USING(id)
  `)
  const pendingByRank = findPending(shuffled)
  function pending(selection: ReturnType<typeof params>) {
    return pendingFront.get(selection) ?? pendingTail(selection)
  }
  function pendingTail(selection: ReturnType<typeof params>) {
    const best = tail.get(selection)
    return best?.total === pendingLimit ? pendingByRank.get(selection) : best
  }
  const seen = db.prepare('SELECT ply FROM practice WHERE game_id = ?')
  const save = db.prepare(`
    INSERT INTO practice SELECT id, ?, ?, ?, ?, ? FROM game
    WHERE id = ? AND moves = ? AND user_sides & ? = ? ON CONFLICT DO NOTHING
  `)
  const done = db.prepare('UPDATE game SET scanned = scanned | ? WHERE id = ? AND moves = ? AND user_sides & ? = ?')
  const latest = db.prepare(`
    SELECT outcome FROM claimed c LEFT JOIN attempt a USING(position)
    WHERE a.stage IS NOT 'timed' ORDER BY c.rowid DESC LIMIT 12
  `)
  const ranked = `${shuffled} CROSS JOIN practice p INDEXED BY practice_outcome ON p.game_id = g.id`
  const sparse = `practice p INDEXED BY practice_outcome CROSS JOIN shuffle s ON s.game_id = p.game_id
    CROSS JOIN game g INDEXED BY game_progress ON g.id = p.game_id`
  const eligible = `
    WHERE p.outcome = :outcome AND s.rank BETWEEN 0 AND :through AND ${matches}
      AND (g.scanned = g.user_sides OR EXISTS (
        SELECT 1 FROM practice later WHERE later.game_id = p.game_id AND later.ply = p.ply + 2
      ))
      AND NOT EXISTS (SELECT 1 FROM claimed WHERE game_id = p.game_id AND ply BETWEEN p.ply - 2 AND p.ply + 2)
      AND NOT EXISTS (
        SELECT 1 FROM practice neighbor WHERE neighbor.game_id = p.game_id AND neighbor.outcome = 'mistake'
          AND neighbor.ply BETWEEN p.ply - 2 AND p.ply + 2
          AND (p.outcome = 'good' OR (
            neighbor.priority > p.priority
            AND NOT EXISTS (SELECT 1 FROM claimed WHERE position = neighbor.position)
            AND NOT EXISTS (SELECT 1 FROM claimed WHERE game_id = p.game_id AND ply BETWEEN neighbor.ply - 2 AND neighbor.ply + 2)
          ))
      )
      AND NOT EXISTS (SELECT 1 FROM claimed WHERE position = p.position)
  `
  // Try the first 16 games before sorting up to 1024 candidates for an unbounded search.
  const prefix = db.prepare('SELECT rank FROM shuffle WHERE rank >= 0 ORDER BY rank LIMIT 1 OFFSET 15')
  const useShuffle = db.prepare('SELECT 1 FROM practice WHERE outcome = ? LIMIT 1 OFFSET 1024')
  const first = (source: string) => db.prepare(`
    SELECT p.* FROM ${source} ${eligible} AND p.priority >= :minimum
    ORDER BY s.rank, p.priority DESC, p.ply, s.game_id LIMIT 1
  `)
  const byRank = first(ranked)
  const byOutcome = first(sparse)
  const narrow = `json_each(:ids) j CROSS JOIN shuffle s ON s.game_id = j.value
    CROSS JOIN game g INDEXED BY game_progress ON g.id = s.game_id
    CROSS JOIN practice p INDEXED BY practice_outcome ON p.game_id = g.id`
  const byId = first(narrow)
  const reserve = (source: string) => db.prepare(`SELECT p.position, s.rank, g.id FROM ${source} ${eligible} AND p.priority >= 0 ORDER BY s.rank`)
  const rankedReserve = reserve(ranked)
  const narrowReserve = reserve(narrow)
  const arrivals = `SELECT g.id FROM ${shuffled} WHERE s.rank = -1 AND ${matches}`
  const unranked = db.prepare(arrivals + ' LIMIT 1')
  const deal = db.prepare(`
    UPDATE shuffle SET rank = :floor + random_unit() * (:ceiling - :floor)
    WHERE game_id IN (${arrivals})
  `)
  const select = db.prepare(`
    INSERT INTO selection VALUES (1, ?) ON CONFLICT DO UPDATE SET filter = excluded.filter WHERE filter != excluded.filter
  `)
  const hasClaim = db.prepare('SELECT 1 FROM claimed LIMIT 1')
  const remix = db.prepare(`
    UPDATE shuffle SET rank = CAST(rank AS INTEGER) + random_unit()
    WHERE rank >= 0
      AND game_id IN (SELECT g.id FROM game g INDEXED BY game_progress WHERE ${matches})
  `)
  const requeue = db.prepare('UPDATE shuffle SET rank = rank + 1 WHERE game_id = (SELECT game_id FROM claimed WHERE position = ?)')
  const take = db.prepare('INSERT INTO claimed VALUES (?, ?, ?, ?)')
  const nextChange = '(SELECT coalesce(max(changed), 0) + 1 FROM attempt)'
  const begin = db.prepare(`INSERT INTO attempt(position, changed) VALUES (?, ${nextChange})`)
  const saved = `
    SELECT a.*, c.ply, g.moves, g.source, g.provider_id, g.time_control, g.played_on, g.speed,
      (SELECT json_group_array(pgn) FROM (
        SELECT g.pgn UNION ALL SELECT pgn FROM merged_pgn WHERE game_id = g.id
      )) AS pgns
    FROM attempt a JOIN claimed c USING(position) JOIN game g ON g.id = c.game_id
  `
  const latestAttempt = db.prepare(saved + "WHERE a.stage != 'timed' ORDER BY a.changed DESC LIMIT 1")
  const oldestUnanalyzed = db.prepare(saved + 'WHERE a.finished IS NOT NULL AND a.analysis IS NULL ORDER BY a.changed LIMIT 1')
  const unfinished = db.prepare(saved + `WHERE a.finished IS NULL AND a.stage != 'timed' AND ${matches} ORDER BY a.stage = 'locked' DESC, a.changed DESC LIMIT 1`)
  const byPosition = db.prepare(saved + 'WHERE a.position = ?')
  const interrupted = db.prepare("SELECT position FROM attempt WHERE stage = 'timed'")
  const release = db.prepare("DELETE FROM attempt WHERE stage = 'timed' RETURNING position")
  const unclaim = db.prepare('DELETE FROM claimed WHERE position = ?')
  const deferred = db.prepare(saved + `WHERE a.stage = 'timed' AND ${matches}`)
  const replay = db.prepare("UPDATE attempt SET stage = 'ready' WHERE position = ? AND stage = 'timed'")
  const startAttempt = db.prepare(`UPDATE attempt SET stage = 'timed', changed = ${nextChange} WHERE position = ? AND stage = 'ready'`)
  const saveChoices = db.prepare(`
    UPDATE attempt SET stage = 'locked', first = :first, second = :second, confidence = :confidence, note = :note,
      finished = :finished, changed = ${nextChange}
    WHERE position = :position AND stage IN ('timed', 'locked') AND finished IS NULL
  `)
  const completeAttempt = db.prepare('UPDATE attempt SET analysis = ? WHERE position = ? AND finished IS NOT NULL')
  const buckets = db.prepare('SELECT substr(played_on, 1, 7) month, speed, count(*) games FROM game INDEXED BY game_progress GROUP BY 1, 2')
  const drafts = db.prepare(`
    SELECT substr(g.played_on, 1, 7) month, g.speed
    FROM attempt a JOIN claimed c USING(position) JOIN game g ON g.id = c.game_id WHERE a.finished IS NULL AND a.stage = 'locked'
  `)
  const totals = db.prepare(`SELECT
    (SELECT count(*) FROM game) games,
    (SELECT count(*) FROM attempt WHERE finished = ?) done,
    (SELECT count(*) FROM attempt WHERE finished IS NOT NULL AND analysis IS NULL) unanalyzed
  `)
  function reserveRank(filter: Filter, outcome: 'good' | 'mistake', limit: number, range: { through: number; ids?: string }, distinctGames = true) {
    const positions = new Set<string>()
    const games = new Set<number>()
    for (const row of (range.ids ? narrowReserve : rankedReserve).iterate({ ...params(filter), outcome, ...range })) {
      positions.add(String(row.position))
      games.add(Number(row.id))
      if (positions.size >= limit && (!distinctGames || games.size >= limit)) return Number(row.rank)
    }
    return null
  }

  function order(filter: Filter) {
    const selection = params(filter)
    if (!unranked.get(selection)) return
    const next = pending(selection)
    const floor = next ? Number(next.rank) : Math.max(
      reserveRank(filter, 'mistake', 4, { through: Infinity }) ?? 0, reserveRank(filter, 'good', 2, { through: Infinity }) ?? 0)
    deal.run({ ...selection, floor, ceiling: Math.floor(floor) + 1 })
  }
  // After a rank prefix miss, a small filter can share its entire set of games
  // across both outcomes. Never restrict the search to a partial set.
  const smallFilterLimit = 50
  const small = db.prepare(`
    SELECT json_group_array(id) ids, min(rank) FILTER (WHERE unchecked) AS through FROM (
      SELECT g.id, s.rank, g.scanned != g.user_sides AS unchecked
      FROM game g INDEXED BY game_progress CROSS JOIN shuffle s ON s.game_id = g.id
      WHERE s.rank >= 0 AND ${matches} LIMIT ${smallFilterLimit + 1}
    ) HAVING count(*) <= ${smallFilterLimit}
  `)
  function explored(filter: Filter) {
    const selection = params(filter)
    const front = pendingFront.get(selection)
    if (front) return { through: Number(front.rank) }
    if (filter.from || filter.to || filter.speeds) {
      const row = small.get(selection)
      if (row) return { through: Number(row.through ?? Infinity), ids: String(row.ids) }
    }
    return { through: Number(pendingTail(selection)?.rank ?? Infinity) }
  }

  // A copy merged into this game may be the only one with clocks.
  function savedClocks(row: Record<string, SQLOutputValue>) {
    const timeControl = typeof row.time_control === 'string' ? row.time_control : null
    for (const pgn of JSON.parse(String(row.pgns)) as string[]) {
      const clocks = readClocks(String(row.source), String(row.provider_id ?? ''), pgn, timeControl)
      if (clocks.length) return clocks
    }
    return []
  }
  function restore(row: Record<string, SQLOutputValue> | undefined): SavedAttempt | null {
    if (!row) return null
    const text = (value: SQLOutputValue | undefined) => typeof value === 'string' ? value : null
    const board = new Chess()
    const moves = String(row.moves).split(' ')
    const ply = Number(row.ply)
    const history = moves.slice(0, ply - 1).map(san => board.move(san).lan)
    return {
      fen: board.fen(), last: history.at(-1) ?? null, started: row.stage === 'locked', first: text(row.first), second: text(row.second),
      confidence: row.confidence === null ? null : Number(row.confidence), note: String(row.note),
      finished: row.finished === null ? null : {
        played: { uci: board.move(moves[ply - 1]!).lan, history: history.join(' '),
          date: text(row.played_on), speed: text(row.speed) as Played['speed'],
          record: {
            ply: ply - 1, steps: replayMoves(DEFAULT_POSITION, moves),
            clocks: savedClocks(row)
          } },
        analysis: typeof row.analysis === 'string' ? JSON.parse(row.analysis) as Evaluation[] : null
      }
    }
  }
  function releaseInterrupted() {
    const row = release.get()
    if (row) unclaim.run(String(row.position))
  }
  function changeOne({ changes }: { changes: number | bigint }) {
    if (changes !== 1) throw Error('No such attempt')
  }

  return {
    select(filter: Filter) {
      transaction(() => {
        const selection = params(filter)
        if (select.run(JSON.stringify(selection)).changes && hasClaim.get()) remix.run(selection)
      })
    },
    stocked(filter: Filter) {
      order(filter)
      const range = explored(filter)
      return reserveRank(filter, 'mistake', 4, range) !== null && reserveRank(filter, 'good', 2, range) !== null
    },
    progress(filter: Filter) {
      const row = progress.get(params(filter))
      return { games: Number(row?.games), completed: Number(row?.completed) }
    },
    pending(filter: Filter): ScanGame | null {
      order(filter)
      const row = pending(params(filter))
      return row ? { id: Number(row.id), moves: String(row.moves), sides: Number(row.sides) } : null
    },
    seen: (game: ScanGame) => new Set(seen.all(game.id).map(row => Number(row.ply))),
    checkpoint(game: ScanGame, ply: number, fen: string, decision: Decision, recapture = false): 'saved' | 'stale' {
      const outcome = typeof decision === 'string' ? decision : decision.verdict
      const detail = typeof decision === 'string' ? null : JSON.stringify(decision)
      const priority = typeof decision === 'string' ? 0
        : decision.verdict === 'mistake' ? decision.loss : recapture ? -1 : decision.best.chance - decision.second.chance
      const result = save.run(ply, positionKey(fen), outcome, priority, detail, game.id, game.moves, game.sides, game.sides)
      return result.changes ? 'saved' : 'stale'
    },
    finish: (game: ScanGame) => done.run(game.sides, game.id, game.moves, game.sides, game.sides),
    merge(id: number, copy: number) {
      db.prepare('UPDATE shuffle SET rank = max(rank, (SELECT rank FROM shuffle WHERE game_id = ?)) WHERE game_id = ?').run(copy, id)
      db.prepare('UPDATE OR IGNORE practice SET game_id = ? WHERE game_id = ?').run(id, copy)
      db.prepare('UPDATE claimed SET game_id = ? WHERE game_id = ?').run(id, copy)
      db.prepare('UPDATE game SET scanned = scanned | (SELECT scanned FROM game WHERE id = ?) WHERE id = ?').run(copy, id)
    },
    claim(filter: Filter, scanning = false): PickPosition | null {
      return transaction(() => {
        order(filter)
        const range = scanning ? explored(filter) : { through: Infinity }
        let ids: string | null | undefined
        const boundary = range.through === Infinity ? prefix.get()?.rank : undefined
        const find = (outcome: 'good' | 'mistake', minimum = 0) => {
          const args = { ...params(filter), outcome, ...range, minimum }
          if (range.ids) return byId.get(args)
          if (boundary === undefined) return byRank.get(args)
          const hit = byRank.get({ ...args, through: boundary })
          if (hit) return hit
          if (!useShuffle.get(outcome)) return byOutcome.get(args)
          if (!scanning && ids === undefined && (filter.from || filter.to || filter.speeds)) {
            const row = small.get(params(filter))
            ids = row ? String(row.ids) : null
          }
          return ids ? byId.get({ ...args, ids }) : byRank.get(args)
        }
        const good = find('good') ?? (scanning ? undefined : find('good', -1))
        const mistake = find('mistake')
        const recent = latest.all().map(row => row.outcome === 'good' ? 'good' : 'mistake')
        let row = mistake
        if (good && mistake) {
          if (drawGood(recent)) row = good
        } else if (interrupted.get()) {
          row = mistake ?? good
        } else if (scanning) {
          if (!mistake || reserveRank(filter, 'mistake', 4, range, false) === null) return null
        } else if (!mistake && recent[0] === 'mistake' && recent[1] === 'mistake') {
          row = good
        }
        if (!row) return null
        const pick: PickPosition = JSON.parse(String(row.detail))
        releaseInterrupted()
        take.run(String(row.position), Number(row.game_id), Number(row.ply), String(row.outcome))
        begin.run(String(row.position))
        return { ...pick, gameId: Number(row.game_id) }
      })
    },
    deferred: (filter: Filter) => deferred.get(params(filter))?.position as string | undefined,
    replay: (position: string) => changeOne(replay.run(position)),
    unfinished: (filter: Filter) => restore(unfinished.get(params(filter))),
    unanalyzed: () => restore(oldestUnanalyzed.get()),
    attempt(command: AttemptCommand, today: string): AttemptReply {
      if (command.action === 'latest') return restore(latestAttempt.get())
      const position = positionKey(command.fen)
      if (command.action === 'find') return restore(byPosition.get(position))
      if (command.action === 'start') transaction(() => {
        releaseInterrupted()
        changeOne(startAttempt.run(position))
      })
      else if (command.action === 'complete') changeOne(completeAttempt.run(JSON.stringify(command.analysis), position))
      else {
        const { action, first, second, confidence, note } = command
        return transaction(() => {
          changeOne(saveChoices.run({ position, first, second, confidence, note, finished: action === 'compare' ? today : null }))
          if (action === 'save') return 'saved'
          requeue.run(position)
          // Read before the commit. A lock taken after it must not look like a failed save.
          return restore(byPosition.get(position))
        })
      }
      return 'saved'
    },
    facets(today: string): Facets {
      const { games, done, unanalyzed } = totals.get(today) as { games: number; done: number; unanalyzed: number }
      return {
        kind: 'facets', games, unanalyzed, done: { date: today, count: done },
        buckets: buckets.all() as Facets['buckets'], drafts: drafts.all() as Facets['drafts']
      }
    },
    clear: () => transaction(() => {
      db.exec('DELETE FROM attempt')
      db.exec('DELETE FROM claimed')
      db.exec('UPDATE shuffle SET rank = random_unit()')
    })
  }
}
export type PracticeStore = ReturnType<typeof practiceStore>
