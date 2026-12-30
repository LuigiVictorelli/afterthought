import { DatabaseSync } from 'node:sqlite'
import type { Choices } from './drill'
import { replay, sample } from './position'
import type { Evaluation, SavedAttempt, Score } from './practice'

const unplayed: SavedAttempt = {
  fen: sample.fen, last: null, started: false, first: null, second: null, confidence: null, note: '', finished: null
}

function writeScore({ unit, value }: Score) {
  return unit === 'mate' ? '#' + value : (value > 0 ? '+' : '') + (value / 100).toFixed(2)
}
function readScore(text: string): Score {
  const [, mate, pawns] = /^(?:#(-?\d+)|([+-]?\d+\.\d\d))$/.exec(text) ?? []
  if (mate) return { unit: 'mate', value: Number(mate) }
  if (pawns) return { unit: 'cp', value: Math.round(Number(pawns) * 100) }
  throw Error('Invalid analysis')
}

function readAnalysis(text: string): Evaluation[] {
  const rows = JSON.parse(text) as { uci: string; score: string; line: string; depth?: number }[]
  if (!Array.isArray(rows) || !rows.length) throw Error('Missing analysis')
  return rows.map(({ uci, score, line, depth }) => ({
    uci, score: readScore(score), line: replay(sample.fen, line.split(' ')).map(move => move.uci), ...depth && { depth }
  }))
}

export function openStore(file: string) {
  const db = new DatabaseSync(file)
  db.exec(`
    CREATE TABLE IF NOT EXISTS attempt (
      root TEXT PRIMARY KEY, first TEXT, second TEXT NOT NULL,
      confidence INTEGER NOT NULL, note TEXT NOT NULL, analysis TEXT
    ) STRICT
  `)
  const text = (value: unknown) => typeof value === 'string' ? value : null

  return {
    load(): SavedAttempt {
      const row = db.prepare('SELECT * FROM attempt WHERE root = ?').get(sample.fen)
      return row ? {
        ...unplayed, started: true, first: text(row.first), second: text(row.second),
        confidence: Number(row.confidence), note: String(row.note),
        finished: { played: sample.played, analysis: typeof row.analysis === 'string' ? readAnalysis(row.analysis) : null }
      } : unplayed
    },
    save({ first, second, confidence, note }: Choices) {
      db.prepare('INSERT OR REPLACE INTO attempt VALUES (?, ?, ?, ?, ?, NULL)')
        .run(sample.fen, first?.uci ?? null, second.uci, confidence, note)
    },
    complete(analysis: Evaluation[]) {
      const rows = analysis.map(({ uci, score, line, depth }) => ({
        uci, score: writeScore(score), line: replay(sample.fen, line).map(move => move.san).join(' '), depth
      }))
      db.prepare('UPDATE attempt SET analysis = ? WHERE root = ?').run(JSON.stringify(rows), sample.fen)
    },
    reset() { db.prepare('DELETE FROM attempt WHERE root = ?').run(sample.fen) },
    close() { db.close() }
  }
}
