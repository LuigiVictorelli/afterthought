export type Provider = 'chesscom' | 'lichess'
type Account = { kind: Provider; username: string }
type Player = { kind: 'pgn'; player: string }
export type Source = Account | Player & { files: string[] }

export const skips = [
  'duplicate', 'idConflict', 'noPlayer', 'playerConflict', 'resultConflict', 'variant', 'customStart', 'unfinished',
  'noMoves', 'cutOff', 'illegal', 'oversized', 'unreadable'
] as const
export type Skip = typeof skips[number]

export type Failure = 'notFound' | 'rateLimited' | 'network' | 'badResponse' | 'truncated' | 'file' | 'share' | 'storage'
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
  | { kind: 'start'; source: Account | Player }
export type Command = Exclude<Request, { kind: 'start' }> | { kind: 'start'; source: Source }

export type Status = {
  kind: 'library'
  games: number
  run: Omit<Run, 'source'> & { source: Account | Player } | null
}

export const normalName = (name: string) => name.normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase()

export function isPlaceholder(name: string) {
  const bare = normalName(name).replace(/[^\p{L}\p{N}]/gu, '')
  return ['', 'nn', 'unknown', 'anonymous'].includes(bare)
}

export function parsePlayer(value: unknown) {
  const player = typeof value === 'string' ? value.trim() : ''
  return player.length > 200 || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(player) || isPlaceholder(player) ? null : player
}

export const accountPattern = /^[A-Za-z0-9_-]{2,30}$/

export function parseRequest(value: unknown): Request {
  if (value && typeof value === 'object' && 'kind' in value) {
    const { kind } = value
    if (kind === 'status' || kind === 'stop' || kind === 'retry') return { kind }
    if (kind === 'start' && 'source' in value && value.source && typeof value.source === 'object') {
      const source = value.source as { kind?: unknown; username?: unknown; player?: unknown }
      const player = parsePlayer(source.player)
      if (source.kind === 'pgn' && player) return { kind, source: { kind: 'pgn', player } }
      if ((source.kind === 'chesscom' || source.kind === 'lichess')
        && typeof source.username === 'string' && accountPattern.test(source.username)) {
        return { kind, source: { kind: source.kind, username: source.username } }
      }
    }
  }
  throw Error('Invalid request')
}
