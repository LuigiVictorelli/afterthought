import { cancelSeek, refreshLibrary } from './chooser.js'
import { parsePlayer } from './import'
import { go, onPage, page } from './pages.js'
import { $, count, showOnline } from './ui.js'

const sites = { chesscom: 'Chess.com', lichess: 'Lichess' }
const notes = {
  chesscom: 'Contacts Chess.com only while this import runs. Sends the username and the app’s name and version.',
  lichess: 'Contacts Lichess only while this import runs. Sends the username and the app’s name and version.',
  pgn: 'Enter your name exactly as the files spell it. Games without it are skipped. Your name and files stay on this PC.'
}
const titles = {
  running: 'Importing…', interrupted: 'Import stopped', partial: 'Import incomplete', done: 'Import complete'
}
const reasons = {
  duplicate: 'Already in your library',
  idConflict: 'Same game ID, different players, moves or result',
  noPlayer: 'Your name is not on either side',
  playerConflict: 'Conflicting player names',
  resultConflict: 'Conflicting results',
  variant: 'Chess variants',
  customStart: 'Custom starting positions',
  unfinished: 'Unfinished or aborted',
  noMoves: 'No moves played',
  cutOff: 'Moves end without a result',
  illegal: 'Illegal moves',
  oversized: 'Too large to read',
  unreadable: 'Unreadable'
}
const failures = {
  notFound: 'Not found',
  rateLimited: 'Too many requests',
  network: 'Connection lost or timed out',
  badResponse: 'Unexpected response',
  truncated: 'Ended mid-game',
  file: 'Could not read the file',
  share: 'Use a local drive. Copy network share files first',
  storage: 'Could not save. Check disk space',
  pending: 'Not finished'
}
const number = value => value.toLocaleString('en-US')
const clock = time => new Date(time).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })

// Rewriting unchanged text would make a screen reader repeat it on every poll.
function write(id, text) {
  if ($(id).textContent !== text) $(id).textContent = text
}
function entry(term, detail) {
  const row = document.createElement('div')
  row.append(Object.assign(document.createElement('dt'), { textContent: term }),
    Object.assign(document.createElement('dd'), { textContent: detail }))
  return row
}

function explain({ source, state, units, imported, skipped, waitUntil }, found) {
  const site = sites[source.kind]
  const paused = waitUntil > Date.now()
  if (state === 'running') return paused
    ? `${site} asked for a pause. The import continues after ${clock(waitUntil)}.`
    : 'Games are saved as they are read. You can keep playing.'
  const rescan = 'Retry checks everything again and skips games you already have.'
  if (state === 'interrupted') return 'The games added so far are saved. ' + rescan
  if (state === 'partial') {
    if (paused) return `${site} asked for a pause. Retry after ${clock(waitUntil)}.`
    if (site && units[0]?.state === 'notFound') return `${site} has no player named ${source.username}. Check the spelling.`
    return 'Some games may be missing. ' + rescan
  }
  if (!found) return 'No games were found.'
  if (source.kind === 'pgn' && !imported && skipped.noPlayer && !skipped.duplicate) {
    return 'No eligible games matched your name. Check the White and Black tags in your files.'
  }
  return imported ? `Added ${count(imported, 'game')} to your library.` : 'There was nothing new to add.'
}

function showProgress({ source, state, progress }) {
  $('progress').hidden = state !== 'running'
  if (progress?.total) {
    $('importProgress').value = progress.done / progress.total
    $('progressText').textContent = source.kind === 'pgn'
      ? Math.floor(100 * progress.done / progress.total) + '%'
      : `${number(progress.done)} of ${number(progress.total)} months`
  } else {
    $('importProgress').removeAttribute('value')
    $('progressText').textContent = ''
  }
}

