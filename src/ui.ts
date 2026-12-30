import type { SpeedGroup } from './practice'

// A wrong selector or kind of element throws here. `find` is for elements that come and go.
export function one<T extends Element>(selector: string, kind: new () => T): T {
  const el = document.querySelector(selector)
  if (!(el instanceof kind)) throw Error(`${selector} is not on the page as ${kind.name}`)
  return el
}
export function $(id: string): HTMLElement
export function $<T extends Element>(id: string, kind: new () => T): T
export function $(id: string, kind: new () => Element = HTMLElement) {
  return one('#' + id, kind)
}
export const find = (id: string) => document.getElementById(id)
export const under = ({ target }: Event, selector: string) => target instanceof Element ? target.closest(selector) : null
export const buttonsIn = (parent: string) => [...$(parent).querySelectorAll('button')]

const icons = {
  library: '<rect x="3" y="4" width="18" height="17" rx="2"/><path d="M3 10h18M8 2v4M16 2v4M8 14h2M14 14h2M8 17h2"/>',
  left: '<rect x="2.5" y="4" width="19" height="16" rx="2"/><path d="M9 4v16"/>',
  right: '<rect x="2.5" y="4" width="19" height="16" rx="2"/><path d="M15 4v16"/>',
  bolt: '<path d="M14 2 4 14h7l-1 8 10-12h-7z"/>',
  bullet: '<path d="m6 15 9-9q3-3 6-3 0 3-3 6l-9 9zM10 11l3 3M3 17l4 4M3 12l3-3M12 21l3-3"/>',
  hourglass: '<path d="M6 3h12M6 21h12M7 3v3q0 3 5 6 5-3 5-6V3M7 21v-3q0-3 5-6 5 3 5 6v3"/>',
  mail: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="m3 7 9 7 9-7"/>',
  calc: '<path d="M5 20v-8m7 8V4m7 16V9M2 12h6m1-8h6m1 5h6"/>',
  compare: '<path d="M3 7h17l-4-4M21 17H4l4 4"/>',
  arrow: '<path d="M4 12h16m-6-6 6 6-6 6"/>',
  undo: '<path d="M3.5 11a8.5 8.5 0 1 1 2 7M3 5v6h6"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  chevron: '<path d="m6 9 6 6 6-6"/>',
  check: '<path d="m5 12 4 4 10-10"/>',
  hidden: '<path d="M2 8q10 12 20 0M5.5 11.5l-3 3.4M10 14l-1 4m5-4 1 4m3.5-6.5 3 3.4"/>',
  play: '<path d="m7 4 12 8-12 8z"/>',
  pause: '<path d="M8 5v14M16 5v14" stroke-width="3"/>',
  prev: '<path d="m15 5-7 7 7 7"/>',
  step: '<path d="m9 5 7 7-7 7"/>',
  import: '<path d="M12 3v12m-5-5 5 5 5-5M4 20h16"/>',
  back: '<path d="M20 12H4m6-6-6 6 6 6"/>',
  first: '<path d="m18 5-7 7 7 7M6 5v14"/>',
  last: '<path d="m6 5 7 7-7 7M18 5v14"/>',
  flag: '<path d="M6 21V4h12l-3 4.5 3 4.5H6"/>',
  search: '<circle cx="10.5" cy="10.5" r="6.5"/><path d="m15.5 15.5 5 5"/>',
  sound: '<path d="M3 9.5v5h4l5 4.5V5L7 9.5zM15.5 9a4.2 4.2 0 0 1 0 6M18.3 6.3a8 8 0 0 1 0 11.4"/>',
  muted: '<path d="M3 9.5v5h4l5 4.5V5L7 9.5zM16 9.5l5 5m0-5-5 5"/>'
}
export type Icon = keyof typeof icons
export const icon = (name: Icon) => `<svg class="icon" viewBox="0 0 24 24" aria-hidden="true">${icons[name]}</svg>`
const isIcon = (name: string | undefined): name is Icon => name !== undefined && name in icons
for (const slot of document.querySelectorAll<HTMLElement>('[data-icon]')) {
  const { icon: name } = slot.dataset
  if (!isIcon(name)) throw Error(`No icon named ${name}`)
  slot.outerHTML = icon(name)
}

export function button(parent: string, caption: string, onclick: () => unknown) {
  const el = Object.assign(document.createElement('button'), { type: 'button' as const, textContent: caption, onclick })
  $(parent).append(el)
  return el
}
// Some buttons hold an icon before or after their text.
export function setLabel(id: string, text: string, place: 'first' | 'last' = 'last') {
  const node = place === 'last' ? $(id).lastChild : $(id).firstChild
  if (node) node.textContent = text
}
export function select(parent: string, chosen: Element | undefined) {
  for (const el of $(parent).children) el.setAttribute('aria-pressed', String(el === chosen))
}
export const count = (n: number, noun: string) => n.toLocaleString('en-US') + ' ' + noun + (n === 1 ? '' : 's')
export const sideName = (side: 'w' | 'b') => side === 'w' ? 'White' : 'Black'
export function moveNumber(fen: string, index: number) {
  const [, side, , , , first] = fen.split(' ')
  const half = index + (side === 'b' ? 1 : 0)
  return Number(first) + Math.floor(half / 2) + (half % 2 ? '...' : '.')
}
// Black's moves carry a number only at the start of a line.
export function shownNumber(fen: string, index: number) {
  const number = moveNumber(fen, index)
  return index && number.endsWith('...') ? '' : number
}
export type Timer = ReturnType<typeof setTimeout> | undefined
export const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

const online = new Map<string, string>()
export function showOnline(feature: string, label: string | null) {
  if (label) online.set(feature, label)
  else online.delete(feature)
  const [text = 'Offline'] = online.values()
  $('offline').classList.toggle('busy', online.size > 0)
  if ($('offline').textContent !== text) $('offline').textContent = text
}

const key = 'afterthought.preferences'
type Preferences = {
  seconds: number
  theme: string
  muted: boolean
  off?: SpeedGroup[]
  range?: { from?: string; to?: string; months?: number | undefined }
}
export const preferences: Preferences = { seconds: 8, theme: 'Sage', muted: false }
try {
  Object.assign(preferences, JSON.parse(localStorage.getItem(key) ?? 'null'))
} catch {}
export function remember(changes: Partial<Preferences>) {
  Object.assign(preferences, changes)
  try { localStorage.setItem(key, JSON.stringify(preferences)) } catch {}
}
