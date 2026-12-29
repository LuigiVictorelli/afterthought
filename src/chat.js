import { keyOf } from './evaluation.js'
import { $, icon, showOnline, sideName } from './ui.js'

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
  stopped: ['No answer', 'This question was stopped', 'You left Analysis before Claude answered.']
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
let panelView = 'out'
let problem = null
let work = null
let shownPrompts = null

const escape = text => text.replace(/[&<>"]/g, c => `&#${c.charCodeAt(0)};`)
const atHome = () => keyOf(board.standing()) === keyOf(board.home())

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
export function cancelWork() {
  if (work?.question) work.reason = 'stopped'
  setWork(null)
  request({ kind: 'close' })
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
  const { question, about, who, answer, lines, reason } = turn
  let reply = `<p class="answer pending">Working through the position…</p>`
  if (answer) {
    reply = `<p class="answer">${escape(answer)}</p>` + lines.map((_, n) =>
      `<button type="button" class="replayAnswer" data-turn="${i}" data-line="${n}">${icon('play')} Replay line${lines.length > 1 ? ' ' + (n + 1) : ''}</button>`).join('')
  } else if (reason) {
    const [, title, copy] = problems[reason]
    reply = `<p class="problem">${title}. ${copy}</p><button type="button" class="replayAnswer" data-retry="${i}" ${work ? 'disabled' : ''}>${icon('undo')} Try again</button>`
  }
  return `<div class="turn">${about ? `<p class="about">${about}</p>` : ''}<p class="mine">${escape(question)}</p>
    <div class="who">${spark} Claude · ${who}</div>${reply}</div>`
}
// Deeper analysis can change the best move, and the questions name it.
export function showPrompts() {
  const box = $('prompts')
  if (!box) return
  const asked = new Set(chat.history.map(({ question }) => question))
  const prompts = work ? [] : suggestions(board.attempt()).filter(question => !asked.has(question)).slice(0, 3)
  if (prompts.join() === shownPrompts) return
  shownPrompts = prompts.join()
  const focused = [...box.querySelectorAll('.prompt')].indexOf(document.activeElement)
  const kept = document.activeElement.textContent
  box.hidden = !prompts.length
  box.innerHTML = '<div class="label">About the practice position</div>' + prompts.map(question =>
    `<button type="button" class="prompt">${question} ${icon('arrow')}</button>`).join('')
  const next = [...box.querySelectorAll('.prompt')]
  for (const [i, el] of next.entries()) {
    el.onclick = () => {
      board.goHome()
      ask(prompts[i])
    }
  }
  // The question may have moved or changed, so focus goes to the same words or else to the same place.
  if (focused >= 0) (next.find(el => el.textContent === kept) ?? next[focused] ?? next.at(-1))?.focus({ preventScroll: true })
}
export function showMove() {
  if (!$('offbook')) return
  $('offbook').hidden = !board.own() || !!work
  $('ownMove').textContent = board.nameHere()
}
function conversation() {
  const stream = $('stream')
  if (!stream) return
  const { history } = chat
  stream.innerHTML = (history.map(turnHtml).join('')
    || '<h2>What caught your eye?</h2><p>Ask about the position on the board, or play a move to try another line.</p>') + '<div id="prompts"></div>'
  for (const el of stream.querySelectorAll('[data-line]')) {
    el.onclick = () => {
      const { ply, lines } = history[el.dataset.turn]
      board.playAnswer({ ply, line: lines[el.dataset.line] })
    }
  }
  for (const el of stream.querySelectorAll('[data-retry]')) el.onclick = () => retry(history[el.dataset.retry])
  shownPrompts = null
  showPrompts()
  showMove()
  $('modelEffort').disabled = !!work
  $('message').oninput()
  const last = stream.querySelectorAll('.turn')[history.length - 1]
  if (last) stream.scrollTop += last.getBoundingClientRect().top - stream.getBoundingClientRect().top - 13
}

function aboutHere() {
  if (atHome()) return ''
  const move = board.nameHere()
  return move ? 'After ' + move : 'At the start of the game'
}
async function ask(question, at = board.standing(), about = aboutHere()) {
  board.stop()
  board.settle()
  const { model, effort } = choice
  const turn = { question, at, about, who: `${model} · ${effort}`, answer: null, ply: 0, lines: [], reason: null }
  chat.history.push(turn)
  setWork(turn)
  conversation()
  $('message').focus({ preventScroll: true })
  const before = board.touches()
  const reply = await request({ kind: 'ask', ...at, question, model, effort })
  if (work !== turn) return
  setWork(null)
  if (reply.kind === 'answer') {
    const { answer, ply, lines } = reply
    Object.assign(turn, { answer, ply, lines })
    conversation()
    // The player may have picked up a piece, moved on or started to type while Claude worked.
    if (lines.length && board.touches() === before) board.playAnswer({ ply, line: lines[0], asked: at })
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
  ask(turn.question, turn.at, turn.about)
}
function sendMessage() {
  const question = $('message').value.trim()
  if (!question || work) return
  chat.draft = $('message').value = ''
  ask(question)
}

function setView(next) {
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
    return centered(...problems[problem.reason], action('again', 'Try again'))
  },
  models: settingsForm,
  settings: settingsForm,
  connected: () => `<div id="stream" role="log" aria-label="Conversation"></div>
    <div class="foot">
      <div id="offbook" hidden><span id="ownMove"></span><button type="button" id="aboutMove">Ask about this move</button></div>
      <div class="write"><textarea id="message" aria-label="Ask about this position" rows="1" maxlength="800" placeholder="Ask about this position…" spellcheck="false"></textarea><button type="button" id="send" class="primary" aria-label="Send question">${icon('arrow')}</button></div>
      <div class="flex"><button type="button" id="modelEffort" class="subtle" title="Change model and effort"><span class="green">●</span> ${choice.model} · ${choice.effort} ${icon('chevron')}</button><p id="chatNote" class="fine">Claude can make mistakes</p></div>
    </div>`
}
function mount() {
  $('chat').innerHTML = views[panelView]()
  const clicks = {
    again: problem?.again, connect, cancelConnect, disconnect,
    modelEffort: editSettings, cancelSettings: returnToChat, send: sendMessage,
    aboutMove: () => ask(`What about ${board.nameHere()}?`)
  }
  for (const [id, onclick] of Object.entries(clicks)) if ($(id)) $(id).onclick = () => onclick()
  if ($('settings')) $('settings').onsubmit = applySettings
  if (panelView !== 'connected') return focusChat()
  const box = $('message')
  box.value = chat.draft
  box.oninput = () => {
    // Also runs without an edit, when Claude starts or ends.
    if (box.value !== chat.draft) board.stop()
    chat.draft = box.value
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
  focusChat()
}

export function focusChat() {
  const first = $('message') ?? $('chat').querySelector(':checked') ?? $('chat').querySelector('button')
  first.focus({ preventScroll: true })
}
export function escapeChat() {
  if (panelView !== 'settings') return false
  returnToChat()
  return true
}
export function openChat() {
  chat ??= { history: [], draft: '', scroll: 0 }
  setView(choice.connected ? 'connected' : panelView === 'models' ? 'models' : 'out')
}
export function resetChat() {
  chat = problem = null
  $('chat').replaceChildren()
}
export function connectChat(hooks) { board = hooks }
