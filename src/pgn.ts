import { createHash } from 'node:crypto'
import { Chess, DEFAULT_POSITION } from 'chess.js'
import { accountPattern, isPlaceholder, normalName, type Skip } from './import'
import { speedFor, type Clocks, type MoveTime } from './practice'

export const userSides = { white: 1, black: 2, both: 3 } as const
type Sides = typeof userSides[keyof typeof userSides]
export type Game = {
  sides: Sides
  providerId: string | null
  fingerprint: string
  started: string | null
  round: string | null
  white: string
  black: string
  date: string | null
  result: string
  timeControl: string | null
  speedLabel: string | null
  moves: string
  pgn: string
}
type Names = { white: string[]; black: string[] }
export type Claims = {
  player: string
  accounts?: Names
  providerId?: string | null
  timeControl?: string | null
  speedLabel?: string | null
  winner?: 'white' | 'black' | null
}

const recordLimit = 1 << 20
const tagLimit = 8192
const moveLimit = 40
const results = new Map<string, Claims['winner']>([['1-0', 'white'], ['0-1', 'black'], ['1/2-1/2', null]])
const utf8 = new TextDecoder('utf-8', { fatal: true })
const windows1252 = new TextDecoder('windows-1252')

function decode(line: Buffer): TextLine {
  try {
    return utf8.decode(line).replace(/\r$/, '')
  } catch {
    return { windows1252: windows1252.decode(line).replace(/\r$/, '') }
  }
}

export const oversized = Symbol('oversized')
const titleLine = /^\s*\[\s*Event\s+"/i
const resultAtEnd = /(?:^|\s)(?:1-0|0-1|1\/2-1\/2|\*)\s*$/
const tagBlock = /(?:\[\s*\w+\s+"(?:\\.|[^"\\])*"\s*\]\s*)+/
const tagsOrIgnored = new RegExp(/^%.*|\{[^}]*\}?|;.*/.source + '|' + tagBlock.source, 'g')
type TextLine = string | { windows1252: string }
type Line = TextLine | { oversized: true; endsGame: boolean }
export const lineText = (line: TextLine) => typeof line === 'string' ? line : line.windows1252

