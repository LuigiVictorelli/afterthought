import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { loudness, names, readWav } from '../scripts/sounds.mjs'

const sounds = new Map(names.map(name => [name, readWav(name)]))

test('each sound is a short, clean 48 kHz mono file', () => {
  for (const [name, samples] of sounds) {
    const bytes = readFileSync(new URL(`../src/sounds/${name}.wav`, import.meta.url))
    assert.equal(bytes.toString('latin1', 0, 4) + bytes.toString('latin1', 8, 16), 'RIFFWAVEfmt ', name)
    const format = { pcm: bytes.readUInt16LE(20), channels: bytes.readUInt16LE(22), rate: bytes.readUInt32LE(24), bits: bytes.readUInt16LE(34) }
    assert.deepEqual(format, { pcm: 1, channels: 1, rate: 48000, bits: 16 }, name)
    assert.equal(bytes.readUInt32LE(40), bytes.length - 44, name)
    assert.ok(samples.length <= .3 * 48000, `${name} lasts at most 300 ms`)
    assert.deepEqual([samples[0], samples.at(-1)].map(Math.abs), [0, 0], `${name} starts and ends at zero`)
    assert.ok(Math.max(...samples.map(Math.abs)) < 10 ** (-3 / 20), `${name} peaks below -3 dBFS`)
  }
})

test('the sounds are equally loud', () => {
  const levels = [...sounds.values()].map(loudness)
  assert.ok(Math.max(...levels) - Math.min(...levels) < 1, levels.join(', '))
})

test('no two sounds are alike at any offset', () => {
  const energy = samples => samples.reduce((sum, x) => sum + x * x, 0)
  for (const [i, a] of names.entries()) for (const b of names.slice(i + 1)) {
    const [x, y] = [sounds.get(a), sounds.get(b)]
    let peak = 0
    for (let lag = 1 - y.length; lag < x.length; lag++) {
      let sum = 0
      for (let n = Math.max(0, lag); n < Math.min(x.length, y.length + lag); n++) sum += x[n] * y[n - lag]
      peak = Math.max(peak, Math.abs(sum))
    }
    const likeness = peak / Math.sqrt(energy(x) * energy(y))
    assert.ok(likeness < .95, `${a} and ${b} correlate at ${likeness.toFixed(2)}`)
  }
})
