import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { makeTemp } from './temp.mjs'

// Longer than any one test may take, so only a frozen step reaches it.
const stallLimitMs = 180_000
const testArgs = ['--test', '--import', './scripts/test-progress.mjs']

function signal(pid, name) {
  try {
    process.kill(pid, name)
  } catch (error) {
    if (error.code !== 'ESRCH') throw error
  }
}

// A stopped process cannot start a child or exit, so repeat until the whole tree is stopped.
export function killTree(root) {
  const tree = new Set([root])
  signal(root, 'SIGSTOP')
  try {
    for (let size = 0; size < tree.size;) {
      size = tree.size
      const rows = execFileSync('ps', ['-axo', 'pid=,ppid='], { encoding: 'utf8' }).trim().split('\n')
      const processes = rows.map(row => row.trim().split(/\s+/).map(Number))
      for (const parent of tree) {
        for (const [pid, ppid] of processes) {
          if (ppid !== parent || tree.has(pid)) continue
          signal(pid, 'SIGSTOP')
          tree.add(pid)
        }
      }
    }
  } finally {
    for (const pid of tree) signal(pid, 'SIGKILL')
  }
}

function stopTree(child) {
  if (process.platform !== 'win32') return killTree(child.pid)
  const taskkill = join(process.env.SystemRoot, 'System32', 'taskkill.exe')
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = spawnSync(taskkill, ['/pid', String(child.pid), '/t', '/f'], {
      timeout: 2500, windowsHide: true, encoding: 'utf8'
    })
    if (result.status === 0) return
    console.error(result.error ?? result.stderr)
  }
  console.error(`Could not stop the tree for PID ${child.pid}. Child processes may remain.`)
  child.kill()
}

export async function runTests(executable) {
  const root = makeTemp('run')
  const running = join(root, 'running')
  mkdirSync(running)
  const env = { ...process.env, TEMP: root, TMP: root, TMPDIR: root, AFTERTHOUGHT_RUNNING: running }

  // Overlap unit tests with the longer ZIP playthroughs. With a live Stockfish they run with the full source tests.
  const unitsWithZip = process.argv.includes('--packaging') && !env.AFTERTHOUGHT_VERIFY_ENGINE
  const startupOnly = !executable && (unitsWithZip || process.argv.includes('--startup-only'))
  env.AFTERTHOUGHT_WINDOW_TESTS = startupOnly ? 'startup' : 'full'

  async function run(label, args) {
    const child = spawn(process.execPath, args, { env, stdio: 'inherit' })
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      clearInterval(progress)
      console.error(`Afterthought ${label} timed out (nothing started or finished for ${stallLimitMs / 1000}s).`)
      stopTree(child)
    }, stallLimitMs)
    // Each test adds a file to this folder and removes it, which changes the folder's time.
    // scripts/clean.mjs can delete the folder during a run. That is no progress, and it must not end this process first.
    let changed = 0
    const progress = setInterval(() => {
      try {
        const { mtimeMs } = statSync(running)
        if (mtimeMs === changed) return
        changed = mtimeMs
        timer.refresh()
      } catch {}
    }, 1000)
    try {
      const [code] = await once(child, 'exit')
      process.exitCode = timedOut ? 1 : code ?? 1
      if (timedOut) {
        for (const file of readdirSync(running)) console.error('Timed out during', readFileSync(join(running, file), 'utf8'))
      }
    } finally {
      clearTimeout(timer)
      clearInterval(progress)
    }
  }

  try {
    if (executable) {
      env.AFTERTHOUGHT_EXE = executable
    } else {
      delete env.AFTERTHOUGHT_EXE
      await run('source build', [process.env.npm_execpath, 'run', 'build'])
      if (process.exitCode) return
      if (env.AFTERTHOUGHT_VERIFY_ENGINE) {
        // A forced stop can interrupt the test while its engine is beside Electron.
        env.ELECTRON_OVERRIDE_DIST_PATH = join(root, 'Afterthought [1] ~')
        cpSync('node_modules/electron/dist', env.ELECTRON_OVERRIDE_DIST_PATH, { recursive: true })
      }
    }

    const files = ['test/window.test.mjs']
    if (executable ? unitsWithZip : !unitsWithZip) {
      files.push('test/clean.test.mjs', 'test/deploy.test.mjs', 'test/drill.test.mjs', 'test/import.test.mjs',
        'test/personal.test.mjs', 'test/practice.test.mjs')
    }
    await run(executable ? 'extracted-app tests' : 'source tests', [...testArgs, ...files])
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 8 })
  }
}

if (import.meta.main) await runTests()