// `gained` is what Windows-1252 text gains as UTF-8. No character takes more than four bytes, so most games need no measuring.
export const tooLarge = (pgn: string, gained = 0) =>
  pgn.length > recordLimit / 4 && Buffer.byteLength(pgn) - gained > recordLimit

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
  const buffer = Buffer.allocUnsafe(recordLimit)
  let size = 0
  let overflow: ReturnType<typeof oversizedLine> | undefined
  function keep(part: Uint8Array) {
    const start = size
    size += part.length
    if (size <= recordLimit) {
      buffer.set(part, start)
      return
    }
    if (!overflow) {
      overflow = oversizedLine()
      overflow.consume(buffer.subarray(0, start))
    }
    overflow.consume(part)
  }
  function finish() {
    const line: Line = overflow
      ? { oversized: true, endsGame: overflow.endsGame() }
      : decode(buffer.subarray(0, size))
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

function separateTags(line: string, comment: boolean) {
  if (!line.includes('[')) return [line]
  const start = line.trimStart()
  if (!comment && start.startsWith('[')) {
    const tags = tagBlock.exec(start)
    if (tags?.index !== 0 || start[tags[0].length] === '[') return [line]
  }
  const opened = comment ? '{' : ''
  const parts = (opened + line).replace(tagsOrIgnored, part => part.startsWith('[') ? `\n${part}` : part)
    .slice(opened.length).split('\n').filter(part => part.trim())
  return parts.length > 1 ? parts : [line]
}

function header(line: string) {
  if (/"\s*\]\s*$/.test(line)) return line
  const tags = tagBlock.exec(line)
  return tags?.index === 0 ? tags[0] : line
}

export async function* splitGames(lines: AsyncIterable<Line>): AsyncGenerator<string | typeof oversized> {
  let record: string[] = []
  let size = 0
  let gained = 0
  let tagged = false, titled = false, moved = false, comment = false
  let depth = 0

  function* finish() {
    if (tagged || moved) {
      const pgn = record.join('\n')
      yield size > recordLimit || tooLarge(pgn, gained) ? oversized : pgn
    }
    record = []
    size = gained = depth = 0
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
  function* add(line: string, extra: number) {
    const title = titleLine.test(line)
    const tag = title || (!comment && /^\s*\[\s*\w+\s/.test(line))
    const newGame = title && (titled || comment)
    if (newGame || (tag && (moved || !tagged))) yield* finish()
    if (!tag && !comment && line.startsWith('%')) return
    size += line.length + 1
    gained += extra
    if (size <= recordLimit) record.push(line)
    else record = []
    if (tag) {
      tagged = true
      titled ||= title
      line = line.trimStart()
      line = line.slice(header(line).length)
    }
    const text = outsideComments(line)
    if (!text.trim()) return
    moved = true
    depth += text.split('(').length - text.split(')').length
    if (!depth && !comment && resultAtEnd.test(text)) yield* finish()
  }

  for await (const line of lines) {
    if (typeof line !== 'string' && 'oversized' in line) {
      size = Infinity
      moved = true
      comment = false
      if (line.endsGame) yield* finish()
      continue
    }
    const text = lineText(line)
    for (const part of separateTags(text, comment && !titleLine.test(text))) {
      yield* add(part, typeof line === 'string' ? 0 : Buffer.byteLength(part) - part.length)
    }
  }
  yield* finish()
}

function readTags(pgn: string) {
  const tags = new Map<string, string>()
  const names: Names = { white: [], black: [] }
  let rest = pgn
  for (;;) {
    const [line = '', end = ''] = /^([^\r\n]*)(\r?\n|\r|$)/.exec(rest)?.slice(1) ?? []
    const trimmed = line.trimStart()
    if (trimmed && !trimmed.startsWith('[')) break
    const text = header(trimmed).trimEnd()
    if (text.length > tagLimit) return null
    // Some exporters leave quotes unescaped, so a value ends at a quote that closes its bracket.
    const pairs = [...text.matchAll(/\[\s*(\w+)\s+"(.*?)"\s*\]\s*(?=\[|$)/g)]
    if (pairs.map(([pair]) => pair).join('') !== text) return null
    for (const [, name = '', value = ''] of pairs) {
      const key = name.toLowerCase()
      const tag = value.replace(/\\(["\\])/g, '$1').trim()
      tags.set(key, tag)
      if (key === 'white' || key === 'black') names[key].push(isPlaceholder(tag) ? '?' : tag)
    }
    if (text.length < trimmed.trimEnd().length) {
      rest = rest.slice(line.length - trimmed.length + text.length)
      break
    }
    rest = rest.slice(line.length + end.length)
    if (!end) break
  }
  return { tags, names, movetext: rest }
}

const clockTag = /\[%clk\s+(\d+(?::[0-5]\d){1,2}(?:\.\d+)?)\s*\]/

function readMainline(movetext: string): { moves: string[]; clocks: (string | null)[]; marker: string | null } | null {
  const moves: string[] = []
  const clocks: (string | null)[] = []
  let marker: string | null = null
  let depth = 0
  const text = movetext.replace(/(?<![\w-])((?:[a-h][2-7]?[x-]?)?[a-h][18])=?\(([QRBN])\)/g, '$1=$2')
  for (const match of text.matchAll(/\{[^}]*(?:\}|$)|;[^\r\n]*|\$\d*|[()]|[^\s(){};$]+/g)) {
    const [token] = match
    if (/^[{;$]/.test(token)) {
      if (moves.length && !depth && !marker) clocks[moves.length - 1] ??= clockTag.exec(token)?.[1] ?? null
      continue
    }
    if (token === '(') depth++
    else if (token === ')') {
      if (--depth < 0) return null
    } else if (!depth) {
      if (marker || token.length > moveLimit) return null
      if (token === '*' || results.has(token)) {
        marker = token
        continue
      }
      if (match.index + token.length === text.length && [...results.keys()].some(result => result.startsWith(token))) break
      const move = token.replace(/^(?:\d*\.+|\d+$)/, '').replace(/[+#!?]+$/, '')
      if (!move) continue
      if (!/^[A-Za-z0][\w=-]*$/.test(move)) return null
      moves.push(move === '0-0' ? 'O-O' : move === '0-0-0' ? 'O-O-O' : move)
      clocks.push(null)
    }
  }
  return { moves, clocks, marker }
}

// Tenths show only below ten seconds. The time is cut, never rounded up.
const trimClock = (text: string) => text.replace(toSeconds(text.replace(/\..*/, '')) < 10 ? /(?<=\.\d)\d+/ : /\..*/, '')
  .replace(/^0+:(?=\d+:)/, '').replace(/^0+(?=\d)/, '')
const toSeconds = (text: string) => text.split(':').reduce((sum, part) => 60 * sum + Number(part), 0)
const fromSeconds = (seconds: number) =>
  [seconds / 3600, seconds / 60 % 60, seconds % 60].map(n => String(Math.floor(n)).padStart(2, '0')).join(':')

// Whole nanoseconds, so that no difference picks up a rounding error.
const second = 1e9
const toNs = (text: string) => {
  const [whole = '', fraction = ''] = text.split('.')
  return toSeconds(whole) * second + Number(fraction.padEnd(9, '0').slice(0, 9))
}
function timeText(ns: number, tenths: boolean) {
  const seconds = Math.floor(ns / second)
  if (seconds < 10) return seconds + (tenths ? '.' + Math.floor(ns % second / (second / 10)) : '') + 's'
  return seconds < 60 ? seconds + 's' : fromSeconds(seconds).replace(/^0(?:0:0?)?/, '')
}

const chesscomSite = /^(?:https?:\/\/)?(?:www\.)?chess\.com\.?(?::\d+)?(?:[/?#]|$)/i

function readControl(timeControl: string | null) {
  const [, base, increment = '0'] = timeControl?.match(/^(\d{1,6})(?:\+(\d+))?$/) ?? []
  return base ? { base: Number(base), increment: Number(increment) } : null
}

// A clock before the first move comes from the time control, so it shows only if that side's first recorded clock agrees with it.
function startingClocks(chesscom: boolean, timeControl: string | null, firsts: (string | null | undefined)[]) {
  const { base, increment } = readControl(timeControl) ?? { base: 0, increment: 0 }
  const seconds = firsts.map(clock => clock ? toSeconds(clock) : null)
  // Some files give minutes, which would read as a far shorter time.
  if (!base || seconds.some(first => first !== null && first > base + increment)) return [null, null]
  // Lichess halves a berserk clock without saying so, but its clocks do not run on a first move. Unless the game is known
  // to be from Chess.com, only a first clock that still equals the base confirms the start.
  return seconds.map(first => first === base || (first !== null && chesscom) ? trimClock(fromSeconds(base)) : null)
}

function moveTimes(chesscom: boolean, timeControl: string | null, starts: (string | null)[], recorded: (string | null)[]) {
  const control = readControl(timeControl)
  const tenths = recorded.some(clock => clock?.includes('.'))
  return recorded.map((clock, i): MoveTime | null => {
    const confirmed = !!starts[i % 2]
    // A Lichess berserk drops the increment, so an unconfirmed start leaves it unknown. Chess.com always adds it,
    // so there only a first clock that contradicts the time control does.
    const unclear = !confirmed && !(chesscom && !recorded[i % 2])
    if (!control || !clock || control.increment && unclear) return null
    const before = i > 1 ? recorded[i - 2] : chesscom && confirmed ? String(control.base) : null
    // More digits than nanoseconds could round either way.
    if (!before || /\.\d{10}/.test(`${before} ${clock}`)) return null
    const ns = toNs(before) + control.increment * second - toNs(clock)
    return ns < 0 ? null : { text: timeText(ns, tenths), ms: ns / 1e6 }
  })
}

// Clock p holds what each side had left after p half-moves. Later copies of the game fill times the first one lacks.
export function readClocks(source: string, id: string, copies: string[], timeControl: string | null): { clocks: Clocks[]; times: (MoveTime | null)[] } {
  const recorded: (string | null)[] = []
  for (const pgn of copies) {
    const movetext = readTags(pgn)?.movetext
    const found = movetext === undefined ? undefined : readMainline(movetext)?.clocks
    for (const [i, text] of found?.entries() ?? []) recorded[i] ??= text
  }
  if (!recorded.some(Boolean)) return { clocks: [], times: [] }
  const chesscom = id ? id.startsWith('chesscom:')
    : source === 'chesscom' || chesscomSite.test(readTags(copies[0] ?? '')?.tags.get('site') ?? '')
  const starts = startingClocks(chesscom, timeControl, [recorded[0], recorded[1]])
  const [w = null, b = null] = starts
  const clocks = [{ w, b }]
  for (const [i, text] of recorded.entries()) {
    clocks.push({ ...clocks[i]!, [i % 2 ? 'b' : 'w']: text && trimClock(text) })
  }
  return { clocks, times: moveTimes(chesscom, timeControl, starts, recorded) }
}

const canonicalSan = /^(?:O-O(?:-O)?|(?:[a-h]x)?[a-h][1-8](?:=[QRBN])?|[KQRBN][a-h]?[1-8]?x?[a-h][1-8])$/
const uci = /^[a-h][1-8][a-h][1-8][qrbn]?$/

function replay(moves: string[], text: string) {
  const chess = new Chess()
  if (moves.every(move => uci.test(move))) {
    const san: string[] = []
    try {
      for (const move of moves) {
        const promotion = move.slice(4)
        const played = chess.move({ from: move.slice(0, 2), to: move.slice(2, 4), promotion })
        // chess.js ignores a promotion supplied for an ordinary move.
        if ((played.promotion ?? '') !== promotion) return null
        san.push(played.san)
      }
    } catch {
      return null
    }
    return { chess, moves: san.join(' ').replace(/[+#]/g, '') }
  }
  try {
    chess.loadPgn(text, { strict: true })
    if (moves.every(move => canonicalSan.test(move))) return { chess, moves: text }
  } catch {
    try {
      chess.loadPgn(text)
    } catch {
      return null
    }
  }
  const played = chess.history()
  // chess.js picks a knight when it cannot read the promotion piece.
  const plain = (move = '') => move.replace('=', '').toLowerCase().replace(/ch$/, '')
  const guessed = played.some((san, i) => {
    const promotion = /..=./.exec(san)?.[0]
    return promotion && !plain(moves[i]).endsWith(plain(promotion))
  })
  if (guessed) return null
  return { chess, moves: played.join(' ').replace(/[+#]/g, '') }
}

// Bound total key text and cap Set overhead for short lines independently.
const maxMoveChars = 2048
const maxKeyChars = 512 * (maxMoveChars + ' 1/2-1/2'.length)
const maxKeys = 8192

export class MainlineCache {
  private previous = new Set<string>()
  private current = new Set<string>()
  private currentChars = 0

  beginImport() {
    // An offline retry must not evict the last useful import.
    if (!this.current.size) return
    this.previous = this.current
    this.current = new Set()
    this.currentChars = 0
  }

  validate(moves: string[], marker: string, claimedWinner: Claims['winner']) {
    const winner = results.get(marker)
    if (winner === undefined) return 'unfinished'
    if (!moves.length) return 'noMoves'
    const text = moves.join(' ')
    const key = text.length <= maxMoveChars ? [text, marker].join(' ') : null
    const inCurrent = key && this.current.has(key)
    let normalized = text
    if (!key || (!inCurrent && !this.previous.has(key))) {
      const played = replay(moves, text)
      if (!played) return 'illegal'
      const { chess } = played
      const forced = chess.isCheckmate() ? (chess.turn() === 'w' ? 'black' : 'white') : chess.isStalemate() ? null : winner
      if (winner !== forced) return 'resultConflict'
      normalized = played.moves
    }
    if (claimedWinner !== undefined && claimedWinner !== winner) return 'resultConflict'
    if (key && !inCurrent && normalized === text && this.current.size < maxKeys && this.currentChars + key.length <= maxKeyChars) {
      this.current.add(key)
      this.currentChars += key.length
    }
    return { moves: normalized }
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

export function gameSpeed(source: string, id: string, pgn: string, clock: string | null, apiLabel: string | null) {
  if (id.startsWith('chesscom:daily:')) return null
  const tags = readTags(pgn)?.tags
  const site = id.split(':')[0] || (source !== 'pgn' ? source : tags?.get('site')?.toLowerCase())
  const host = site?.replace(/^(?:https?:\/\/)?(?:www\.)?/, '').split('/')[0]
  const provider = host === 'chesscom' || host === 'chess.com' ? 'chesscom'
    : host === 'lichess' || host === 'lichess.org' ? 'lichess' : null
  const event = provider === 'lichess' ? tags?.get('event')?.match(/^(?:rated|casual) (ultrabullet|bullet|blitz|rapid|classical|correspondence)\b/i)?.[1] : null
  return speedFor(provider, clock, apiLabel ?? tags?.get('timeclass') ?? tags?.get('speed') ?? event?.toLowerCase() ?? null)
}

export function fingerprint({ white, black, date, result, moves }: Pick<Game, 'white' | 'black' | 'date' | 'result' | 'moves'>) {
  return createHash('sha256').update(JSON.stringify([normalName(white), normalName(black), date, result, moves])).digest('hex')
}

// Only the player's side has to be clear. A provider gives everyone's current name, but the PGN keeps the names from
// when the game was played, so those are the ones to save.
function identify({ player, accounts }: Claims, names: Names) {
  const requested = normalName(player)
  const isPlayer = (name: string) => (!accounts || accountPattern.test(name)) && normalName(name) === requested
  function read(color: keyof Names) {
    const current = accounts?.[color] ?? []
    const played = names[color].every(tag => tag === '?') ? [] : names[color]
    const all = [...current, ...played]
    const then = played.find(tag => tag !== '?')
    const same = new Set(all.map(normalName)).size === 1
    return {
      current, played, linked: same && current.length > 0 && played.length > 0,
      some: all.some(isPlayer), every: all.length > 0 && all.every(isPlayer),
      name: (same ? all[0] : then ?? all[0]) ?? '?'
    }
  }
  const white = read('white')
  const black = read('black')
  if (!white.some && !black.some) return 'noPlayer'
  const saved = { white: white.name, black: black.name }
  if (white.some && black.some) return white.every && black.every && !accounts ? { ...saved, sides: userSides.both } : 'playerConflict'
  const [mine, other] = white.some ? [white, black] : [black, white]
  // The player may have changed their own name too. The opponent's name then shows that both sources mean the same sides.
  const renamed = mine.current.length > 0 && mine.current.every(isPlayer)
    && mine.played.length === 1 && mine.played.every(name => accountPattern.test(name)) && other.linked
  if (!mine.every && !renamed) return 'playerConflict'
  return { ...saved, sides: white.some ? userSides.white : userSides.black }
}

export function readGame(pgn: string, claims: Claims, lines = new MainlineCache()): Game | Skip {
  if (pgn.length > recordLimit) return 'oversized'
  const header = readTags(pgn)
  if (!header) {
    const lastLine = pgn.trimEnd().split('\n').at(-1)?.trimStart()
    return lastLine?.startsWith('[') && !lastLine.endsWith(']') ? 'cutOff' : 'unreadable'
  }
  const { tags, names, movetext } = header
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
  const identity = identify(claims, names)
  if (!claims.accounts && identity === 'noPlayer' && moves.length && results.has(marker)) return identity

  const played = lines.validate(moves, marker, claims.winner)
  if (typeof played === 'string') return played
  if (typeof identity === 'string') return identity
  const { white, black, sides } = identity
  const day = known(tags.get('utcdate'))
  const time = known(tags.get('utctime')) ?? known(tags.get('starttime')) ?? known(tags.get('time'))
  const date = (known(tags.get('date')) ?? day)?.replace(/[-/]/g, '.') ?? null
  return {
    sides,
    providerId: claims.providerId ?? providerId(tags.get('link')) ?? providerId(tags.get('site')),
    fingerprint: fingerprint({ white, black, date, result: marker, moves: played.moves }),
    started: time,
    round: known(tags.get('round')),
    white, black, date, result: marker,
    timeControl: known(tags.get('timecontrol')) ?? claims.timeControl ?? null,
    speedLabel: claims.speedLabel ?? null,
    moves: played.moves, pgn
  }
}
