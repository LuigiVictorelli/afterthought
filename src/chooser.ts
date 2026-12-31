import type { Asking, Library, LibraryReply, State } from './bridge'
import { localDate, type Facets, type Filter, type PracticeRequest, type PracticeStatus, type SpeedGroup } from './practice'
import { setLock } from './lock'
import { go, onPage, page } from './pages'
import { $, button, buttonsIn, count, icon, pause, preferences, remember, setLabel, under, type Icon } from './ui'

export const groups: Record<SpeedGroup, [name: string, symbol: Icon]> = {
  rapid: ['Rapid', 'clock'], blitz: ['Blitz', 'bolt'], bullet: ['Bullet', 'bullet'],
  classical: ['Classical', 'hourglass'], other: ['Other', 'mail']
}
const groupNames = ['rapid', 'blitz', 'bullet', 'classical', 'other'] as const satisfies SpeedGroup[]
const enginePath = 'stockfish-windows-x86-64-universal.exe'
const problems: Record<'engine' | 'storage' | 'unavailable', [title: string, note: string]> = {
  engine: ['Stockfish did not run', `Check that Stockfish 19’s ${enginePath} is beside Afterthought.exe, then try again. Your progress is saved.`],
  storage: ['Could not save your library', 'Check disk space and access, then try again.'],
  unavailable: ['Could not open your library', 'Check disk space and access, then try again. A library from a newer Afterthought needs that version.']
}

let library: Library | null = null
let drill: {
  settled: () => Promise<unknown>
  open: (state: State, autostart: boolean) => void
  cleared: () => void
}
let first = 0
let size = 0
let left = 0
let right = 0
let dragging: 'from' | 'to' | null = null
let missedRefresh = false
let started: string | null = null
let search = 0
let seeking = false
let exhausted: string | null = null
let sending: Promise<unknown> = Promise.resolve()

function send<Kind extends PracticeRequest['kind']>(command: Asking<PracticeRequest, Kind>): Promise<LibraryReply<Kind>> {
  const reply = sending.catch(() => {}).then(() => window.practice.send(command))
  sending = reply
  return reply
}
function facets() {
  if (library?.kind !== 'facets') throw Error('The library is not open')
  return library
}

const monthIndex = (month: string) => Number(month.slice(0, 4)) * 12 + Number(month.slice(5)) - 1
const date = (index: number, day: number) => new Date(Date.UTC(Math.floor(index / 12), index % 12, day))
const monthFormat = new Intl.DateTimeFormat('en-US', { month: 'short', year: 'numeric', timeZone: 'UTC' })
const monthName = (index: number) => monthFormat.format(date(index, 1))
const firstDay = (index: number) => date(index, 1).toISOString().slice(0, 10)
const lastDay = (index: number) => date(index + 1, 0).toISOString().slice(0, 10)
type Bucket = Facets['drafts'][number]
const group = ({ speed }: Bucket): SpeedGroup => speed ?? 'other'
const everything = () => left === 0 && right === size
const available = () => groupNames.filter(name => facets().buckets.some(bucket => group(bucket) === name))

const switchedOff = () => preferences.off ?? (available().some(name => name !== 'bullet') ? ['bullet'] : [])

function chosen() {
  const off = switchedOff()
  return available().filter(name => !off.includes(name))
}
function inRange({ month }: Bucket) {
  if (!month) return everything()
  const index = monthIndex(month) - first
  return index >= left && index < right
}
function matching<Row extends Bucket>(rows: Row[]) {
  const names = chosen()
  return rows.filter(row => names.includes(group(row)) && inRange(row))
}
const total = (rows: { games: number }[]) => rows.reduce((sum, { games }) => sum + games, 0)

function filter(): Filter {
  const dates = everything() ? {} : { from: firstDay(first + left), to: lastDay(first + right - 1) }
  return { ...dates, speeds: chosen() }
}

const selection = () => JSON.stringify([filter(), total(matching(facets().buckets))])

