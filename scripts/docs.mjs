import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const limit = 3020
const root = join(import.meta.dirname, '..')
const files = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--deduplicate'], { cwd: root, encoding: 'utf8' })
  .split('\0').filter(file => /\.md$/i.test(file) && existsSync(join(root, file)))
const counts = files.map(file => [file, readFileSync(join(root, file), 'utf8').split(/\s+/).filter(Boolean).length])
const total = counts.reduce((sum, [, words]) => sum + words, 0)

for (const [file, words] of counts) console.log(String(words).padStart(6), file)
console.log(`${String(total).padStart(6)} of ${limit} words`)
if (total > limit) {
  console.error('The docs are too long. Cut what the code, a type or a check already says before raising the limit in scripts/docs.mjs.')
  process.exitCode = 1
}
