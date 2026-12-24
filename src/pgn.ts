import { createHash } from 'node:crypto'
import { Chess, DEFAULT_POSITION } from 'chess.js'
import type { Skip } from './import'

export type Game = {
  providerId: string | null
  fingerprint: string
  started: string | null
  round: string | null
  white: string
  black: string
  date: string | null
  result: string
  timeControl: string | null
  moves: string
  pgn: string
}
export type Claims = { providerId?: string | null; winner?: 'white' | 'black' | null }

const recordLimit = 1 << 20
const tagLimit = 8192
const moveLimit = 40
const results = new Map<string, Claims['winner']>([['1-0', 'white'], ['0-1', 'black'], ['1/2-1/2', null]])
const utf8 = new TextDecoder('utf-8', { fatal: true })

function decode(line: Buffer) {
  try {
    return utf8.decode(line)
  } catch {
    return line.toString('latin1')
  }
}

export const oversized = Symbol('oversized')
const resultAtEnd = /(?:^|\s)(?:1-0|0-1|1\/2-1\/2|\*)\s*$/
type Line = string | { oversized: true; endsGame: boolean }

function oversizedLine() {
  let comment = false, stopped = false
  let token = ''
  function consume(bytes: Uint8Array) {
    if (stopped) return
    for (const char of Buffer.from(bytes).toString('latin1')) {
      if (comment) {
        if (char === '}') comment = false
      } else if (char <= ' ' || char === '{' || char === ';') {
        if (resultAtEnd.test(token) || char === ';') {
          stopped = true
          return
        }
        token = ''
        comment = char === '{'
      } else if (token.length < 8) token += char
    }
  }
  return { consume, endsGame: () => resultAtEnd.test(token) }
}

export async function* readLines(chunks: AsyncIterable<Uint8Array>): AsyncGenerator<Line> {
  let parts: Uint8Array[] = []
  let size = 0
  let overflow: ReturnType<typeof oversizedLine> | undefined
  function keep(part: Uint8Array) {
    size += part.length
    if (size <= recordLimit) {
      parts.push(part)
      return
    }
    if (!overflow) {
      overflow = oversizedLine()
      for (const bytes of parts) overflow.consume(bytes)
      parts = []
    }
    overflow.consume(part)
  }
  function finish() {
    const line: Line = overflow
      ? { oversized: true, endsGame: overflow.endsGame() }
      : decode(Buffer.concat(parts)).replace(/\r$/, '')
    parts = []
    size = 0
    overflow = undefined
    return line
  }
  for await (const chunk of chunks) {
    let from = 0
    for (let end = chunk.indexOf(10); end >= 0; end = chunk.indexOf(10, from)) {
      keep(chunk.subarray(from, end))
      yield finish()
      from = end + 1
    }
    keep(chunk.subarray(from))
  }
  if (size) yield finish()
}

