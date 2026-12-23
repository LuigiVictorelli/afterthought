const $ = id => document.getElementById(id)
const sites = { chesscom: 'Chess.com', lichess: 'Lichess' }
const notes = {
  chesscom: 'Contacts Chess.com only while this import runs, and sends only the username.',
  lichess: 'Contacts Lichess only while this import runs, and sends only the username.',
  pgn: 'Reads the files you choose on this PC. Nothing is sent.'
}
const titles = {
  running: 'Importing…', interrupted: 'Import stopped', partial: 'Import incomplete', done: 'Import complete'
}
const reasons = {
  duplicate: 'Already in your library',
  idConflict: 'Same game ID, different moves or result',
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
  storage: 'Could not save. Check disk space',
  pending: 'Not finished'
}
const number = value => value.toLocaleString('en-US')
const games = count => number(count) + (count === 1 ? ' game' : ' games')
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

function explain({ source, state, units, imported, waitUntil }, found) {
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
  return imported ? `Added ${games(imported)} to your library.` : 'There was nothing new to add.'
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
  write('latestSource', source.kind === 'pgn' ? 'PGN files' : `${sites[source.kind]} · ${source.username}`)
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

let poll = 0
let prefilled = false
function show(status) {
  clearTimeout(poll)
  const known = status.kind === 'library'
  const run = known ? status.run : null
  const running = run?.state === 'running'
  $('importError').hidden = known
  $('startImport').disabled = running
  $('offline').classList.toggle('busy', running)
  write('offline', running ? 'Importing' : 'Offline')
  $('latest').hidden = !run
  if (!known) return
  $('libraryCount').textContent = games(status.games)
  if (run) showRun(run)
  if (run && !prefilled) {
    $('importForm').elements.source.value = run.source.kind
    $('username').value = run.source.username ?? ''
    showSource()
  }
  prefilled = true
  if (running) poll = setTimeout(() => send({ kind: 'status' }), 400)
}
async function send(request) {
  show(await window.imports.send(request))
}

function showSource() {
  const { value } = $('importForm').elements.source
  const online = value !== 'pgn'
  $('account').hidden = $('username').disabled = !online
  $('usernameLabel').textContent = (sites[value] ?? '') + ' username'
  $('sourceNote').textContent = notes[value]
  $('startImport').textContent = online ? 'Start import' : 'Choose PGN files…'
}

function toggle(open) {
  document.body.classList.toggle('importing', open)
  $('imports').hidden = !open
  $('openImports').setAttribute('aria-expanded', open)
  $(open ? 'importsTitle' : 'openImports').focus()
}

$('openImports').onclick = () => {
  toggle($('imports').hidden)
  if (!$('imports').hidden) send({ kind: 'status' })
}
$('closeImports').onclick = () => toggle(false)
$('sources').onchange = showSource
$('username').onchange = () => { $('username').value = $('username').value.trim() }
$('importForm').onsubmit = async event => {
  event.preventDefault()
  const { value: kind } = $('importForm').elements.source
  $('startImport').disabled = true
  await send({ kind: 'start', source: kind === 'pgn' ? { kind } : { kind, username: $('username').value } })
}
$('stopImport').onclick = () => {
  $('stopImport').disabled = true
  send({ kind: 'stop' })
}
$('retryImport').onclick = () => send({ kind: 'retry' })
showSource()
