import { DatabaseSync } from 'node:sqlite'
import { choices, legal, type Attempt, type Choices, type Comparison, type Move, type Scored } from './drill'
import { game, moves, root } from './position'

export function openStore(file: string) {
  const db = new DatabaseSync(file)
  db.exec(`
    CREATE TABLE IF NOT EXISTS attempt (
      root TEXT PRIMARY KEY, first TEXT, second TEXT NOT NULL,
      confidence INTEGER NOT NULL, note TEXT NOT NULL, analysis TEXT
    ) STRICT
  `)

  function load(): Attempt {
    const row = db.prepare('SELECT * FROM attempt WHERE root = ?').get(root)
    if (!row) return { kind: 'ready' }
    const first = row.first === null ? null : legal(moves, row.first)
    const second = legal(moves, row.second)
    const saved = choices(first, second, row.confidence, row.note)
    if (typeof row.analysis !== 'string') return { kind: 'pending', choices: saved }
    const scores: unknown = JSON.parse(row.analysis)
    if (!Array.isArray(scores) || !scores.length) throw Error('Missing analysis')
    const restore = (move: Move): Scored => {
      const item: unknown = scores.find(candidate => candidate?.uci === move.uci)
      if (!item || typeof item !== 'object' || !('line' in item) || typeof item.line !== 'string'
        || !('score' in item) || typeof item.score !== 'string') throw Error('Invalid analysis')
      return { ...move, line: item.line, score: item.score }
    }
    const best = restore(legal(moves, scores[0]?.uci))
    return { kind: 'review', result: {
      ...saved, best, first: first && restore(first), second: restore(second), game: restore(game)
    } }
  }

  return {
    load,
    save({ first, second, confidence, note }: Choices) {
      db.prepare('INSERT OR REPLACE INTO attempt VALUES (?, ?, ?, ?, ?, NULL)')
        .run(root, first?.uci ?? null, second.uci, confidence, note)
    },
    complete(result: Comparison) {
      const scores = [result.best, result.game, result.second, result.first]
        .filter(move => move !== null).map(({ uci, score, line }) => ({ uci, score, line }))
      db.prepare('UPDATE attempt SET analysis = ? WHERE root = ?').run(JSON.stringify(scores), root)
    },
    reset() { db.prepare('DELETE FROM attempt WHERE root = ?').run(root) },
    close() { db.close() }
  }
}
