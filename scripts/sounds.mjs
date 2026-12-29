import { readFileSync, writeFileSync } from 'node:fs'

// Every sound is synthesized here: a contact burst and the decaying resonances of a struck block of wood.
// Run `node scripts/sounds.mjs` to write the files again and print their measurements.
const rate = 48000
export const names = ['move', 'capture', 'castle', 'check']
const file = name => new URL(`../src/sounds/${name}.wav`, import.meta.url)

// at and decay are in milliseconds. Each mode is [frequency in Hz, level, decay].
const pawn = [[262, .55, 26], [431, 1, 24], [893, .5, 13], [1480, .3, 7], [2350, .14, 4]]
const lower = pawn.map(([hz, level, decay]) => [hz * .84, level, decay])
const clack = [[1130, .75, 11], [1810, 1, 9], [2790, .6, 6], [4100, .3, 3]]
const block = [[987, 1, 38], [1974, .22, 17], [2630, .3, 11], [4350, .1, 4]]
const recipes = {
  move: { length: 150, strikes: [{ at: 0, level: 1, noise: .5, modes: pawn }] },
  capture: { length: 190, strikes: [
    { at: 0, level: 1, noise: .8, modes: clack },
    { at: 42, level: .8, noise: .5, modes: lower }
  ] },
  castle: { length: 270, strikes: [
    { at: 0, level: 1, noise: .5, modes: pawn },
    { at: 118, level: .9, noise: .5, modes: lower }
  ] },
  check: { length: 270, strikes: [
    { at: 0, level: .7, noise: .3, modes: block },
    { at: 82, level: 1, noise: .3, modes: block.map(([hz, level, decay]) => [hz * 1.335, level, decay]) }
  ] }
}
const loudest = -26
const riseMs = .7
const fadeMs = 25

function render({ length, strikes }) {
  const samples = new Float64Array(length * rate / 1000)
  let seed = 1
  for (const { at, level, noise, modes } of strikes) {
    let smooth = 0
    for (let i = at * rate / 1000, n = 0; i < samples.length; i++, n++) {
      const ms = n * 1000 / rate
      seed = (1664525 * seed + 1013904223) >>> 0
      smooth += .35 * (seed / 2 ** 31 - 1 - smooth)
      const rise = ms < riseMs ? .5 - .5 * Math.cos(Math.PI * ms / riseMs) : 1
      const ring = modes.reduce((sum, [hz, gain, decay]) => sum + gain * Math.sin(2 * Math.PI * hz * ms / 1000) * Math.exp(-ms / decay), 0)
      samples[i] += level * rise * (ring + noise * smooth * Math.exp(-ms / 1.8))
    }
  }
  const fade = fadeMs * rate / 1000
  for (let i = 0; i < fade; i++) samples[samples.length - 1 - i] *= .5 - .5 * Math.cos(Math.PI * i / fade)
  return samples
}

function biquad(samples, [b0, b1, b2, a1, a2]) {
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0
  return samples.map(x => {
    const y = b0 * x + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2
    ;[x2, x1, y2, y1] = [x1, x, y1, y]
    return y
  })
}
// ITU-R BS.1770 momentary loudness: K-weighted energy over the 400 ms window that holds the whole sound.
export function loudness(samples) {
  const shelf = biquad(Float64Array.from(samples), [1.53512485958697, -2.69169618940638, 1.19839281085285, -1.69065929318241, .73248077421585])
  const weighted = biquad(shelf, [1, -2, 1, -1.99004745483398, .99007225036621])
  return -.691 + 10 * Math.log10(weighted.reduce((sum, x) => sum + x * x, 0) / (.4 * rate))
}

export function readWav(name) {
  const bytes = readFileSync(file(name))
  return Float64Array.from({ length: (bytes.length - 44) / 2 }, (_, i) => bytes.readInt16LE(44 + 2 * i) / 32768)
}
function writeWav(name, samples) {
  const bytes = Buffer.alloc(44 + 2 * samples.length)
  bytes.write('RIFF')
  bytes.writeUInt32LE(bytes.length - 8, 4)
  bytes.write('WAVEfmt ', 8)
  bytes.writeUInt32LE(16, 16)
  bytes.writeUInt16LE(1, 20)
  bytes.writeUInt16LE(1, 22)
  bytes.writeUInt32LE(rate, 24)
  bytes.writeUInt32LE(2 * rate, 28)
  bytes.writeUInt16LE(2, 32)
  bytes.writeUInt16LE(16, 34)
  bytes.write('data', 36)
  bytes.writeUInt32LE(2 * samples.length, 40)
  samples.forEach((x, i) => bytes.writeInt16LE(Math.round(32767 * x), 44 + 2 * i))
  writeFileSync(file(name), bytes)
}

if (import.meta.main) {
  for (const name of names) {
    const samples = render(recipes[name])
    const gain = 10 ** ((loudest - loudness(samples)) / 20)
    writeWav(name, samples.map(x => gain * x))
  }
}
