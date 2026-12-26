import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const overallLimitMs = 168_000
const shutdownReserveMs = 10_000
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
  const deadline = performance.now() + overallLimitMs - shutdownReserveMs
  const root = mkdtempSync(join(tmpdir(), 'afterthought-tests-'))
  const env = { ...process.env, TEMP: root, TMP: root, TMPDIR: root }

  // Verification exercises the same bundles in the ZIP. Keep both playthroughs for live engine checks.
  const packaging = process.argv.includes('--packaging')
  env.AFTERTHOUGHT_WINDOW_TESTS = !executable && packaging && !env.AFTERTHOUGHT_VERIFY_ENGINE
    ? 'startup' : 'full'

  async function run(label, args) {
    const child = spawn(process.execPath, args, { env, stdio: 'inherit' })
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      console.error(`Afterthought ${label} timed out (${overallLimitMs / 1000}s overall limit including cleanup).`)
      stopTree(child)
    }, deadline - performance.now())
    try {
      const [code] = await once(child, 'exit')
      process.exitCode = timedOut ? 1 : code ?? 1
      if (timedOut) {
        for (const file of readdirSync(root)) {
          if (/^running-\d+$/.test(file)) console.error('Timed out during', readFileSync(join(root, file), 'utf8'))
        }
      }
    } finally {
      clearTimeout(timer)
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

    // Overlap unit tests with the longer packaged playthroughs during verification.
    const files = ['test/window.test.mjs']
    if (executable ? process.argv.includes('--with-unit-tests') : !packaging) {
      files.push('test/drill.test.mjs', 'test/import.test.mjs', 'test/practice.test.mjs')
    }
    await run(executable ? 'extracted-app tests' : 'source tests', [...testArgs, ...files])
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 8 })
  }
}

if (import.meta.main) await runTests()