function layOut() {
  const months = facets().buckets.flatMap(({ month }) => month ? [monthIndex(month)] : [])
  $('datebar').hidden = $('chart').hidden = !months.length
  if (!months.length) {
    first = size = left = right = 0
    return
  }
  const last = Math.max(...months)
  first = Math.min(Math.min(...months), last - 11)
  size = last - first + 1
  const { range = { months: 6 } } = preferences
  right = range.to ? Math.min(size, Math.max(1, monthIndex(range.to) - first + 1)) : size
  left = range.from ? Math.max(0, monthIndex(range.from) - first) : range.months ? Math.max(0, size - range.months) : 0
  left = Math.min(left, right - 1)

  $('hist').replaceChildren(...Array.from({ length: size }, () => document.createElement('i')))
  $('hist').style.gap = size > 180 ? '0' : size > 72 ? '1px' : ''
  const step = [2, 3, 6, 12, 24, 36, 60, 120, 240, 600].find(step => size / step <= 7) ?? size
  const ticks = Array.from({ length: Math.ceil(size / step) }, (_, i) => i * step).filter(i => size - i > step * .6)
  $('axis').replaceChildren(...[...ticks, size].map(index => {
    const label = Object.assign(document.createElement('span'), { textContent: monthName(first + Math.min(index, size - 1)) })
    label.style.left = 100 * index / size + '%'
    return label
  }))
}

function saveRange() {
  const to = right < size ? lastDay(first + right - 1).slice(0, 7) : undefined
  remember({ range: to ? { from: firstDay(first + left).slice(0, 7), to } : { months: left > 0 ? size - left : undefined } })
}

function render() {
  const { buckets, drafts } = facets()
  const names = chosen()
  const totals = Array<number>(size).fill(0)
  const shown = Array<number>(size).fill(0)
  const add = (counts: number[], index: number, games: number) => { counts[index] = (counts[index] ?? 0) + games }
  for (const bucket of buckets) {
    if (!bucket.month) continue
    const index = monthIndex(bucket.month) - first
    add(totals, index, bucket.games)
    if (names.includes(group(bucket))) add(shown, index, bucket.games)
  }
  const tallest = Math.max(1, ...totals)
  for (const [i, bar] of [...$('hist').querySelectorAll('i')].entries()) {
    const games = shown[i] ?? 0
    bar.style.height = 100 * games / tallest + '%'
    bar.classList.toggle('selected', i >= left && i < right)
    bar.dataset.tip = `${monthName(first + i)} · ${count(games, 'game')}`
  }
  if (size) {
    $('dates').textContent = left === right - 1 ? monthName(first + left) : `${monthName(first + left)} – ${monthName(first + right - 1)}`
    $('chart').style.setProperty('--a', 100 * left / size + '%')
    $('chart').style.setProperty('--b', 100 * right / size + '%')
    for (const [id, min, max, now] of [['from', 0, right - 1, left], ['to', left, size - 1, right - 1]] as const) {
      const slider = $(id)
      slider.setAttribute('aria-valuemin', String(min))
      slider.setAttribute('aria-valuemax', String(max))
      slider.setAttribute('aria-valuenow', String(now))
      slider.setAttribute('aria-valuetext', monthName(first + now))
    }
  }
  for (const preset of buttonsIn('presets')) {
    const months = Number(preset.dataset.months) || size
    preset.hidden = preset.dataset.months === '12' && size === 12
    preset.setAttribute('aria-pressed', String(right === size && left === size - months))
  }
  for (const option of buttonsIn('types')) option.setAttribute('aria-pressed', String(names.some(name => name === option.dataset.speed)))

  const games = total(matching(buckets))
  const undated = total(buckets.filter(bucket => !bucket.month && names.includes(group(bucket))))
  const resumes = matching(drafts).length > 0
  $('count').textContent = count(games, 'game') + ' selected'
  $('hint').textContent = !names.length ? 'Choose at least one time control.'
    : !games ? 'Widen the dates or try another time control.'
    : resumes ? 'You have an unfinished calculation.'
    : undated && !everything() ? `All time also includes ${count(undated, 'undated game')}.`
    : 'Games come up in random order. Stop anytime.'
  $('practice', HTMLButtonElement).disabled = !games || seeking
  setLabel('practice', resumes ? 'Resume calculation ' : 'Start practice ', 'first')
}

