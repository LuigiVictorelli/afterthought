import { spawn } from 'node:child_process'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

const system = `You coach a club chess player during review. Answer the question directly in about 45 plain English words.
Use the original position in root, the review lines, the displayed branch and Stockfish's lines for the displayed position, when given.
Review lines start from practicePosition when it is given, otherwise from the original position. An earlier exchange with its own root starts there.
Scores favor White. Variations are examples, not forced.
To check a claim, send PLAY then up to four space-separated SAN sequences separated by |, from the original position.
PLAY ROOT checks the original position. Wait for the Stockfish results. You can do this twice.
Finish with ANSWER and a short explanation, then a newline and SHOW followed by a legal SAN line from the original position.
Show the branch in question. You can show two alternatives separated by |. No move numbers or annotations.
Keep move sequences on the SHOW line. In prose use words for quantities and evaluations, never numerical scores. No other output.`

const options = ['--safe-mode', '--setting-sources', '', '-p', '--strict-mcp-config', '--tools', '', '--no-session-persistence',
  '--system-prompt-snapshot', 'off', '--settings', JSON.stringify({
    fastMode: false, advisorModel: '', disableAllHooks: true, autoMemoryEnabled: false
  })]

function start(args: string[], signal: AbortSignal) {
  signal.throwIfAborted()
  const env: NodeJS.ProcessEnv = { DISABLE_TELEMETRY: '1', DISABLE_UPDATES: '1', DISABLE_ERROR_REPORTING: '1' }
  for (const key of ['USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'SystemRoot', 'TEMP', 'TMP', 'PATH', 'ComSpec', 'ProgramFiles']) {
    env[key] = process.env[key]
  }
  const child = spawn(join(homedir(), '.local', 'bin', 'claude.exe'), args, {
    cwd: tmpdir(), windowsHide: true, env, signal, stdio: ['pipe', 'pipe', 'ignore']
  })
  child.stdin.on('error', () => child.kill())
  child.on('error', error => child.stdout.destroy(error))
  return child
}

type Question = { model: string; effort: string; prompt: string; check: (lines: string[]) => Promise<unknown[]> }

export async function claude(signal: AbortSignal, question?: Question, selected = question?.model): Promise<string> {
  const model = selected ?? 'claude-opus-5-6'
  const effort = question?.effort ?? 'medium'
  const child = start([...options, '--model', model, '--effort', effort, '--system-prompt', system,
    '--disable-slash-commands', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'], signal)
  const output = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  const write = (value: object) => child.stdin.write(JSON.stringify(value) + '\n')
  async function read() {
    const row = await output.next()
    if (row.done) throw Error('failed')
    const event = JSON.parse(row.value)
    if (event.type === 'rate_limit_event') {
      const rate = event.rate_limit_info
      if (rate.isUsingOverage || rate.overageInUse || rate.overageStatus === 'allowed'
        || rate.overageStatus === 'allowed_warning') throw Error('billing')
      if (rate.status === 'rejected') throw Error('limit')
    }
    return event
  }
  async function subscription() {
    write({ type: 'control_request', request_id: 'plan', request: { subtype: 'get_usage', skip_behaviors: true } })
    for (;;) {
      const event = await read()
      if (event.type !== 'control_response' || event.response.request_id !== 'plan') continue
      const usage = event.response.response
      if (!usage || event.response.subtype !== 'success') throw Error('offline')
      if (!usage.subscription_type || usage.rate_limits_available !== true) throw Error('signedOut')
      const limits = usage.rate_limits
      if (!limits || !Array.isArray(limits.model_scoped)) throw Error('offline')
      const extra = limits.extra_usage
      if (extra?.credits_can_pay === 'yes') throw Error('credits')
      const disabled = extra?.is_enabled === false && !('credits_can_pay' in extra)
      if (extra?.credits_can_pay !== 'no' && !disabled) throw Error('unverified')
      const specific = selected && limits['seven_day_' + model.split('-')[1]]
      if ([limits.five_hour, limits.seven_day, specific].some(window => window?.utilization >= 100)) throw Error('limit')
      return extra.is_enabled === false && (extra.user_disabled === true || extra.credits_ever_enabled === false)
    }
  }
  async function ask(content: string) {
    write({ type: 'user', message: { role: 'user', content } })
    let ready = false
    for (;;) {
      const event = await read()
      if (event.type === 'system' && event.subtype === 'init') {
        if (event.model !== model || event.apiKeySource !== 'none' || event.fast_mode_state !== 'off'
          || event.tools.length || event.mcp_servers.length || event.skills.length
          || event.plugins.some((p: { path: string }) => p.path !== 'builtin')) throw Error('failed')
        ready = true
      }
      if (event.type !== 'result') continue
      if (event.is_error) throw Error(/limit|quota/i.test(event.result) ? 'limit' : 'offline')
      const result: unknown = event.result
      if (!ready || !event.modelUsage[model] || typeof result !== 'string') throw Error('failed')
      return result.trim()
    }
  }
  try {
    const creditsOff = await subscription()
    if (!question) return ''
    let { prompt } = question
    for (let n = 0; ; n++) {
      if (n && !creditsOff) await claude(signal, undefined, model)
      const result = await ask(prompt)
      const play = /^PLAY:?\s+(.+)$/.exec(result)
      if (!play?.[1]) return result
      if (n === 2) throw Error('invalid')
      const results = await question.check(play[1].split('|').slice(0, 4).map(line => line.trim()))
      prompt = 'Board results in order. ' + JSON.stringify(results) + (n ? ' Give ANSWER and SHOW now.' : '')
    }
  } finally {
    child.kill()
  }
}