export async function* splitGames(lines: AsyncIterable<Line>): AsyncGenerator<string | typeof oversized> {
  let record: string[] = []
  let size = 0
  let tagged = false, titled = false, moved = false, comment = false
  let depth = 0

  function* finish() {
    if (tagged || moved) yield size > recordLimit ? oversized : record.join('\n')
    record = []
    size = depth = 0
    tagged = titled = moved = comment = false
  }
  function outsideComments(line: string) {
    let text = ''
    for (const part of line.split(/([{};])/)) {
      if (comment) comment = part !== '}'
      else if (part === '{') {
        comment = true
        text += ' '
      } else if (part === ';') break
      else text += part
    }
    return text
  }

  for await (const line of lines) {
    if (typeof line !== 'string') {
      size = Infinity
      moved = true
      comment = false
      if (line.endsGame) yield* finish()
      continue
    }
    const title = /^\s*\[\s*Event\s+"/i.test(line)
    const tag = title || (!comment && /^\s*\[\s*\w+\s/.test(line))
    const newGame = title && (titled || comment)
    if (newGame || (tag && (moved || !tagged))) yield* finish()
    if (!tag && !comment && line.startsWith('%')) continue
    size += line.length + 1
    if (size <= recordLimit) record.push(line)
    else record = []
    if (tag) {
      tagged = true
      titled ||= title
      continue
    }
    const text = outsideComments(line)
    if (!text.trim()) continue
    moved = true
    depth += text.split('(').length - text.split(')').length
    if (!depth && !comment && resultAtEnd.test(text)) yield* finish()
  }
  yield* finish()
}

function readTags(pgn: string) {
  const tags = new Map<string, string>()
  let rest = pgn
  for (;;) {
    const [line = '', end = ''] = /^([^\r\n]*)(\r?\n|\r|$)/.exec(rest)?.slice(1) ?? []
    const text = line.trim()
    if (text && !text.startsWith('[')) break
    if (text.length > tagLimit) return null
    // Some exporters leave quotes unescaped, so a value ends at a quote that closes its bracket.
    const pairs = [...text.matchAll(/\[\s*(\w+)\s+"(.*?)"\s*\]\s*(?=\[|$)/g)]
    if (pairs.map(([pair]) => pair).join('') !== text) return null
    for (const [, name = '', value = ''] of pairs) {
      tags.set(name.toLowerCase(), value.replace(/\\(["\\])/g, '$1').trim())
    }
    rest = rest.slice(line.length + end.length)
    if (!end) break
  }
  return { tags, movetext: rest }
}

function readMainline(movetext: string): { moves: string[]; marker: string | null } | null {
  const moves: string[] = []
  let marker: string | null = null
  let depth = 0
  for (const [token] of movetext.matchAll(/\{[^}]*(?:\}|$)|;[^\r\n]*|\$\d*|[()]|[^\s(){};$]+/g)) {
    if (/^[{;$]/.test(token)) continue
    if (token === '(') depth++
    else if (token === ')') {
      if (--depth < 0) return null
    } else if (!depth) {
      if (marker || token.length > moveLimit) return null
      if (token === '*' || results.has(token)) {
        marker = token
        continue
      }
      const move = token.replace(/^(?:\d*\.+|\d+$)/, '').replace(/[+#!?]+$/, '')
      if (!move) continue
      if (!/^[A-Za-z0][\w=-]*$/.test(move)) return null
      moves.push(move)
    }
  }
  return { moves, marker }
}

function replay(moves: string[]) {
  const chess = new Chess()
  const text = moves.join(' ')
  try {
    chess.loadPgn(text, { strict: true })
    return { chess, moves: text.replace(/=/g, '').replace(/([a-h][18])([QRBN])(?=\s|$)/g, '$1=$2') }
  } catch {
    try {
      chess.loadPgn(text)
    } catch {
      return null
    }
    return { chess, moves: chess.history().join(' ').replace(/[+#]/g, '') }
  }
}

export function providerId(url: string | undefined) {
  if (!url) return null
  const chesscom = /^https?:\/\/(?:www\.)?chess\.com\/(?:analysis\/)?(?:game\/(live|daily)|(live|daily)\/game)\/(\d+)(?:[/?#]|$)/i.exec(url)
  if (chesscom) return `chesscom:${(chesscom[1] ?? chesscom[2])?.toLowerCase()}:${chesscom[3]}`
  const lichess = /^https?:\/\/(?:www\.)?lichess\.org\/(?!analysis|training)([A-Za-z0-9]{8})(?:[A-Za-z0-9]{4})?(?:[/?#]|$)/.exec(url)
  return lichess ? 'lichess:' + lichess[1] : null
}

const known = (value: string | undefined) => value && !/^[?.\-\s]*$/.test(value) ? value : null

export function fingerprint({ white, black, date, result, moves }: Pick<Game, 'white' | 'black' | 'date' | 'result' | 'moves'>) {
  const name = (player: string) => player.toLowerCase().replace(/\s+/g, ' ')
  return createHash('sha256').update(JSON.stringify([name(white), name(black), date, result, moves])).digest('hex')
}

export function readGame(pgn: string, claims: Claims = {}): Game | Skip {
  if (pgn.length > recordLimit) return 'oversized'
  const header = readTags(pgn)
  if (!header) {
    const lastLine = pgn.trimEnd().split('\n').at(-1)?.trimStart()
    return lastLine?.startsWith('[') && !lastLine.endsWith(']') ? 'cutOff' : 'unreadable'
  }
  const { tags, movetext } = header
  const variant = known(tags.get('variant'))?.toLowerCase() ?? 'standard'
  if (!['standard', 'chess', 'normal', 'from position'].includes(variant)) return 'variant'
  const fen = known(tags.get('fen'))?.replace(/\s+/g, ' ')
  if (fen ? fen !== DEFAULT_POSITION && fen !== DEFAULT_POSITION.slice(0, -4)
    : variant === 'from position' || tags.get('setup') === '1') return 'customStart'

  const mainline = readMainline(movetext)
  if (!mainline) return 'unreadable'
  const { moves, marker } = mainline
  const declared = known(tags.get('result'))
  if (!marker) return declared === '*' ? 'unfinished' : 'cutOff'
  if (declared && declared !== marker) return 'resultConflict'
  const winner = results.get(marker)
  if (winner === undefined) return 'unfinished'
  if (!moves.length) return 'noMoves'
  const played = replay(moves)
  if (!played) return 'illegal'
  const { chess } = played
  const forced = chess.isCheckmate() ? (chess.turn() === 'w' ? 'black' : 'white') : chess.isStalemate() ? null : winner
  if (winner !== forced || (claims.winner !== undefined && claims.winner !== winner)) return 'resultConflict'

  const white = known(tags.get('white')) ?? '?'
  const black = known(tags.get('black')) ?? '?'
  const day = known(tags.get('utcdate'))
  const time = known(tags.get('utctime')) ?? known(tags.get('starttime')) ?? known(tags.get('time'))
  const date = (known(tags.get('date')) ?? day)?.replace(/[-/]/g, '.') ?? null
  return {
    providerId: claims.providerId ?? providerId(tags.get('link')) ?? providerId(tags.get('site')),
    fingerprint: fingerprint({ white, black, date, result: marker, moves: played.moves }),
    started: time,
    round: known(tags.get('round')),
    white, black, date, result: marker,
    timeControl: known(tags.get('timecontrol')),
    moves: played.moves, pgn
  }
}
