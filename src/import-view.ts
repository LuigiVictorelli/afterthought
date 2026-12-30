import type { Bridge } from './bridge'
import { cancelSeek, refreshLibrary } from './chooser'
import { parsePlayer, skips, type Request, type Skip, type Status, type Unit } from './import'
import { go, onPage, page } from './pages'
import { $, count, setLabel, showOnline, type Timer } from './ui'

type Shown = NonNullable<Status['run']>
type Reply = Awaited<ReturnType<Bridge['imports']['send']>>
type Kind = Shown['source']['kind']
const sites: Record<Kind, string | null> = { chesscom: 'Chess.com', lichess: 'Lichess', pgn: null }
const notes: Record<Kind, string> = {
  chesscom: 'Contacts Chess.com only while this import runs. Sends the username and the app’s name and version.',
  lichess: 'Contacts Lichess only while this import runs. Sends the username and the app’s name and version.',
  pgn: 'Enter your name exactly as the files spell it. Games without it are skipped. Your name and files stay on this PC.'
}
const titles: Record<Shown['state'], string> = {
  running: 'Importing…', interrupted: 'Import stopped', partial: 'Import incomplete', done: 'Import complete'
}
const reasons: Record<Skip, string> = {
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
const failures: Record<Exclude<Unit['state'], 'done'>, string> = {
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
const number = (value: number) => value.toLocaleString('en-US')
const clock = (time: number) => new Date(time).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })

// Rewriting unchanged text would make a screen reader repeat it on every poll.
function write(id: string, text: string) {
  if ($(id).textContent !== text) $(id).textContent = text
}
function entry(term: string, detail: string) {
  const row = document.createElement('div')
  row.append(Object.assign(document.createElement('dt'), { textContent: term }),
    Object.assign(document.createElement('dd'), { textContent: detail }))
  return row
}

function explain({ source, state, units, imported, skipped, waitUntil }: Shown, found: number) {
  const site = sites[source.kind]
  const paused = waitUntil !== null && waitUntil > Date.now()
  if (state === 'running') return paused
    ? `${site} asked for a pause. The import continues after ${clock(waitUntil)}.`
    : 'Games are saved as they are read. You can keep playing.'
  const rescan = 'Retry checks everything again and skips games you already have.'
  if (state === 'interrupted') return 'The games added so far are saved. ' + rescan
  if (state === 'partial') {
    if (paused) return `${site} asked for a pause. Retry after ${clock(waitUntil)}.`
    if (source.kind !== 'pgn' && units[0]?.state === 'notFound') return `${site} has no player named ${source.username}. Check the spelling.`
    return 'Some games may be missing. ' + rescan
  }
  if (!found) return 'No games were found.'
  if (source.kind === 'pgn' && !imported && skipped.noPlayer && !skipped.duplicate) {
    return 'No eligible games matched your name. Check the White and Black tags in your files.'
  }
  return imported ? `Added ${count(imported, 'game')} to your library.` : 'There was nothing new to add.'
}

function showProgress({ source, state, progress }: Shown) {
  $('progress').hidden = state !== 'running'
  if (progress?.total) {
    $('importProgress', HTMLProgressElement).value = progress.done / progress.total
    $('progressText').textContent = source.kind === 'pgn'
      ? Math.floor(100 * progress.done / progress.total) + '%'
      : `${number(progress.done)} of ${number(progress.total)} months`
  } else {
    $('importProgress').removeAttribute('value')
    $('progressText').textContent = ''
  }
}

function showRun(run: Shown) {
  const { source, state, units, imported, skipped } = run
  const missed = Object.values(skipped).reduce((sum, count) => sum + count, 0)
  const running = state === 'running'
  write('latestSource', `${sites[source.kind] ?? 'PGN files'} · ${source.kind === 'pgn' ? source.player : source.username}`)
  write('latestTitle', titles[state])
  write('latestNote', explain(run, imported + missed))
  showProgress(run)
  for (const [id, count] of Object.entries({ found: imported + missed, added: imported, skipped: missed })) {
    $(id).textContent = number(count)
  }
  $('reasons').replaceChildren(...skips.filter(reason => skipped[reason]).map(reason => entry(reasons[reason], number(skipped[reason]))))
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
  $('stopImport', HTMLButtonElement).disabled = false
  $('retryImport').hidden = running || state === 'done'
}