function showCard(id: 'filters' | 'empty' | 'session' | null, blocked = false) {
  for (const card of ['filters', 'empty', 'session']) $(card).hidden = card !== id
  $('chooser').classList.toggle('ended', id === 'session' && !blocked)
}
function showTypes() {
  const names = available()
  if (names.join() === buttonsIn('types').map(option => option.dataset.speed).join()) return
  $('types').replaceChildren()
  for (const name of names) {
    const [label, symbol] = groups[name]
    const option = button('types', '', () => {
      const selected = chosen()
      const on = names.filter(other => selected.includes(other) !== (other === name))
      const choices = on.length === names.length ? ['bullet'] as const : groupNames
      remember({ off: choices.filter(other => !on.includes(other)) })
      render()
    })
    option.className = 'option'
    option.dataset.speed = name
    option.innerHTML = icon(symbol) + label + icon('check')
  }
}
const sampleLabels = { ready: 'Try the sample position', pending: 'Finish the sample analysis', review: 'Open the sample review' }
function showFilters() {
  if (!library) return
  const { sample } = library
  $('sample').hidden = !sample
  $('sample').textContent = sample && sampleLabels[sample]
  $('clearProgress').hidden = library.kind === 'unavailable' || !library.games
  if (library.kind === 'unavailable') return showProblem('unavailable')
  $('gamesTotal').textContent = count(library.games, 'game')
  $('unanalyzed').hidden = !library.unanalyzed
  $('unanalyzed').textContent = `Analyze ${count(library.unanalyzed, 'saved comparison')}`
  showCard(library.games ? 'filters' : 'empty')
  if (!library.games) return
  showTypes()
  layOut()
  render()
}

function showDone() {
  if (library?.kind !== 'facets') return
  const { date, count: finished } = library.done
  $('completed').textContent = `${date === localDate() ? finished : 0} done today`
}
setInterval(showDone, 15000)
window.addEventListener('focus', showDone)

export async function refreshLibrary() {
  const reply = await send({ kind: 'facets' })
  if (reply.kind === 'unavailable' && page() !== 'choose') return
  if (dragging) {
    missedRefresh = true
    return
  }
  library = reply
  showDone()
  if (page() === 'choose' && $('session').hidden) return showFilters()
  if (library.kind !== 'facets') return
  layOut()
  if (page() !== 'choose' || !exhausted) return
  if (selection() === exhausted) return showExhausted()
  showFilters()
  $('chooserTitle').focus({ preventScroll: true })
}

