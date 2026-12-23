import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { isAbsolute } from 'node:path'
import { createInterface } from 'node:readline'
import { Chess } from 'chess.js'
import { legal, type Choices, type Comparison, type Scored } from './drill'
import { game, moves, root } from './position'

const stockfish19 = '45bc8e4969147db9c2eb533810637994619bff0eacc81ccfd9854394901bcbd0'

function scoreLine(info: string): Scored {
  const match = info.match(/ score (cp|mate) (-?\d+) .*?\bpv (.+)$/)
  if (!match?.[3]) throw Error('No evaluation')
  const pv = match[3].trim().split(' ')
  const move = legal(moves, pv[0])
  const position = new Chess(root)
  const line = pv.slice(0, 6).map(uci => position.move(uci).san).join(' ')
  const value = Number(match[2])
  const score = match[1] === 'mate' ? '#' + value : (value > 0 ? '+' : '') + (value / 100).toFixed(2)
  return { ...move, line, score }
}

export async function analyze(exe: string, choices: Choices, signal: AbortSignal): Promise<Comparison> {
  if (!exe || !isAbsolute(exe) || /^[\\/]{2}/.test(exe)) throw Error('Set a local engine path')
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(exe, { signal })) hash.update(chunk)
  if (hash.digest('hex') !== stockfish19) throw Error('Unrecognized engine')
  signal.throwIfAborted()

  const child = spawn(exe, [], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] })
  const closed = new Promise(resolve => child.once('close', resolve))
  const stop = () => child.kill()
  signal.addEventListener('abort', stop, { once: true })
  child.on('error', stop)
  child.stdin.on('error', stop)
  const timer = setTimeout(stop, 30000)
  const output = createInterface({ input: child.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]()
  const send = (command: string) => child.stdin.write(command + '\n')
  async function read() {
    const next = await output.next()
    if (next.done) throw Error('Engine stopped')
    return next.value.trim()
  }
  async function waitFor(marker: string) {
    while (await read() !== marker) continue
  }
  try {
    send('uci')
    await waitFor('uciok')
    send('setoption name Threads value 1')
    send('setoption name Hash value 32')
    send('setoption name MultiPV value ' + moves.length)
    send('isready')
    await waitFor('readyok')
    send('position fen ' + root)
    const depth = 10
    send('go depth ' + depth)
    const scores = new Map<string, Scored>()
    function evaluation(uci: string) {
      const scored = scores.get(uci)
      if (!scored) throw Error('Missing evaluation')
      return scored
    }
    for (;;) {
      const row = await read()
      if (row.startsWith('bestmove ')) {
        if (scores.size !== moves.length) throw Error('Incomplete ranking')
        const best = legal(moves, row.split(' ')[1])
        return {
          ...choices, best: evaluation(best.uci),
          first: choices.first && evaluation(choices.first.uci),
          second: evaluation(choices.second.uci), game: evaluation(game.uci)
        }
      }
      if (row.startsWith('info depth ' + depth + ' ') && row.includes(' pv ') && !row.includes('bound')) {
        const scored = scoreLine(row)
        scores.set(scored.uci, scored)
      }
    }
  } finally {
    child.stdin.end('quit\n')
    await closed
    clearTimeout(timer)
    signal.removeEventListener('abort', stop)
  }
}
