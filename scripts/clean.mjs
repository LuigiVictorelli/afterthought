import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, readdirSync, rmdirSync, rmSync } from 'node:fs'
import { basename, join } from 'node:path'
import { ownTemp } from './temp.mjs'

const root = join(import.meta.dirname, '..')
const outputs = ['node_modules', 'build', 'dist']
const gitDir = execFileSync('git', ['rev-parse', '--absolute-git-dir'], { cwd: root, encoding: 'utf8' }).trim()

// A link can lead into another checkout, and a plain file is not something the tools made.
const isFolder = path => lstatSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false

function remove(path) {
  if (!isFolder(path)) return
  rmSync(path, { recursive: true, force: true, maxRetries: 8 })
  console.log('Deleted', path)
}

// The index saved beside a verification copy records the source it started with.
function isEdited(proof, copy) {
  return execFileSync('git', [
    'ls-files', '--modified', '--others', ...outputs.map(name => `--exclude=/${name}/`)
  ], {
    cwd: copy, encoding: 'utf8',
    env: {
      ...process.env, GIT_DIR: gitDir, GIT_WORK_TREE: copy, GIT_INDEX_FILE: join(proof, 'index'),
      // Git reads the saved copy of a link to compare it.
      GIT_OBJECT_DIRECTORY: join(proof, 'objects')
    }
  }) !== ''
}

function cleanTemp(path) {
  if (!isFolder(path)) return
  const copy = join(path, 'Afterthought [1] ~')
  const isCopy = basename(path).startsWith('test-proof-') && isFolder(copy)
  const hasRepository = ['.', ...readdirSync(path)].some(name => existsSync(join(path, name, '.git')))
  if (!hasRepository && !(isCopy && isEdited(path, copy))) return remove(path)
  if (isCopy) for (const name of outputs) remove(join(copy, name))
  console.log('Kept work in', path)
}

function attempt(action, path) {
  try {
    action(path)
  } catch (error) {
    console.error('Could not clean', path, error.message)
    process.exitCode = 1
  }
}

// .gitignore hides new source files until they are listed, so delete outputs by name and never by ignore rules.
for (const name of outputs) attempt(remove, join(root, name))
if (isFolder(ownTemp)) {
  for (const name of readdirSync(ownTemp)) {
    if (name.startsWith('test-')) attempt(cleanTemp, join(ownTemp, name))
  }
  if (!readdirSync(ownTemp).length) rmdirSync(ownTemp)
}