const username = $('username', HTMLInputElement)
const player = $('player', HTMLInputElement)
const sources = [...$('sources').querySelectorAll('input')]
const isKind = (value: string | undefined): value is Kind => value !== undefined && value in notes
function chosenSource(): Kind {
  const kind = sources.find(({ checked }) => checked)?.value
  if (!isKind(kind)) throw Error('No source chosen')
  return kind
}

let prefilled = false
let saved = ''
function show(status: Reply) {
  const known = status.kind === 'library'
  const run = known ? status.run : null
  const running = run?.state === 'running'
  $('importError').hidden = known
  $('startImport', HTMLButtonElement).disabled = running
  showOnline('import', running ? 'Importing' : null)
  $('latest').hidden = !run
  if (!known) return
  $('libraryCount').textContent = count(status.games, 'game')
  const seen = `${status.games} ${run?.state}`
  if (seen !== saved && page() === 'choose') void refreshLibrary()
  saved = seen
  if (run) showRun(run)
  if (run && !prefilled) {
    const { source } = run
    for (const option of sources) option.checked = option.value === source.kind
    username.value = source.kind === 'pgn' ? '' : source.username
    player.value = source.kind === 'pgn' ? source.player : ''
    checkPlayer()
    showSource()
  }
  prefilled = true
}

const pollInterval = 400
let poll: Timer
async function send(request: Request, nextPollAt?: number) {
  const status = await window.imports.send(request)
  clearTimeout(poll)
  show(status)
  if (status.kind !== 'library' || status.run?.state !== 'running') return

  // Small files often finish before the first regular poll. Keep its deadline for larger files.
  if (status.run.source.kind === 'pgn' && (request.kind === 'start' || request.kind === 'retry')) {
    const deadline = performance.now() + pollInterval
    poll = setTimeout(() => void send({ kind: 'status' }, deadline), 80)
  } else {
    const delay = nextPollAt === undefined ? pollInterval : nextPollAt - performance.now()
    poll = setTimeout(() => void send({ kind: 'status' }), delay)
  }
}

function showSource() {
  const kind = chosenSource()
  const online = kind !== 'pgn'
  $('account').hidden = username.disabled = !online
  $('identity').hidden = player.disabled = online
  $('usernameLabel').textContent = `${sites[kind] ?? ''} username`
  $('sourceNote').textContent = notes[kind]
  $('startImport').textContent = online ? 'Start import' : 'Choose PGN files…'
}

function checkPlayer() {
  player.setCustomValidity(parsePlayer(player.value) ? '' : 'Enter your name as it appears in the White or Black tag.')
}

let origin: ReturnType<typeof page> = 'choose'
onPage('imports', {
  enter() {
    setLabel('closeImports', origin === 'choose' ? 'Choose games' : 'Back to drill')
    $('importsTitle').focus()
    void send({ kind: 'status' })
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
for (const field of [username, player]) field.onchange = () => { field.value = field.value.trim() }
player.oninput = checkPlayer
$('importForm').onsubmit = async event => {
  event.preventDefault()
  const kind = chosenSource()
  $('startImport', HTMLButtonElement).disabled = true
  await send({ kind: 'start', source: kind === 'pgn' ? { kind, player: player.value } : { kind, username: username.value } })
}
$('stopImport').onclick = ({ detail }) => {
  if (detail > 1) return
  $('stopImport', HTMLButtonElement).disabled = true
  void send({ kind: 'stop' })
}
$('retryImport').onclick = ({ detail }) => {
  if (detail > 1) return
  void send({ kind: 'retry' })
}
checkPlayer()
showSource()