function showRun(run) {
  const { source, state, units, imported, skipped } = run
  const missed = Object.values(skipped).reduce((sum, count) => sum + count, 0)
  const running = state === 'running'
  write('latestSource', `${sites[source.kind] ?? 'PGN files'} · ${source.username ?? source.player}`)
  write('latestTitle', titles[state])
  write('latestNote', explain(run, imported + missed))
  showProgress(run)
  for (const [id, count] of Object.entries({ found: imported + missed, added: imported, skipped: missed })) {
    $(id).textContent = number(count)
  }
  $('reasons').replaceChildren(...Object.entries(reasons)
    .filter(([reason]) => skipped[reason]).map(([reason, label]) => entry(label, number(skipped[reason]))))
  $('skippedBlock').hidden = !missed
  const problems = Object.entries(failures).flatMap(([failure, label]) => {
    const labels = units.filter(unit => unit.state === failure).map(unit => unit.label)
    if (!labels.length || (running && failure === 'pending')) return []
    const more = labels.length > 4 ? ` and ${number(labels.length - 3)} more` : ''
    return entry(label, labels.slice(0, more ? 3 : 4).join(', ') + more)
  })
  $('problems').replaceChildren(...problems)
  $('problemsBlock').hidden = !problems.length
  $('stopImport').hidden = !running
  $('stopImport').disabled = false
  $('retryImport').hidden = running || state === 'done'
}

let prefilled = false
let saved = ''
function show(status) {
  const known = status.kind === 'library'
  const run = known ? status.run : null
  const running = run?.state === 'running'
  $('importError').hidden = known
  $('startImport').disabled = running
  showOnline('import', running && 'Importing')
  $('latest').hidden = !run
  if (!known) return
  $('libraryCount').textContent = count(status.games, 'game')
  const seen = `${status.games} ${run?.state}`
  if (seen !== saved && page() === 'choose') refreshLibrary()
  saved = seen
  if (run) showRun(run)
  if (run && !prefilled) {
    $('importForm').elements.source.value = run.source.kind
    $('username').value = run.source.username ?? ''
    $('player').value = run.source.player ?? ''
    checkPlayer()
    showSource()
  }
  prefilled = true
}

const pollInterval = 400
let poll = 0
async function send(request, nextPollAt) {
  const status = await window.imports.send(request)
  clearTimeout(poll)
  show(status)
  if (status.run?.state !== 'running') return

  // Small files often finish before the first regular poll. Keep its deadline for larger files.
  if (status.run.source.kind === 'pgn' && (request.kind === 'start' || request.kind === 'retry')) {
    const deadline = performance.now() + pollInterval
    poll = setTimeout(() => send({ kind: 'status' }, deadline), 80)
  } else {
    const delay = nextPollAt === undefined ? pollInterval : nextPollAt - performance.now()
    poll = setTimeout(() => send({ kind: 'status' }), delay)
  }
}

function showSource() {
  const { value } = $('importForm').elements.source
  const online = value !== 'pgn'
  $('account').hidden = $('username').disabled = !online
  $('identity').hidden = $('player').disabled = online
  $('usernameLabel').textContent = (sites[value] ?? '') + ' username'
  $('sourceNote').textContent = notes[value]
  $('startImport').textContent = online ? 'Start import' : 'Choose PGN files…'
}

function checkPlayer() {
  $('player').setCustomValidity(parsePlayer($('player').value) ? '' : 'Enter your name as it appears in the White or Black tag.')
}

let origin = 'choose'
onPage('imports', {
  enter() {
    $('closeImports').lastChild.textContent = origin === 'choose' ? 'Choose games' : 'Back to drill'
    $('importsTitle').focus()
    send({ kind: 'status' })
  }
})
function leave() {
  go(origin)
  $('openImports').focus()
}
$('openImports').onclick = $('firstImport').onclick = () => {
  if (page() === 'imports') return leave()
  origin = page()
  cancelSeek()
  go('imports')
}
$('closeImports').onclick = leave
$('sources').onchange = showSource
$('username').onchange = $('player').onchange = ({ target }) => { target.value = target.value.trim() }
$('player').oninput = checkPlayer
$('importForm').onsubmit = async event => {
  event.preventDefault()
  const { value: kind } = $('importForm').elements.source
  $('startImport').disabled = true
  await send({ kind: 'start', source: kind === 'pgn' ? { kind, player: $('player').value } : { kind, username: $('username').value } })
}
$('stopImport').onclick = ({ detail }) => {
  if (detail > 1) return
  $('stopImport').disabled = true
  send({ kind: 'stop' })
}
$('retryImport').onclick = ({ detail }) => {
  if (detail > 1) return
  send({ kind: 'retry' })
}
checkPlayer()
showSource()
