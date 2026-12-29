import { Chess } from 'chess.js'
import { keepAnnotations } from './annotations.js'
import { holdPlayer, moveNumber, plyTime, showLine } from './player.js'
import { playMove } from './sound.js'
import { $, icon, showOnline, sideName } from './ui.js'

const answerDelay = 720
const scoreDelay = 250
const longestLine = 48
const claudeLine = 'Claude’s line'
const drawingHelp = $('drawingHelp').textContent

const spark = '<svg class="spark" viewBox="0 0 24 24" aria-hidden="true">' + Array.from({ length: 12 }, (_, i) =>
  `<path transform="rotate(${i * 30} 12 12)" fill="currentColor" d="M10.7 1L13 1.3L12.8 12.8L11.4 12.8Z"/>`).join('') + '</svg>'
const models = [
  {
    name: 'Opus',
    guide: `<small><strong>Medium</strong><em>Recommended</em> for everyday questions<br>About 8 seconds. 2 of 60 answers were misleading.</small>
      <small><strong>Max</strong> · Hard positions. Uses much more of your plan.<br>About 40 seconds. No errors found in 60 answers.</small>`
  },
  { name: 'Sonnet', guide: '<small><strong>Medium</strong> · Slightly faster at about 6 seconds.<br>11 of 60 answers were misleading.</small>' },
  { name: 'Haiku', guide: ' · Not tested' }
]
const levels = ['Low', 'Medium', 'High', 'XHigh', 'Max']

const problems = {
  missing: ['Not connected', 'Claude Code isn’t installed', 'Afterthought uses Claude Code on this PC. Install it and sign in, then try again.'],
  signedOut: ['Signed out', 'Sign in to Claude Code', 'Open Claude Code on this PC and sign in, then try again.'],
  offline: ['Connection failed', 'Claude couldn’t be reached', 'Check your internet connection, then try again.'],
  limit: ['Usage limit', 'You’ve reached your limit', 'You can keep exploring the review. Try again when your Claude usage resets.'],
  credits: ['Plan only', 'Turn off usage credits', 'Afterthought paused before sending more to Claude. In Claude, open Settings, then Usage, and turn off Usage credits. Try again here.'],
  billing: ['Plan only', 'Check Claude usage', 'Claude reported a change in credit status after submission. Credits may have been used. Check Settings, then Usage, in Claude before trying again.'],
  unverified: ['Plan only', 'Could not confirm plan coverage', 'Sending stopped. Check Usage in Claude and try again with an up-to-date Claude Code.'],
  slow: ['No answer', 'Claude took too long', 'Try again, or choose a lower effort.'],
  failed: ['Connection failed', 'Claude didn’t respond', 'Something went wrong. Your review is still here.'],
  invalid: ['No answer', 'Claude’s answer didn’t pass the move check', 'Try again, or ask in a different way.'],
  engine: ['Stockfish unavailable', 'Stockfish didn’t start', 'Check that stockfish-windows-x86-64-universal.exe is beside Afterthought.exe, then try again.'],
  stopped: ['No answer', 'This question was stopped', 'You left the chat before Claude answered.']
}

const key = 'afterthought.ask'
let choice = { model: 'Opus', effort: 'Medium', connected: false }
try {
  const saved = JSON.parse(localStorage.getItem(key))
  if (models.some(({ name }) => name === saved?.model) && levels.includes(saved.effort)) choice = saved
} catch {}
function rememberChoice(changes) {
  choice = { ...choice, ...changes }
  try {
    localStorage.setItem(key, JSON.stringify(choice))
    return true
  } catch {
    return false
  }
}

let board = null
let chat = null
let pausedReview = null
let panelView = 'out'
let problem = null
let work = null
let scoring = null
let timer = 0
let shownPath = null

