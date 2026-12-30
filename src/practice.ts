import type { Move } from './drill'

const speeds = ['bullet', 'blitz', 'rapid', 'classical'] as const
export type Speed = typeof speeds[number]
export type SpeedGroup = Speed | 'other'
export type Filter = { from?: string; to?: string; speeds?: SpeedGroup[] }
const actions = ['next', 'replay', 'status', 'stop', 'facets', 'unanalyzed', 'clear'] as const
export type PracticeRequest = { kind: 'start'; filter: Filter } | { kind: typeof actions[number] }
export type State = 'idle' | 'scanning' | 'deferred' | 'done' | 'stopped' | 'engine' | 'storage'
export type Option = { uci: string; san: string; chance: number }
export type PickPosition = {
  gameId: number
  ply: number
  side: 'w' | 'b'
  fen: string
  verdict: 'mistake' | 'good'
  played: Option
  best: Option
  second: Option
  loss: number
}
export type Decision = PickPosition | 'decided' | 'forced' | 'sameBand' | 'routine'

// Positive scores favor the person moving.
export type Score = { unit: 'cp' | 'mate'; value: number }
// Results saved before Stockfish kept improving them have no depth.
export type Evaluation = { uci: string; score: Score; line: string[]; depth?: number }
export type Clocks = { w: string | null; b: string | null }
export type MoveTime = { text: string; ms: number }
export type GameRecord = {
  ply: number; steps: Move[]; clocks: Clocks[]; times: (MoveTime | null)[]; name: string | null; drawn: boolean
}
export type Played = { uci: string; history?: string; date: string | null; speed: Speed | null; record?: GameRecord }
export type SavedAttempt = {
  fen: string
  last: string | null
  started: boolean
  first: string | null
  second: string | null
  confidence: number | null
  note: string
  finished: { played: Played; analysis: Evaluation[] | null } | null
}

export type PracticeStatus = { kind: 'status'; state: State; games: number; completed: number }
type Bucket = { month: string | null; speed: Speed | null }
export type Facets = {
  kind: 'facets'
  games: number
  buckets: (Bucket & { games: number })[]
  drafts: Bucket[]
  unanalyzed: number
  done: { date: string; count: number }
}
export type PracticeReply = { kind: 'pick'; pick: SavedAttempt } | PracticeStatus | Facets | { kind: 'unavailable' }

export function localDate(date = new Date()) {
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()].map(part => String(part).padStart(2, '0')).join('-')
}

function isSpeed(value: unknown): value is Speed {
  return speeds.some(speed => speed === value)
}

function isDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\d$/.test(value)) return false
  const date = new Date(value)
  return Number.isFinite(date.valueOf()) && date.toISOString().startsWith(value)
}

function isFilter(value: unknown): value is Filter {
  if (!value || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) return false
  if (!Object.keys(value).every(key => ['from', 'to', 'speeds'].includes(key))) return false
  if ('from' in value && !isDate(value.from)) return false
  if ('to' in value && !isDate(value.to)) return false
  if ('from' in value && 'to' in value && String(value.from) > String(value.to)) return false
  if (!('speeds' in value)) return true
  const list = value.speeds
  return Array.isArray(list) && list.length > 0 && list.length <= speeds.length + 1
    && Array.from(list).every(group => group === 'other' || isSpeed(group)) && new Set(list).size === list.length
}

export function parsePractice(value: unknown): PracticeRequest {
  if (value && typeof value === 'object' && 'kind' in value && !Array.isArray(value)) {
    const { kind } = value
    const action = actions.find(name => name === kind)
    if (action && Object.keys(value).length === 1) return { kind: action }
    if (kind === 'start' && 'filter' in value && Object.keys(value).length === 2 && isFilter(value.filter)) {
      return { kind, filter: value.filter }
    }
  }
  throw Error('Invalid practice request')
}

export function speedFor(site: 'chesscom' | 'lichess' | null, clock: string | null, label: string | null): Speed | null {
  const speed = label?.toLowerCase()
  if (isSpeed(speed) && !(site === 'chesscom' && speed === 'classical')) return speed
  if (speed === 'daily' || speed === 'correspondence' || speed === 'ultrabullet') return null
  const match = clock?.match(/^(\d{1,6})(?:\+(\d{1,5}))?$/)
  if (!match) return null
  const seconds = Number(match[1]) + 40 * Number(match[2] ?? 0)
  if (seconds === 0 || (site === 'lichess' && seconds < 30)) return null
  if (seconds < 180) return 'bullet'
  if (site === 'chesscom') return seconds < 600 ? 'blitz' : 'rapid'
  if (seconds < 480) return 'blitz'
  return seconds < 1500 ? 'rapid' : 'classical'
}

export function winningChance({ unit, value }: Score) {
  if (unit === 'mate') return value > 0 ? 100 : 0
  return 100 / (1 + Math.exp(-0.00368208 * value))
}

export function recaptures(san: string, previous: string | undefined) {
  const capture = san.match(/x[a-h][1-8]/)?.[0]
  return !!capture && !!previous?.includes(capture) && !san.endsWith('#')
}

export const mateInOne = (score: Score) => score.unit === 'mate' && score.value === 1
export const goodEnough = (best: number, candidate: number) => best - candidate < 5

const bigLoss = 15

export function verdict(best: number, played: number) {
  if (best - played >= bigLoss) return 'mistake'
  if (best >= 90) return 'decided'
  if (goodEnough(best, played)) return 'good'
  if ((best > 55 && played <= 55) || (best >= 45 && played < 45)) return 'mistake'
  return 'sameBand'
}

export function drawGood(newestFirst: PickPosition['verdict'][]) {
  if (newestFirst[0] === 'good' && newestFirst[1] === 'good') return Math.random() < 0.05
  if (newestFirst.length >= 5 && !newestFirst.slice(0, 5).includes('good')) return Math.random() < 0.95
  const deficit = newestFirst.length / 3 - newestFirst.filter(kind => kind === 'good').length
  const chance = Math.min(0.7, Math.max(0.1, 1 / 3 + deficit / 5))
  return Math.random() < chance
}
