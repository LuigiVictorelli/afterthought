import { localDate } from './practice'
import { go, onPage, page } from './pages.js'
import { $, button, count, icon, pause, preferences, remember } from './ui.js'

export const groups = {
  rapid: ['Rapid', 'clock'], blitz: ['Blitz', 'bolt'], bullet: ['Bullet', 'bullet'],
  classical: ['Classical', 'hourglass'], other: ['Other', 'mail']
}
const enginePath = 'stockfish-windows-x86-64-universal.exe'
const problems = {
  engine: ['Stockfish did not run', `Check that Stockfish 19’s ${enginePath} is beside Afterthought.exe, then try again. Your progress is saved.`],
  storage: ['Could not save your library', 'Check disk space and access, then try again.'],
  unavailable: ['Could not open your library', 'Check disk space and access, then try again. A library from a newer Afterthought needs that version.']
}

let library = null
let drill = null
let first = 0
let size = 0
let left = 0
let right = 0
let dragging = null
let started = null
let search = 0
let seeking = false
let exhausted = null
let sending = Promise.resolve()

function send(command) {
  sending = sending.catch(() => {}).then(() => window.practice.send(command))
  return sending
}

const monthIndex = month => Number(month.slice(0, 4)) * 12 + Number(month.slice(5)) - 1
const date = (index, day) => new Date(Date.UTC(Math.floor(index / 12), index % 12, day))
const monthFormat = new Intl.DateTimeFormat('en-US', { month: 'short', year: 'numeric', timeZone: 'UTC' })
const monthName = index => monthFormat.format(date(index, 1))
const firstDay = index => date(index, 1).toISOString().slice(0, 10)
const lastDay = index => date(index + 1, 0).toISOString().slice(0, 10)
const group = ({ speed }) => speed ?? 'other'
const everything = () => left === 0 && right === size
const available = () => Object.keys(groups).filter(name => library.buckets.some(bucket => group(bucket) === name))

const switchedOff = () => preferences.off ?? (available().some(name => name !== 'bullet') ? ['bullet'] : [])

function chosen() {
  const off = switchedOff()
  return available().filter(name => !off.includes(name))
}
function inRange({ month }) {
  if (!month) return everything()
  const index = monthIndex(month) - first
  return index >= left && index < right
}
function matching(rows) {
  const names = chosen()
  return rows.filter(row => names.includes(group(row)) && inRange(row))
}
const total = rows => rows.reduce((sum, { games }) => sum + games, 0)

function filter() {
  const dates = everything() ? {} : { from: firstDay(first + left), to: lastDay(first + right - 1) }
  return { ...dates, speeds: chosen() }
}

const selection = () => JSON.stringify([filter(), total(matching(library.buckets))])

function layOut() {
  const months = library.buckets.flatMap(({ month }) => month ? [monthIndex(month)] : [])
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
  const names = chosen()
  const totals = Array(size).fill(0)
  const shown = Array(size).fill(0)
  for (const bucket of library.buckets) {
    if (!bucket.month) continue
    const index = monthIndex(bucket.month) - first
    totals[index] += bucket.games
    if (names.includes(group(bucket))) shown[index] += bucket.games
  }
  const tallest = Math.max(1, ...totals)
  for (const [i, bar] of [...$('hist').children].entries()) {
    bar.style.height = 100 * shown[i] / tallest + '%'
    bar.classList.toggle('selected', i >= left && i < right)
    bar.dataset.tip = `${monthName(first + i)} · ${count(shown[i], 'game')}`
  }
  if (size) {
    $('dates').textContent = left === right - 1 ? monthName(first + left) : `${monthName(first + left)} – ${monthName(first + right - 1)}`
    $('chart').style.setProperty('--a', 100 * left / size + '%')
    $('chart').style.setProperty('--b', 100 * right / size + '%')
    for (const [id, min, max, now] of [['from', 0, right - 1, left], ['to', left, size - 1, right - 1]]) {
      const slider = $(id)
      slider.setAttribute('aria-valuemin', min)
      slider.setAttribute('aria-valuemax', max)
      slider.setAttribute('aria-valuenow', now)
      slider.setAttribute('aria-valuetext', monthName(first + now))
    }
  }
  for (const preset of $('presets').children) {
    const months = Number(preset.dataset.months) || size
    preset.hidden = preset.dataset.months === '12' && size === 12
    preset.setAttribute('aria-pressed', right === size && left === size - months)
  }
  for (const option of $('types').children) option.setAttribute('aria-pressed', names.includes(option.dataset.speed))

  const games = total(matching(library.buckets))
  const undated = total(library.buckets.filter(bucket => !bucket.month && names.includes(group(bucket))))
  const resumes = matching(library.drafts).length > 0
  $('count').textContent = count(games, 'game') + ' selected'
  $('hint').textContent = !names.length ? 'Choose at least one time control.'
    : !games ? 'Widen the dates or try another time control.'
    : resumes ? 'You have an unfinished calculation.'
    : undated && !everything() ? `All time also includes ${count(undated, 'undated game')}.`
    : 'Games come up in random order. Stop anytime.'
  $('practice').disabled = !games || seeking
  $('practice').firstChild.textContent = resumes ? 'Resume calculation ' : 'Start practice '
}