const escape = text => text.replace(/[&<>"]/g, c => `&#${c.charCodeAt(0)};`)
const nameMove = (path, i = path.length - 1) => `${moveNumber(i)} ${path[i]}`
const here = () => chat.path.slice(0, chat.ply)
function position() {
  const game = new Chess(chat.root)
  let last
  for (const san of here()) last = game.move(san)
  return { game, last }
}

async function request(command) {
  try {
    return await window.coach.send(command)
  } catch {
    return { kind: 'error', reason: 'failed' }
  }
}
function setWork(next) {
  work = next
  showOnline('chat', next && (next.question ? 'Asking Claude' : 'Connecting'))
}
function cancelWork() {
  if (work?.question) work.reason = 'stopped'
  setWork(null)
  scoring = null
  request({ kind: 'close' })
}

function stop() {
  clearTimeout(timer)
  timer = 0
  chat.untouched = false
}
function clocks() {
  const { path, clocks } = pausedReview
  return chat.view !== claudeLine && here().every((san, i) => san === path[i]) ? clocks[chat.ply] : undefined
}
function setMoves(game) {
  board.setMoves(game.isGameOver() ? [] : game.moves({ verbose: true }).map(({ lan, san, after }) => ({ uci: lan, san, fen: after })))
}
function moveTo(ply, animated, dropped) {
  const later = Math.max(ply, chat.ply)
  chat.ply = ply
  const { game, last } = position()
  board.settle()
  setMoves(game)
  board.draw(last ? { uci: last.lan, san: last.san, fen: last.after } : null, last && moveNumber(ply - 1), animated, dropped, clocks())
  if (animated) playMove(chat.path[later - 1])
  $('turn').textContent = game.isCheckmate() ? 'Checkmate' : game.isStalemate() ? 'Stalemate' : game.isDraw() ? 'Draw'
    : `${sideName(game.turn())} to move${game.inCheck() ? ' · Check' : ''}`
  if (ply === chat.path.length) stop()
  refreshLine(game)
}
function visit(ply, animate = true) {
  stop()
  if (ply < 0 || ply > chat.path.length) return refreshLine()
  moveTo(ply, animate && Math.abs(ply - chat.ply) === 1)
}
function run() {
  timer = setTimeout(run, plyTime)
  moveTo(chat.ply + 1, true)
}
function togglePlay() {
  const playing = !!timer
  stop()
  if (playing) return refreshLine()
  if (chat.ply === chat.path.length) moveTo(0, false)
  run()
}
function setLine(path, view, ownFrom = Infinity) {
  Object.assign(chat, { path, view, ownFrom })
}
function playAnswer(turn, index, from) {
  stop()
  setLine(turn.lines[index], claudeLine)
  timer = setTimeout(run, answerDelay)
  moveTo(from, false)
}

export const chatPlayable = () => !!pausedReview && panelView === 'connected' && chat.ply < longestLine
export function pauseChat() {
  stop()
  refreshLine()
}
export function tryMove({ san }, dropped) {
  setLine([...here(), san], 'Your line', Math.min(chat.ownFrom, chat.ply))
  moveTo(chat.ply + 1, true, dropped)
}

function showScore(game) {
  const path = here()
  const id = path.join(' ')
  const over = game.isCheckmate() ? 'Mate' : game.isDraw() ? 'Draw' : null
  const saved = chat.scores.get(id)
  if (over || saved) scoring = null
  else if (scoring?.id !== id) requestScore(id, path)
  $('score').textContent = over ?? saved ?? (scoring.failed ? 'Unscored' : '…')
  $('scoreDepth').hidden = !!over || !saved
}
function requestScore(id, path) {
  const job = scoring = { id, failed: false }
  setTimeout(async () => {
    if (scoring !== job) return
    const reply = await request({ kind: 'score', path })
    if (scoring !== job) return
    if (reply.kind === 'score') chat.scores.set(id, reply.score)
    else job.failed = true
    refreshLine()
  }, scoreDelay)
}

function refreshLine(game) {
  if (panelView !== 'connected') return
  const { path, ply, view, ownFrom } = chat
  if (shownPath !== path) {
    shownPath = path
    showLine('variation', path, visit)
  }
  for (const [i, el] of [...$('variation').children].entries()) el.setAttribute('aria-current', i + 1 === ply)
  const current = $('variation').children[ply - 1]
  if (current) $('variation').scrollLeft = Math.max(0, current.offsetLeft - $('variation').offsetLeft - $('variation').clientWidth / 2)
  $('lineCount').textContent = path.length ? `${view} · ${ply} / ${path.length}` : 'Starting position'
  $('toggle').innerHTML = icon(timer ? 'pause' : 'play')
    + (timer ? 'Pause' : !ply ? 'Play' : ply === path.length ? 'Replay' : 'Resume')
  $('toggle').disabled = !path.length
  $('home').disabled = $('backOne').disabled = !ply
  $('advance').disabled = ply === path.length
  $('promptsTitle').textContent = chat.history.length ? 'Follow up · original position'
    : ply ? 'Ask about the original position' : 'Try a question'
  $('offbook').hidden = ply <= ownFrom || !!work
  if (!$('offbook').hidden) $('ownMove').textContent = nameMove(path, ply - 1)
  refreshHelp()
  showScore(game ?? position().game)
}
function refreshHelp() {
  const playable = chatPlayable()
  document.body.classList.toggle('canplay', playable)
  $('men').style.touchAction = playable ? 'none' : 'auto'
  $('drawingHelp').textContent = playable ? 'Play a move to try your own line · ← → Step through moves' : drawingHelp
}

function suggestions({ rows: [first, second, game, best], side }) {
  const others = new Map([second, first, game].filter(row => row && row.uci !== best.uci).map(row => [row.san, row]))
  return [
    `Why is ${best.san} the best move?`,
    ...[...others.values()].map(({ san, grade }) => grade === 'miss' ? `What’s wrong with ${san}?` : `Why not play ${san}?`),
    ...best.san.endsWith('#') ? [] : [`What happens after ${best.san}?`],
    `What is ${sideName(side === 'w' ? 'b' : 'w')} threatening?`,
    'What should I look for here?'
  ]
}
function turnHtml(turn, i) {
  const { question, path, who, answer, lines, reason } = turn
  let reply = `<p class="answer pending">Working through the position…</p>`
  if (answer) {
    reply = `<p class="answer">${escape(answer)}</p>` + lines.map((_, n) =>
      `<button type="button" class="replayAnswer" data-turn="${i}" data-line="${n}">${icon('play')} Replay line${lines.length > 1 ? ' ' + (n + 1) : ''}</button>`).join('')
  } else if (reason) {
    const [, title, copy] = problems[reason]
    reply = `<p class="problem">${title}. ${copy}</p><button type="button" class="replayAnswer" data-retry="${i}" ${work ? 'disabled' : ''}>${icon('undo')} Try again</button>`
  }
  return `<div class="turn">${path.length ? `<p class="about">After ${nameMove(path)}</p>` : ''}<p class="mine">${escape(question)}</p>
    <div class="who">${spark} Claude · ${who}</div>${reply}</div>`
}
function conversation() {
  const stream = $('stream')
  const { history, topics } = chat
  const asked = new Set(history.map(({ question }) => question))
  const prompts = work ? [] : topics.filter(question => !asked.has(question)).slice(0, 3)
  stream.innerHTML = (history.map(turnHtml).join('')
    || '<h2>What caught your eye?</h2><p>Ask about the review, or play a move on the board to try another line.</p>')
    + `<div id="prompts" ${prompts.length ? '' : 'hidden'}><div id="promptsTitle" class="label"></div>${prompts.map(question =>
      `<button type="button" class="prompt">${question} ${icon('arrow')}</button>`).join('')}</div>`
  for (const [i, el] of [...stream.querySelectorAll('.prompt')].entries()) el.onclick = () => ask(prompts[i], [])
  for (const el of stream.querySelectorAll('[data-line]')) el.onclick = () => playAnswer(history[el.dataset.turn], Number(el.dataset.line), 0)
  for (const el of stream.querySelectorAll('[data-retry]')) el.onclick = () => retry(history[el.dataset.retry])
  $('modelEffort').disabled = !!work
  $('message').oninput()
  refreshLine()
  const last = stream.querySelectorAll('.turn')[history.length - 1]
  if (last) stream.scrollTop += last.getBoundingClientRect().top - stream.getBoundingClientRect().top - 13
}

async function ask(question, path) {
  stop()
  board.settle()
  const { model, effort } = choice
  const turn = { question, path, who: `${model} · ${effort}`, answer: null, lines: [], reason: null }
  chat.history.push(turn)
  chat.untouched = true
  setWork(turn)
  conversation()
  $('message').focus({ preventScroll: true })
  const reply = await request({ kind: 'ask', question, path, model, effort })
  if (work !== turn) return
  setWork(null)
  if (reply.kind === 'answer') {
    turn.answer = reply.answer
    turn.lines = reply.lines
    conversation()
    const [line] = turn.lines
    if (chat.untouched && line) playAnswer(turn, 0, path.every((san, i) => line[i] === san) ? path.length : 0)
    return
  }
  turn.reason = reply.reason in problems ? reply.reason : 'failed'
  if (['missing', 'signedOut'].includes(turn.reason)) {
    rememberChoice({ connected: false })
    showProblem(turn.reason, connect)
  } else if (['limit', 'credits', 'unverified', 'billing'].includes(turn.reason)) {
    showProblem(turn.reason, () => {
      setView('connected')
      retry(turn)
    })
  } else conversation()
}
function retry(turn) {
  chat.history.splice(chat.history.indexOf(turn), 1)
  ask(turn.question, turn.path)
}
function sendMessage() {
  const question = $('message').value.trim()
  if (!question || work) return
  chat.draft = $('message').value = ''
  ask(question, here())
}

function setView(next) {
  stop()
  board.settle()
  panelView = next
  mount()
}
function showProblem(reason, again) {
  problem = { reason, again }
  setView('problem')
}
async function connect() {
  const job = {}
  setWork(job)
  setView('waiting')
  const reply = await request({ kind: 'connect' })
  if (work !== job) return
  setWork(null)
  if (reply.kind === 'connected') setView('models')
  else showProblem(reply.reason in problems ? reply.reason : 'failed', connect)
}
function cancelConnect() {
  cancelWork()
  setView('out')
}
function disconnect() {
  rememberChoice({ connected: false })
  cancelWork()
  setView('out')
}
function editSettings() {
  chat.scroll = $('stream').scrollTop
  setView('settings')
}
function returnToChat() {
  setView('connected')
  $('stream').scrollTop = chat.scroll
}
function applySettings(e) {
  e.preventDefault()
  const data = new FormData(e.currentTarget)
  const editing = panelView === 'settings'
  const saved = rememberChoice({ model: data.get('model'), effort: data.get('effort'), connected: true })
  if (editing) returnToChat()
  else setView('connected')
  if (!saved) $('chatNote').textContent = 'Could not save these settings. They apply until you close Afterthought.'
}

const action = (id, label, look = 'primary') => `<button type="button" id="${id}" class="${look}">${label}</button>`
const centered = (state, title, copy, actions) =>
  `<div class="center">${spark}<div class="label">${state}</div><h2>${title}</h2><p>${copy}</p>${actions}</div>`
function settingsForm() {
  const editing = panelView === 'settings'
  return `<form id="settings">
    <div class="flex settingsTitle"><h2>${spark}Model and effort</h2>${action('disconnect', 'Disconnect', 'subtle')}</div>
    <fieldset class="modelOptions"><legend class="label">Our test results</legend>
      ${models.map(({ name, guide }) => `<label class="model"><input type="radio" name="model" value="${name}" ${choice.model === name ? 'checked' : ''}><span><strong>${name}</strong>${guide}</span></label>`).join('')}
    </fieldset>
    <fieldset class="effortOptions"><legend class="label">Effort</legend>
      <div>${levels.map(level => `<label><input type="radio" name="effort" value="${level}" ${choice.effort === level ? 'checked' : ''}><span>${level}</span></label>`).join('')}</div>
    </fieldset>
    <div class="settingsActions">${editing ? action('cancelSettings', 'Cancel', 'subtle') : ''}
      <button type="submit" id="applySettings" class="primary">${editing ? 'Save changes' : 'Start chat ' + icon('arrow')}</button></div>
  </form>`
}
const views = {
  out: () => centered('Signed out', 'Ask Claude about this position', 'Connect Claude to ask about your moves and see each reply played on the board.',
    action('connect', 'Connect Claude ' + icon('arrow'))
    + '<p class="fine">Uses your Claude Code sign-in on this PC. Your questions and this position go to Anthropic.</p>'),
  waiting: () => centered('Connecting', 'Checking Claude Code', 'Looking for your sign-in on this PC. You can leave this position open.',
    action('cancelConnect', 'Cancel', 'subtle')),
  problem() {
    const capped = ['limit', 'credits', 'unverified', 'billing'].includes(problem.reason)
    return centered(...problems[problem.reason], capped
      ? action('back', 'Back to review') + action('again', 'Try again', 'subtle')
      : action('again', 'Try again') + action('back', 'Back to review', 'subtle'))
  },
  models: settingsForm,
  settings: settingsForm,
  connected: () => `<div id="stream" role="log" aria-label="Conversation"></div>
    <div id="chatLine" class="linebox">
      <div class="flex"><span title="Evaluation of the displayed position. Positive favors White. Negative favors Black.">Stockfish <b id="score" class="eval"></b> <span id="scoreDepth" class="fine">· d14</span></span><span id="lineCount" class="fine"></span></div>
      <div id="variation" role="group" aria-label="Displayed line"></div>
      <div class="controls">
        <button type="button" id="home" class="iconbtn" title="Starting position (Home)" aria-label="Starting position">${icon('undo')}</button>
        <button type="button" id="backOne" class="iconbtn" title="Step back (←)" aria-label="Step back">${icon('prev')}</button>
        <button type="button" id="toggle" class="toggle"></button>
        <button type="button" id="advance" class="iconbtn" title="Step forward (→)" aria-label="Step forward">${icon('step')}</button>
        <button type="button" id="returnHere" class="subtle" title="Restore the position where you opened chat">Review position</button>
      </div>
    </div>
    <div class="foot">
      <div id="offbook" hidden><span id="ownMove"></span><button type="button" id="aboutMove">Ask about this move</button></div>
      <div class="write"><textarea id="message" aria-label="Ask about this position" rows="1" maxlength="800" placeholder="Ask about this position…" spellcheck="false"></textarea><button type="button" id="send" class="primary" aria-label="Send question">${icon('arrow')}</button></div>
      <p id="chatNote" class="fine">Claude can make mistakes · Scores by Stockfish</p>
    </div>`
}
function mount() {
  shownPath = null
  const connected = panelView === 'connected'
  const editing = panelView === 'settings'
  const leave = editing ? 'Back to chat' : 'Close chat'
  const status = connected
    ? `<button type="button" id="modelEffort" class="subtle" title="Change model and effort"><span class="green">●</span> ${choice.model} · ${choice.effort} ${icon('chevron')}</button>`
    : editing || panelView === 'models' ? '<span class="connectedState"><span class="green">●</span> Connected</span>' : ''
  $('chat').innerHTML = `<div class="top"><div class="label kicker">${icon('chat')} Ask a question</div><span class="spacer"></span>${status}
    <button type="button" id="closeChat" class="iconbtn" title="${editing ? leave : 'Back to review'} (Esc)" aria-label="${leave}">${icon('close')}</button></div>` + views[panelView]()
  const clicks = {
    closeChat: editing ? returnToChat : closeChat, back: closeChat, again: problem?.again, connect, cancelConnect, disconnect,
    modelEffort: editSettings, cancelSettings: returnToChat, toggle: togglePlay, send: sendMessage,
    home: () => visit(0, false), backOne: () => visit(chat.ply - 1), advance: () => visit(chat.ply + 1),
    aboutMove: () => ask(`What about ${nameMove(here())}?`, here()),
    returnHere() {
      stop()
      setLine(pausedReview.path, 'Review line')
      moveTo(pausedReview.ply, false)
    }
  }
  for (const [id, onclick] of Object.entries(clicks)) if ($(id)) $(id).onclick = () => onclick()
  if ($('settings')) $('settings').onsubmit = applySettings
  refreshHelp()
  if (!connected) return $('closeChat').focus({ preventScroll: true })
  const box = $('message')
  box.value = chat.draft
  box.oninput = () => {
    chat.draft = box.value
    if (box.value && (chat.untouched || timer)) pauseChat()
    box.style.height = 'auto'
    box.style.height = Math.min(94, box.scrollHeight) + 'px'
    $('send').disabled = !!work || !box.value.trim()
  }
  box.onkeydown = e => {
    if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return
    e.preventDefault()
    sendMessage()
  }
  conversation()
  box.focus({ preventScroll: true })
}

export const chatOpen = () => !!pausedReview
export function chatKey({ key, target }) {
  if (panelView !== 'connected' || $('promotion') || (target.matches('textarea') && target.value)) return false
  const ply = { ArrowLeft: chat.ply - 1, ArrowRight: chat.ply + 1, Home: 0, End: chat.path.length }[key]
  if (ply === undefined) return false
  visit(ply, key !== 'Home')
  return true
}
export function escapeChat() {
  if (panelView === 'settings') returnToChat()
  else closeChat()
}
function openChat() {
  if (pausedReview) return
  const attempt = board.attempt()
  pausedReview = { ...holdPlayer(longestLine), restoreAnnotations: keepAnnotations(), scroll: $('panel').scrollTop }
  chat ??= { root: attempt.root, topics: suggestions(attempt), history: [], scores: new Map(), draft: '', scroll: 0, untouched: false }
  setLine(pausedReview.path, 'Review line')
  chat.ply = pausedReview.ply
  setMoves(position().game)
  $('review').inert = true
  $('chat').inert = false
  $('panel').scrollTop = 0
  $('panel').classList.add('chatting')
  setView(choice.connected ? 'connected' : panelView === 'models' ? 'models' : 'out')
  if (pausedReview.moved) moveTo(0, false)
}
export function closeChat(resume = true) {
  if (!pausedReview) return
  stop()
  board.settle()
  cancelWork()
  const { release, restoreAnnotations, scroll } = pausedReview
  pausedReview = null
  board.setMoves([])
  refreshHelp()
  $('chat').inert = true
  $('review').inert = false
  $('panel').classList.remove('chatting')
  release(resume)
  restoreAnnotations()
  $('panel').scrollTop = scroll
  if (resume) $('ask').focus({ preventScroll: true })
}
export function resetChat() {
  closeChat(false)
  chat = problem = shownPath = null
  $('chat').replaceChildren()
}
export function connectChat(hooks) {
  board = hooks
  $('ask').onclick = openChat
}
