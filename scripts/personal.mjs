import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { userInfo } from 'node:os'
import { join } from 'node:path'

const shared = 'admin|administrator|example|node|public|root|runner|runneradmin|ubuntu|user|username|vscode|you'
const publicEmail = /[\w.+[\]-]+@(?:users\.noreply\.github\.com|example\.(?:com|org|net))\b|\bnoreply@(?:anthropic|github)\.com\b/gi
const email = /[\w.+-]+@[\w-]+(?:\.[\w-]+)*\.[a-z]{2,}\b/i
const homePath = new RegExp(String.raw`(?:/Users|/home|\b[a-z]:[\\/]+Users)[\\/]+(?!(?:${shared})\b)[\w.-]+`, 'i')

// Whole words only, so a short name inside a longer word does not count.
const wordsOf = names => [...new Set(names.flatMap(name => [name, ...name.split(/[\s@.+_-]+/)]))]
  .filter(word => word.length > 3 && !new RegExp(`^(?:${shared})$`, 'i').test(word))
const anyOf = words => words.length
  ? new RegExp(`(?<![a-z])(?:${words.map(word => word.replace(/[^\w\s]/g, '\\$&')).join('|')})(?![a-z])`, 'i') : null

// Lists the line and kind of each personal detail. It never repeats the detail, because GitHub's logs are public.
export function findPersonal(text, { names, repository = '' }) {
  const name = anyOf(wordsOf(names))
  return text.split('\n').flatMap((line, i) => {
    const rest = line.replaceAll(repository || '\0', '').replace(publicEmail, '')
    const kinds = [[homePath, 'personal file path'], [email, 'email address'], [name, 'name or username']]
    return kinds.filter(([pattern]) => pattern?.test(rest)).map(([, kind]) => ({ line: i + 1, kind }))
  })
}

function check() {
  const root = join(import.meta.dirname, '..')
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 2 ** 28 })
  const setting = name => {
    try { return git('config', name).trim() } catch { return '' }
  }
  const { GITHUB_REPOSITORY, GITHUB_EVENT_PATH } = process.env
  const repository = GITHUB_REPOSITORY ?? /github\.com[:/](.+?)(?:\.git)?$/.exec(setting('remote.origin.url'))?.[1] ?? ''
  const owner = repository.split('/')[0]
  // GitHub's runner has no identity of its own, so the names also come from the owner's commits.
  const authors = git('log', '--format=%ae%x09%an').split('\n').map(line => line.split('\t'))
    .filter(([address]) => owner && address.includes(`+${owner}@`)).map(([, name]) => name)
  const names = [userInfo().username, setting('user.name'), setting('user.email').split('@')[0], owner, ...authors]

  const places = git('ls-files', '-z', '--cached', '--others', '--exclude-standard').split('\0').filter(Boolean)
    .map(file => [file, file + '\n' + readFileSync(join(root, file), 'utf8'), 1])
  for (const commit of git('log', '--format=%h', 'origin/main..HEAD').split('\n').filter(Boolean)) {
    places.push([`commit ${commit}`, git('show', '--format=%ae%n%ce%n%B', '-m', commit), 0])
  }
  const pull = GITHUB_EVENT_PATH && JSON.parse(readFileSync(GITHUB_EVENT_PATH, 'utf8')).pull_request
  if (pull) places.push(['pull request text', [pull.head.ref, pull.title, pull.body ?? ''].join('\n'), 0])

  const found = places.flatMap(([place, text, offset]) => text.slice(0, 8000).includes('\0') ? []
    : findPersonal(text, { names, repository }).map(({ line, kind }) => `${place}:${line - offset}  ${kind}`))
  if (!found.length) return
  console.error(found.join('\n'))
  console.error('This repository is public. Replace each one with made-up data, such as "player" or C:\\Users\\you. Rewrite an unpushed commit that has one.')
  process.exitCode = 1
}

if (import.meta.main) check()
