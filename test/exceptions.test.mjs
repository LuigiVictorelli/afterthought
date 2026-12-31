import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { findPersonal } from '../scripts/personal.mjs'
import { makeTemp } from '../scripts/temp.mjs'
import { locate, replay } from '../build/position.js'

// An exception may cover only what it is for. Each one here has its nearest cases, where the rule must still apply.

const settings = { names: ['PatMorgan'], repository: 'PatMorgan/afterthought' }
const isFound = text => findPersonal(text, settings).length > 0
// Lists every wrong case at once. The details are joined here, or the check would find them in this file.
const compare = (allowed, refused) => assert.deepEqual(
  { refused: allowed.filter(isFound), missed: refused.filter(text => !isFound(text)) }, { refused: [], missed: [] })

test('a made-up home folder is allowed only by its whole name', () => {
  const homes = [['C:\\Users', '\\'], ['C:\\\\Users', '\\\\'], ['/home', '/'], ['/Users', '/']]
  const paths = names => homes.flatMap(([home, slash]) => names.map(name => [home, name, 'work'].join(slash)))
  const longer = ['admin', 'user', 'you'].flatMap(name =>
    [' Smith', '.123', '.smith', '-2', '_2', '2', '+x', '@corp', '~1', '李'].map(rest => name + rest))
  compare([...paths(['Admin', 'user', 'you']), ['C:', 'Users', 'you. Then go on'].join('\\'), ['', 'home', 'user or '].join('/') + 'src/main.ts'],
    [...paths(longer), ...['Admin Smith', 'Admin smith\\work', 'Admin (old)\\work'].map(name => ['C:', 'Users', name].join('\\'))])
})

test('the repository’s name is allowed only as the repository', () => {
  const { repository } = settings
  compare([repository, `https://github.com/${repository}/pull/1`, `https://github.com/${repository}.git`],
    [['', 'Users', repository].join('/'), ['', 'home', repository, 'src'].join('/'), repository + 's', repository + '-notes', 'PatMorgan/other'])
})

test('a public address is allowed only as the whole address', () => {
  const allowed = [['noreply', 'github.com'], ['noreply', 'anthropic.com'], ['player', 'example.com'], ['1+dev[bot]', 'users.noreply.github.com']]
  compare(allowed.map(address => address.join('@')), [
    ...allowed.flatMap(address => ['.br', '.au', 'x', '-x.net', '.xn--p1ai'].map(rest => address.join('@') + rest)),
    ...['me.', 'x', 'x-'].map(before => before + ['noreply', 'github.com'].join('@')),
    ...['exämple.net', 'exa\u0308mple.net', 'example.com.exämple.net'].map(domain => ['player', domain].join('@'))
  ])
})

test('every file is checked by name and content, whatever its format', t => {
  const root = makeTemp('personal')
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 8 }))
  const env = { ...process.env, GITHUB_REPOSITORY: 'someone/afterthought' }
  delete env.GITHUB_EVENT_PATH
  const git = (...args) => execFileSync('git', args, { cwd: root, env })
  const write = (file, content) => {
    mkdirSync(dirname(join(root, file)), { recursive: true })
    writeFileSync(join(root, file), content)
  }
  const address = ['writer', 'chess.test'].join('@')
  const utf16 = Buffer.from('\ufeffWrite to ' + address, 'utf16le')
  mkdirSync(join(root, 'scripts'))
  copyFileSync('scripts/personal.mjs', join(root, 'scripts/personal.mjs'))
  write('sounds/plain.wav', Buffer.from([0, 1, 2, 0]))
  git('init', '--quiet')
  git('config', 'user.name', 'dev')
  git('config', 'user.email', ['dev', 'example.com'].join('@'))
  git('config', 'core.autocrlf', 'false')
  git('add', '.')
  git('commit', '--quiet', '-m', 'Start')
  git('update-ref', 'refs/remotes/origin/main', 'HEAD')
  const check = () => {
    const { stdout, stderr } = spawnSync(process.execPath, ['scripts/personal.mjs'], { cwd: root, env, encoding: 'utf8' })
    return (stdout + stderr).split('\n').filter(line => / {2}/.test(line)).map(line => line.replace(/:.*/, '')).sort()
  }
  assert.deepEqual(check(), [], 'nothing to find yet')

  write(`sounds/${address}.wav`, Buffer.from([0, 1, 2, 0]))
  write('little.txt', utf16)
  write('big.txt', Buffer.from(utf16).swap16())
  write('unmarked.txt', utf16.subarray(2))
  write('zero.txt', '\0\n' + address)
  const expected = ['big.txt', 'little.txt', 'sounds/…', 'unmarked.txt', 'zero.txt']
  // Windows needs a setting to make a link to a file.
  if (process.platform !== 'win32') {
    symlinkSync(['', 'Users', 'sam', 'missing'].join('/'), join(root, 'link'))
    expected.push('link')
  }
  assert.deepEqual(check(), expected.sort())
  git('add', '.')
  git('commit', '--quiet', '-m', 'Add files')
  git('rm', '--quiet', '-r', 'little.txt', 'big.txt', 'unmarked.txt', 'zero.txt', 'sounds', ...process.platform === 'win32' ? [] : ['link'])
  git('commit', '--quiet', '-m', 'Remove files')
  assert.equal(new Set(check()).size, 2, 'both commits still show the details')
})

const shuffle = 'g1f3 g8f6 f3g1 f6g8'.split(' ')
const recordOf = (steps, ply, drawn) => ({ ply, steps, clocks: [], times: [], name: null, drawn })

test('a repeated position of the real game scores as a draw unless it was only passed or the game was won', () => {
  const wrong = []
  for (const more of [[], ['e2e4', 'e7e5']]) {
    const steps = replay(undefined, [...shuffle, ...shuffle, ...more])
    for (const drawn of [true, false]) {
      for (const practice of steps.keys()) {
        const root = steps[practice - 1]?.fen ?? steps[3].fen
        for (let ply = 0; ply <= steps.length; ply++) {
          const { over } = locate({ root, record: recordOf(steps, practice, drawn) }, { ply, path: [] })
          const passed = ply !== practice && ply < steps.length
          const won = ply !== practice && !drawn
          const expected = ply === 8 && !passed && !won ? 'Draw' : null
          if (over !== expected) wrong.push({ moves: steps.length, practice, ply, drawn, over, expected })
        }
      }
    }
  }
  assert.deepEqual(wrong, [])
})

test('a position without enough pieces to mate is a draw even if the real game went on', () => {
  // White takes the last piece, then the kings go on.
  const bare = '8/8/8/8/8/3k4/8/K7 w - - 0 90'
  const steps = replay(bare, ['a1b1', 'd3d4', 'b1b2'])
  for (const drawn of [true, false]) {
    for (const ply of [1, 2, 3]) {
      assert.equal(locate({ root: steps[0].fen, record: recordOf(steps, 0, drawn) }, { ply, path: [] }).over, 'Draw', `ply ${ply}`)
    }
  }
})
