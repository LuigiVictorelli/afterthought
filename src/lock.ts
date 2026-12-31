import { under } from './ui'

// A captured pointer still reaches an inert element, and keys then reach the document. So while a lock is on,
// no input reaches any handler outside the parts listed here, and handlers need no check of their own.
// `opening` locks the whole page and `waiting` locks the drill.
const usable = { opening: '#mute', waiting: '#mute, #chooser, #imports, #clearDialog' }
type Lock = keyof typeof usable

const locks = new Set<Lock>()
let press: { id: number; path: EventTarget[] } | null = null

export function setLock(name: Lock, on: boolean) {
  document.body.classList.toggle(name, on)
  if (!on) return void locks.delete(name)
  locks.add(name)
  // Letting go also ends a drag for good, so it cannot go on after the lock.
  for (const el of press?.path ?? []) {
    if (press && el instanceof Element && el.hasPointerCapture(press.id)) el.releasePointerCapture(press.id)
  }
}

for (const type of ['keydown', 'keyup', 'pointerdown', 'pointermove', 'pointerup', 'click'] as const) {
  window.addEventListener(type, e => {
    if ([...locks].some(name => !under(e, usable[name]))) e.stopImmediatePropagation()
    else if (e instanceof PointerEvent && e.type === 'pointerdown' && e.isPrimary) press = { id: e.pointerId, path: e.composedPath() }
  }, true)
}