type Session = {
  label: string; title: string; note: string; progress?: number
  back?: string; next?: string | false; action?: () => unknown; blocked?: boolean
}
function showSession({ label, title, note, progress, back = 'Choose games', next, action, blocked = false }: Session) {
  if (page() !== 'choose') go('choose')
  showCard('session', blocked)
  exhausted = null
  $('sessionLabel').textContent = label
  if ($('sessionTitle').textContent !== title) {
    $('sessionTitle').textContent = title
    $('sessionTitle').focus({ preventScroll: true })
  }
  $('sessionNote').textContent = note
  $('searchProgress').hidden = progress === undefined
  if (progress) $('searchProgress', HTMLProgressElement).value = progress
  else $('searchProgress').removeAttribute('value')
  $('adjust').hidden = blocked
  setLabel('adjust', back)
  $('sessionAction').hidden = !next
  setLabel('sessionAction', (next || '') + ' ', 'first')
  $('sessionAction').onclick = action ?? null
}
function showProblem(kind: keyof typeof problems) {
  const [title, note] = problems[kind]
  const blocked = kind === 'unavailable'
  started = null
  showSession({
    label: 'Not ready', title, note, blocked, next: 'Try again',
    action: blocked ? reopen : () => seek(false)
  })
}
function showSearching({ games, completed }: PracticeStatus) {
  showSession({
    label: 'Checking games', title: 'Looking for your next decision', back: 'Stop',
    note: `${completed.toLocaleString('en-US')} of ${count(games, 'game')} checked. Practice starts as soon as a position is ready.`,
    progress: completed / games || 0
  })
}
function showExhausted() {
  const canWiden = !everything()
  const missing = available().length > chosen().length
  showSession({
    label: $('completed').textContent, title: 'No more mistakes',
    note: 'You’ve finished the mistakes in this selection. '
      + 'Practice mixes in well-played moves, so some may remain. '
      + (canWiden ? 'Widen the dates to find more games.' : missing ? 'Try another time control.'
        : 'Import more games to continue.'),
    next: canWiden && 'Widen dates', action: widen
  })
  exhausted = selection()
}
function widen() {
  const before = total(matching(facets().buckets))
  do {
    left = Math.max(0, left - 6)
    right = Math.min(size, right + 6)
  } while (total(matching(facets().buckets)) === before && !everything())
  saveRange()
  showFilters()
  $('practice').focus()
}
async function reopen() {
  $('session').hidden = true
  await refreshLibrary()
}

async function openPosition(kind: 'accept' | 'sample', autostart: boolean) {
  cancelSeek()
  setLock('opening', true)
  let state: State
  try {
    state = await window.drill.send({ kind })
  } finally {
    setLock('opening', false)
  }
  drill.open(state, autostart)
}

async function findNext(id: number, autostart: boolean, action: 'next' | 'replay') {
  if (library?.kind === 'facets' && library.games && !preferences.off) remember({ off: switchedOff() })
  await drill.settled()
  if (id !== search) return
  await refreshLibrary()
  let waited = false
  while (id === search) {
    if (library?.kind !== 'facets') return showProblem('unavailable')
    if (!chosen().length) return go('choose')
    const current = selection()
    const wanted = JSON.stringify(filter())
    if (started !== wanted) {
      await send({ kind: 'start', filter: filter() })
      started = wanted
    }
    if (id !== search) return
    const reply = await send({ kind: action })
    if (id !== search) return
    if (reply.kind === 'pick') return openPosition('accept', autostart && !waited)
    if (reply.kind === 'unavailable') return showProblem('unavailable')
    if (reply.state === 'deferred') return showSession({
      label: 'Position saved for later', title: 'No other positions in this selection',
      note: 'Try another time control or date range, or play the same position again with a fresh clock.',
      next: 'Play again', action: () => seek(false, 'replay')
    })
    if (reply.state === 'done') {
      if (selection() !== current) continue
      return showExhausted()
    }
    if (reply.state === 'idle' || reply.state === 'stopped') started = null
    else if (reply.state !== 'scanning') return showProblem(reply.state)
    else {
      showSearching(reply)
      await pause(waited || library.games > 1000 ? 500 : 32)
      waited = true
    }
  }
}
export function cancelSeek() {
  search++
  seeking = false
}
export async function seek(autostart: boolean, action: 'next' | 'replay' = 'next') {
  seeking = true
  $('practice', HTMLButtonElement).disabled = true
  try {
    await findNext(++search, autostart, action)
  } finally {
    seeking = false
  }
}