function showCard(id, blocked = false) {
  for (const card of ['filters', 'empty', 'session']) $(card).hidden = card !== id
  $('chooser').classList.toggle('ended', id === 'session' && !blocked)
}
function showTypes() {
  const names = available()
  if (names.join() === [...$('types').children].map(option => option.dataset.speed).join()) return
  $('types').replaceChildren()
  for (const name of names) {
    const [label, symbol] = groups[name]
    const option = button('types', '', () => {
      const selected = chosen()
      const on = names.filter(other => selected.includes(other) !== (other === name))
      const choices = on.length === names.length ? ['bullet'] : Object.keys(groups)
      remember({ off: choices.filter(other => !on.includes(other)) })
      render()
    })
    option.className = 'option'
    option.dataset.speed = name
    option.innerHTML = icon(symbol) + label + icon('check')
  }
}
function showFilters() {
  $('sample').hidden = !library.sample
  $('sample').textContent = { ready: 'Try the sample position', pending: 'Finish the sample analysis', review: 'Open the sample review' }[library.sample]
  $('clearProgress').hidden = !library.games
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
  if (!library?.done) return
  const { date, count: finished } = library.done
  $('completed').textContent = `${date === localDate() ? finished : 0} done today`
}
setInterval(showDone, 15000)
window.addEventListener('focus', showDone)

export async function refreshLibrary() {
  const reply = await send({ kind: 'facets' })
  if (reply.kind === 'unavailable' && page() !== 'choose') return
  library = reply
  showDone()
  if (dragging) return
  if (page() === 'choose' && $('session').hidden) return showFilters()
  if (library.kind !== 'facets') return
  layOut()
  if (page() !== 'choose' || !exhausted) return
  if (selection() === exhausted) return showExhausted()
  showFilters()
  $('chooserTitle').focus({ preventScroll: true })
}

function showSession({ label, title, note, progress, back = 'Choose games', next, action, blocked }) {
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
  if (progress) $('searchProgress').value = progress
  else $('searchProgress').removeAttribute('value')
  $('adjust').hidden = !!blocked
  $('adjust').lastChild.textContent = back
  $('sessionAction').hidden = !next
  $('sessionAction').firstChild.textContent = (next || '') + ' '
  $('sessionAction').onclick = action
}
function showProblem(kind) {
  const [title, note] = problems[kind]
  const blocked = kind === 'unavailable'
  started = null
  showSession({
    label: 'Not ready', title, note, blocked, next: 'Try again',
    action: blocked ? reopen : () => seek(false)
  })
}
function showSearching({ games, completed }) {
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
  const before = total(matching(library.buckets))
  do {
    left = Math.max(0, left - 6)
    right = Math.min(size, right + 6)
  } while (total(matching(library.buckets)) === before && !everything())
  saveRange()
  showFilters()
  $('practice').focus()
}
async function reopen() {
  $('session').hidden = true
  await refreshLibrary()
}

async function acceptPick(autostart) {
  $('app').inert = true
  let state
  try {
    state = await window.drill.send({ kind: 'accept' })
  } finally {
    $('app').inert = false
  }
  drill.open(state, autostart)
}

