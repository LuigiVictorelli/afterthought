import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { ownTemp } from './temp.mjs'

const pc = process.argv[2]
if (process.platform !== 'win32' || !pc) {
  console.error('On Windows, run: npm.cmd run deploy -- <Tailscale name of the PC that has the app>')
  process.exit(1)
}

const dir = join(ownTemp, 'test-deploy')
const source = join(dir, 'source')
// The clone runs its own npm and every test, so it must not inherit this run's settings or a chosen test suite.
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(npm_|AFTERTHOUGHT_)/i.test(key)))

const run = (file, ...args) => execFileSync(file, args, { stdio: 'inherit' })
const npm = (...args) => execFileSync(process.execPath, [process.env.npm_execpath, ...args], { cwd: source, env, stdio: 'inherit' })
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim()
function clean() {
  // The tests keep their files outside the clone, because Windows limits the length of a path.
  if (existsSync(join(source, 'scripts/clean.mjs'))) {
    spawnSync(process.execPath, ['scripts/clean.mjs'], { cwd: source, env, stdio: 'inherit' })
  }
  rmSync(dir, { recursive: true, force: true, maxRetries: 8 })
  // Fails if other tests of this checkout still have files here.
  try { rmdirSync(ownTemp) } catch {}
}

let next
try {
  // Find out now, not after the tests, that the other PC is off.
  run('tailscale', 'ping', '--c', '1', '--until-direct=false', pc)
  // An interrupted run can leave the folder.
  clean()
  mkdirSync(dir, { recursive: true })
  const origin = git('remote', 'get-url', 'origin')
  run('git', 'clone', '--quiet', '--branch', 'main', origin, source)
  const commit = git('-C', source, 'rev-parse', 'HEAD')
  console.log('Testing', commit)
  npm('ci')
  npm('run', 'setup')
  npm('test')
  npm('run', 'package')
  npm('run', 'verify:zip')

  if (git('ls-remote', origin, 'refs/heads/main').split('\t')[0] !== commit) {
    throw Error('main changed during the tests. Run this again.')
  }
  const built = join(source, 'dist/Afterthought-win32-x64.zip')
  const hash = createHash('sha256').update(readFileSync(built)).digest('hex')
  // Taildrop renames a file whose name is taken, so each build gets its own.
  const name = `Afterthought-${hash.slice(0, 12)}`
  const files = ['zip', 'ps1'].map(type => join(dir, `${name}.${type}`))
  renameSync(built, files[0])
  copyFileSync(join(import.meta.dirname, 'deploy.ps1'), files[1])
  run('tailscale', 'file', 'cp', ...files, `${pc}:`)
  next = `Sent ${commit}. Nothing is installed yet.\n` +
    `WARNING: The next command permanently deletes all games, results and settings in Afterthought on ${pc}. There is no backup.\n` +
    `To install, close Afterthought on ${pc} and run this there in PowerShell:\n` +
    `powershell -ExecutionPolicy Bypass -File "$HOME\\Downloads\\${name}.ps1" -Hash ${hash} -Commit ${commit}`
} finally {
  // A file that is still in use must not hide the next command or the real error.
  try { clean() } catch (error) {
    console.error(`Could not delete ${dir} yet. The next run deletes it.`, error.message)
  }
}
console.log(next)
