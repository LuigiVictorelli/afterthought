import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { makeTemp } from '../scripts/temp.mjs'

const source = readFileSync('.gitignore', 'utf8').split(/\r?\n/)
  .filter(line => line.startsWith('!/') && !line.endsWith('/')).map(line => line.slice(2))

test('settling deletes one checkout’s test files and keeps its work and other checkouts', t => {
  const dir = makeTemp('clean')
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 8 }))
  const temp = join(dir, 'temp')
  mkdirSync(temp)
  const env = { ...process.env, TEMP: temp, TMP: temp, TMPDIR: temp }
  const run = (cwd, ...args) => execFileSync(process.execPath, args, { cwd, env, encoding: 'utf8' }).trim()

  function checkout(name) {
    const root = join(dir, 'worktrees', name)
    for (const file of source) cpSync(file, join(root, file), { recursive: true, verbatimSymlinks: true })
    execFileSync('git', ['init', '--quiet'], { cwd: root })
    return root
  }
  function proof(root) {
    const path = run(root, '.agents/skills/verify-afterthought/clean-copy.mjs')
    const copy = join(path, 'Afterthought [1] ~')
    fill(copy)
    return { path, copy }
  }
  function fill(root) {
    for (const name of ['node_modules', 'build', 'dist']) {
      mkdirSync(join(root, name))
      writeFileSync(join(root, name, 'output'), '')
    }
  }

  const settled = checkout('settled')
  const running = checkout('running')
  const finished = proof(settled)
  const edited = proof(settled)
  const committed = proof(settled)
  const damaged = proof(settled)
  const other = proof(running)
  const nested = run(finished.copy, '--input-type=module', '-e',
    "import { makeTemp } from './scripts/temp.mjs'; console.log(makeTemp('zip'))")
  appendFileSync(join(edited.copy, 'src/main.ts'), '// edited in the copy\n')
  writeFileSync(join(edited.copy, 'src/unlisted.ts'), '')
  for (const root of [settled, running]) fill(root)
  appendFileSync(join(settled, 'src/main.ts'), '// not committed\n')
  writeFileSync(join(settled, 'src/unlisted.ts'), '')
  execFileSync('git', ['init', '--quiet'], { cwd: committed.copy })
  writeFileSync(join(damaged.path, 'index'), 'damaged')
  appendFileSync(join(other.copy, 'src/main.ts'), '// edited in the copy\n')
  const ownTemp = join(finished.path, '..')
  symlinkSync(other.path, join(ownTemp, 'test-proof-linked'), 'junction')
  const interrupted = join(ownTemp, 'test-run-interrupted')
  mkdirSync(join(interrupted, 'Afterthought [1] ~'), { recursive: true })
  const repositories = [join(ownTemp, 'test-clone'), join(ownTemp, 'test-proof-clone', 'baseline')]
  for (const path of repositories) mkdirSync(join(path, '.git'), { recursive: true })
  const notes = join(ownTemp, 'test-notes.md')
  writeFileSync(notes, '')

  const clean = () => spawnSync(process.execPath, ['scripts/clean.mjs'], { cwd: settled, env }).status
  assert.equal(clean(), 1)
  assert.ok(existsSync(join(damaged.copy, 'src/main.ts')))
  rmSync(damaged.path, { recursive: true, force: true, maxRetries: 8 })
  assert.equal(clean(), 0)

  for (const path of [finished.path, nested, interrupted]) assert.ok(!existsSync(path), path)
  for (const root of [settled, edited.copy]) {
    for (const name of ['node_modules', 'build', 'dist']) assert.ok(!existsSync(join(root, name)), join(root, name))
    assert.match(readFileSync(join(root, 'src/main.ts'), 'utf8'), /\/\/ (not committed|edited in the copy)\n$/)
    assert.ok(existsSync(join(root, 'src/unlisted.ts')))
  }
  for (const path of [notes, ...repositories, join(committed.copy, 'src/main.ts')]) assert.ok(existsSync(path), path)
  for (const root of [running, other.copy]) {
    for (const name of ['node_modules', 'build', 'dist']) assert.ok(existsSync(join(root, name, 'output')))
  }
})