async function findNext(id, autostart, action) {
  if (library?.games && !preferences.off) remember({ off: switchedOff() })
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
    if (reply.kind === 'pick') return acceptPick(autostart && !waited)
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
      // Progress counts can scan the whole library, even for a narrow filter.
      const checkEarly = !waited && library.games <= 1000
      waited = true
      showSearching(reply)
      if (!checkEarly) {
        await pause(500)
        continue
      }
      const deadline = performance.now() + 500
      await pause(32)
      if (id !== search || performance.now() >= deadline) continue
      // A failed engine can release cached positions. Try the normal claim before showing the error.
      const status = await send({ kind: 'status' })
      if (status.state !== 'engine') await pause(Math.ceil(deadline - performance.now()))
    }
  }
}
export function cancelSeek() {
  search++
  seeking = false
}
export async function seek(autostart, action = 'next') {
  seeking = true
  $('practice').disabled = true
  try {
    await findNext(++search, autostart, action)
  } finally {
    seeking = false
  }
}

for (const preset of $('presets').children) preset.onclick = () => {
  right = size
  left = size - (Number(preset.dataset.months) || size)
  saveRange()
  render()
}
function moveHandle(id, value) {
  if (id === 'from') left = Math.max(0, Math.min(right - 1, value))
  else right = Math.min(size, Math.max(left + 1, value))
  saveRange()
  render()
}
function monthAt(e) {
  const box = $('plot').getBoundingClientRect()
  return Math.max(0, Math.min(size, (e.clientX - box.left) / box.width * size))
}
function hideTip() {
  $('tip').hidden = true
  $('hist').querySelector('.over')?.classList.remove('over')
}
$('chart').onpointerdown = e => {
  if (e.button !== 0 || !e.isPrimary || e.target.closest('#axis')) return
  e.preventDefault()
  const at = monthAt(e)
  const handle = e.target.closest('[role=slider]')
  dragging = handle?.id ?? (Math.abs(at - left) < Math.abs(at - right) ? 'from' : 'to')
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
  if (!e.target.closest('#plot')) return
  const bar = $('hist').children[Math.min(size - 1, Math.floor(at))]
  bar.classList.add('over')
  $('tip').textContent = bar.dataset.tip
  $('tip').style.left = Math.min(88, Math.max(12, 100 * at / size)) + '%'
  $('tip').hidden = false
}
$('chart').onpointerleave = hideTip
$('chart').onlostpointercapture = () => {
  if (dragging) $(dragging).classList.remove('moving')
  dragging = null
}
for (const id of ['from', 'to']) $(id).onkeydown = e => {
  const value = id === 'from' ? left : right
  const next = {
    ArrowRight: value + 1, ArrowUp: value + 1, ArrowLeft: value - 1, ArrowDown: value - 1,
    Home: 0, End: size, PageUp: value + 6, PageDown: value - 6
  }[e.key]
  if (next === undefined) return
  e.preventDefault()
  moveHandle(id, next)
}

$('practice').onclick = () => seek(false)
$('adjust').onclick = () => {
  cancelSeek()
  if ($('adjust').lastChild.textContent === 'Stop') send({ kind: 'stop' })
  showFilters()
  $('chooserTitle').focus({ preventScroll: true })
}
$('sample').onclick = async () => drill.open(await window.drill.send({ kind: 'sample' }), false)
$('unanalyzed').onclick = async () => {
  const id = ++search
  const reply = await send({ kind: 'unanalyzed' })
  if (id !== search) return
  if (reply.kind === 'pick') await acceptPick(false)
  else refreshLibrary()
}

$('clearProgress').onclick = () => {
  $('clearError').hidden = true
  $('clearDialog').showModal()
}
$('cancelClear').onclick = () => $('clearDialog').close()

export function connectChooser(actions) {
  drill = actions
}
$('confirmClear').onclick = async () => {
  $('confirmClear').disabled = true
  const reply = await send({ kind: 'clear' })
  $('confirmClear').disabled = false
  $('clearError').hidden = reply.kind === 'facets'
  if (reply.kind !== 'facets') return
  $('clearDialog').close()
  started = null
  drill.cleared()
  await refreshLibrary()
}

onPage('choose', {
  enter() {
    showCard(library?.games ? 'filters' : null)
    $('chooser').scrollTop = 0
    $('chooserTitle').focus({ preventScroll: true })
    refreshLibrary()
  },
  leave: cancelSeek
})
