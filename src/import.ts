export type Provider = 'chesscom' | 'lichess'
export type Source = { kind: Provider; username: string } | { kind: 'pgn'; files: string[] }

export const skips = [
  'duplicate', 'idConflict', 'resultConflict', 'variant', 'customStart', 'unfinished',
  'noMoves', 'cutOff', 'illegal', 'oversized', 'unreadable'
] as const
export type Skip = typeof skips[number]

export type Failure = 'notFound' | 'rateLimited' | 'network' | 'badResponse' | 'truncated' | 'file' | 'storage'
export type Unit = { label: string; state: 'pending' | 'done' | Failure }
export type Tally = { imported: number; skipped: Record<Skip, number> }
export type Run = Tally & {
  source: Source
  state: 'running' | 'interrupted' | 'partial' | 'done'
  units: Unit[]
  progress: { done: number; total: number } | null
  waitUntil: number | null
}

export type Request =
  | { kind: 'status' | 'stop' | 'retry' }
  | { kind: 'start'; source: { kind: Provider; username: string } | { kind: 'pgn' } }
export type Command = Exclude<Request, { kind: 'start' }> | { kind: 'start'; source: Source }

export type Status = {
  kind: 'library'
  games: number
  run: Omit<Run, 'source'> & { source: { kind: Provider; username: string } | { kind: 'pgn' } } | null
}

export function parseRequest(value: unknown): Request {
  if (value && typeof value === 'object' && 'kind' in value) {
    const { kind } = value
    if (kind === 'status' || kind === 'stop' || kind === 'retry') return { kind }
    if (kind === 'start' && 'source' in value && value.source && typeof value.source === 'object') {
      const source = value.source as { kind?: unknown; username?: unknown }
      if (source.kind === 'pgn') return { kind, source: { kind: 'pgn' } }
      if ((source.kind === 'chesscom' || source.kind === 'lichess')
        && typeof source.username === 'string' && /^[A-Za-z0-9_-]{2,30}$/.test(source.username)) {
        return { kind, source: { kind: source.kind, username: source.username } }
      }
    }
  }
  throw Error('Invalid request')
}
