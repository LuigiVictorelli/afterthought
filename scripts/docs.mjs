import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

const limit = 3150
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

// Codex reads skills only from .agents/skills, and Claude Code only from .claude/skills.
const skills = new Set(files.filter(file => /(?:^|\/)SKILL\.md$/i.test(file)).map(file => basename(dirname(file))))
const unread = ['.agents/skills', '.claude/skills'].flatMap(folder => [...skills].map(name => `${folder}/${name}/SKILL.md`))
  .filter(file => !existsSync(join(root, file)))
if (unread.length) {
  console.error(`An agent cannot find these skills:\n${unread.join('\n')}`)
  console.error(lstatSync(join(root, '.claude/skills'), { throwIfNoEntry: false })?.isFile()
    ? 'Git wrote the link .claude/skills as a text file. Turn on Developer Mode in Windows, run "git config core.symlinks true", delete .claude/skills and run "git checkout -- .claude/skills".'
    : 'Keep each skill in .agents/skills/<name>/SKILL.md, and keep .claude/skills as a Git link to ../.agents/skills.')
  process.exitCode = 1
}
