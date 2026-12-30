import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, rmdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { ownTemp } from './temp.mjs'

const root = join(import.meta.dirname, '..')
const outputs = ['node_modules', 'build', 'dist']
const gitDir = execFileSync('git', ['rev-parse', '--absolute-git-dir'], { cwd: root, encoding: 'utf8' }).trim()

function remove(path) {
  if (!existsSync(path)) return
  try {
    rmSync(path, { recursive: true, force: true, maxRetries: 8 })
    console.log('Deleted', path)
  } catch (error) {
    console.error('Could not delete', path, error.message)
    process.exitCode = 1
  }
}

// The index saved beside a verification copy records the source it started with.
function editedFiles(proof, copy) {
  const list = execFileSync('git', [
    'ls-files', '-z', '--modified', '--others', ...outputs.map(name => `--exclude=/${name}`)
  ], {
    cwd: copy, encoding: 'utf8',
    env: { ...process.env, GIT_DIR: gitDir, GIT_WORK_TREE: copy, GIT_INDEX_FILE: join(proof, 'index') }
  })
  return list.split('\0').filter(file => file && existsSync(join(copy, file)))
}

// .gitignore hides new source files until they are listed, so delete outputs by name and never by ignore rules.
for (const name of outputs) remove(join(root, name))

for (const name of existsSync(ownTemp) ? readdirSync(ownTemp) : []) {
  const path = join(ownTemp, name)
  if (!name.startsWith('test-')) {
    console.log('Kept', path)
    continue
  }
  const copy = join(path, 'Afterthought [1] ~')
  const edited = name.startsWith('test-proof-') && existsSync(copy) ? editedFiles(path, copy) : []
  if (edited.length) {
    for (const output of outputs) remove(join(copy, output))
    console.log('Kept', copy, 'because these files were edited there:', edited.join(', '))
  } else remove(path)
}
if (existsSync(ownTemp) && !readdirSync(ownTemp).length) rmdirSync(ownTemp)
