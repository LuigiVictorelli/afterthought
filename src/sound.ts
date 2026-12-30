import capture from './sounds/capture.wav'
import castle from './sounds/castle.wav'
import check from './sounds/check.wav'
import move from './sounds/move.wav'
import { $, icon, preferences, remember, type Timer } from './ui'

const fade = .005
const spacing = 70
const staleAfter = 1000
const idleAfter = 30_000

// The files are 48 kHz, so decoding keeps their exact samples.
const context = new AudioContext({ sampleRate: 48000 })
type Sound = 'move' | 'capture' | 'castle' | 'check'
const sounds: Record<Sound, Uint8Array<ArrayBuffer>> = { move, capture, castle, check }
const buffers = new Map<string, AudioBuffer>()
let voice: { source: AudioBufferSourceNode; gain: GainNode; at: number } | null = null
let started = -Infinity
let waiting: Timer
let stale: Timer
let idle: Timer

// Without an audio device, resume() may never settle and the audio clock stands still.
const suspend = () => context.suspend().catch(() => {})
const resume = () => context.resume().catch(() => {})
void suspend()
for (const [name, bytes] of Object.entries(sounds)) {
  void context.decodeAudioData(bytes.buffer).then(buffer => { buffers.set(name, buffer) })
}

function endVoice() {
  if (!voice) return
  const { source, gain, at } = voice
  const now = context.currentTime
  voice = null
  if (now <= at) return gain.disconnect()
  gain.gain.setValueAtTime(1, now)
  gain.gain.linearRampToValueAtTime(0, now + fade)
  source.stop(now + fade)
  // The fade never ends if the audio clock stops, so cut the sound off either way.
  setTimeout(() => gain.disconnect(), spacing)
}
function start(buffer: AudioBuffer) {
  endVoice()
  void resume()
  const source = new AudioBufferSourceNode(context, { buffer })
  const gain = new GainNode(context)
  source.connect(gain).connect(context.destination)
  source.start()
  voice = { source, gain, at: context.currentTime }
  started = performance.now()
  clearTimeout(stale)
  clearTimeout(idle)
  // A sound that a stopped audio clock still holds would play whenever a device appears.
  stale = setTimeout(() => {
    voice?.gain.disconnect()
    voice = null
  }, staleAfter)
  idle = setTimeout(suspend, idleAfter)
}

const soundOf = (san: string): Sound => /[+#]$/.test(san) ? 'check' : san.startsWith('O-O') ? 'castle' : san.includes('x') ? 'capture' : 'move'

export function playMove(san: string) {
  const buffer = buffers.get(soundOf(san))
  if (preferences.muted || !buffer) return
  clearTimeout(waiting)
  const wait = started + spacing - performance.now()
  if (wait > 0) waiting = setTimeout(start, wait, buffer)
  else start(buffer)
}

function showMute() {
  const label = preferences.muted ? 'Unmute sounds' : 'Mute sounds'
  $('mute').innerHTML = icon(preferences.muted ? 'muted' : 'sound')
  $('mute').title = label
  $('mute').setAttribute('aria-label', label)
}
$('mute').onclick = () => {
  remember({ muted: !preferences.muted })
  clearTimeout(waiting)
  endVoice()
  showMute()
}
showMute()
