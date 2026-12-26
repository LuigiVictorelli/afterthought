import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// The helper belongs to the source it verifies, even when a worker starts in a subdirectory.
process.chdir(join(import.meta.dirname, '../../..'))

const git = (...args) => execFileSync('git', args, { encoding: 'utf8' })
const lines = value => value.trimEnd().split(/\r?\n/)
const expected = lines(readFileSync('.gitignore', 'utf8'))
  .filter(line => line.startsWith('!/') && !line.endsWith('/'))
  .map(line => line.slice(2)).sort()

function inventory(dir = '.') {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    if (dir === '.' && ['.git', 'node_modules', 'build', 'dist'].includes(entry.name)) return []
    if (entry.isSymbolicLink()) throw new Error('Review unexpected link before copying')
    const path = dir === '.' ? entry.name : dir + '/' + entry.name
    return entry.isDirectory() ? inventory(path) : [path]
  }).sort()
}

const visible = lines(git('ls-files', '--cached', '--others', '--exclude-standard')).sort()
for (const actual of [inventory(), visible]) {
  if (actual.join('\n') !== expected.join('\n')) {
    throw new Error('Source inventory mismatch. Review missing, unexpected and ignored files locally.')
  }
}

const proof = mkdtempSync(join(tmpdir(), 'afterthought-proof-'))
const source = join(proof, 'Afterthought [1] ~')
process.env.GIT_INDEX_FILE = join(proof, 'index')
process.env.GIT_OBJECT_DIRECTORY = join(proof, 'objects')
mkdirSync(process.env.GIT_OBJECT_DIRECTORY)
git('add', '--', ...expected)
git('checkout-index', '--all', '--prefix=' + source.replaceAll('\\', '/') + '/')
if (inventory(source).join('\n') !== expected.map(file => source + '/' + file).join('\n')) {
  throw new Error('Checkout inventory changed')
}
writeFileSync(join(proof, 'source.txt'), git('ls-files', '--stage'))
console.log(proof)