for (const preset of buttonsIn('presets')) preset.onclick = () => {
  right = size
  left = size - (Number(preset.dataset.months) || size)
  saveRange()
  render()
}
function moveHandle(id: 'from' | 'to', value: number) {
  if (id === 'from') left = Math.max(0, Math.min(right - 1, value))
  else right = Math.min(size, Math.max(left + 1, value))
  saveRange()
  render()
}
function monthAt(e: PointerEvent) {
  const box = $('plot').getBoundingClientRect()
  return Math.max(0, Math.min(size, (e.clientX - box.left) / box.width * size))
}
function hideTip() {
  $('tip').hidden = true
  $('hist').querySelector('.over')?.classList.remove('over')
}
$('chart').onpointerdown = e => {
  if (e.button !== 0 || !e.isPrimary || under(e, '#axis')) return
  e.preventDefault()
  const at = monthAt(e)
  const handle = under(e, '[role=slider]')
  dragging = handle ? (handle.id === 'from' ? 'from' : 'to') : (Math.abs(at - left) < Math.abs(at - right) ? 'from' : 'to')
  $(dragging).classList.add('moving')
  $(dragging).focus({ preventScroll: true })
  $('chart').setPointerCapture(e.pointerId)
  hideTip()
  if (!handle) moveHandle(dragging, dragging === 'from' ? Math.floor(at) : Math.ceil(at))
}
$('chart').onpointermove = e => {
  const at = monthAt(e)
  if (dragging) return moveHandle(dragging, Math.round(at))
  hideTip()
  if (!under(e, '#plot')) return
  const bar = $('hist').querySelectorAll('i')[Math.min(size - 1, Math.floor(at))]
  if (!bar) return
  bar.classList.add('over')
  $('tip').textContent = bar.dataset.tip ?? ''
  $('tip').style.left = Math.min(88, Math.max(12, 100 * at / size)) + '%'
  $('tip').hidden = false
}
$('chart').onpointerleave = hideTip
$('chart').onlostpointercapture = () => {
  if (dragging) $(dragging).classList.remove('moving')
  dragging = null
  if (!missedRefresh) return
  missedRefresh = false
  void refreshLibrary()
}
for (const id of ['from', 'to'] as const) $(id).onkeydown = e => {
  const value = id === 'from' ? left : right
  const targets: Record<string, number> = {
    ArrowRight: value + 1, ArrowUp: value + 1, ArrowLeft: value - 1, ArrowDown: value - 1,
    Home: 0, End: size, PageUp: value + 6, PageDown: value - 6
  }
  const next = targets[e.key]
  if (next === undefined) return
  e.preventDefault()
  moveHandle(id, next)
}

$('practice').onclick = () => seek(false)
$('adjust').onclick = () => {
  cancelSeek()
  if ($('adjust').lastChild?.textContent === 'Stop') void send({ kind: 'stop' })
  showFilters()
  $('chooserTitle').focus({ preventScroll: true })
}
$('sample').onclick = () => openPosition('sample', false)
$('unanalyzed').onclick = async () => {
  const id = ++search
  const reply = await send({ kind: 'unanalyzed' })
  if (id !== search) return
  if (reply.kind === 'pick') await openPosition('accept', false)
  else void refreshLibrary()
}

$('clearProgress').onclick = () => {
  $('clearError').hidden = true
  $('clearDialog', HTMLDialogElement).showModal()
}
$('cancelClear').onclick = () => $('clearDialog', HTMLDialogElement).close()

export function connectChooser(actions: typeof drill) {
  drill = actions
}
$('confirmClear').onclick = async () => {
  $('confirmClear', HTMLButtonElement).disabled = true
  const reply = await send({ kind: 'clear' })
  $('confirmClear', HTMLButtonElement).disabled = false
  $('clearError').hidden = reply.kind === 'facets'
  if (reply.kind !== 'facets') return
  $('clearDialog', HTMLDialogElement).close()
  started = null
  drill.cleared()
  await refreshLibrary()
}

onPage('choose', {
  enter() {
    showCard(library?.kind === 'facets' && library.games ? 'filters' : null)
    $('chooser').scrollTop = 0
    $('chooserTitle').focus({ preventScroll: true })
    void refreshLibrary()
  },
  leave: cancelSeek
})
