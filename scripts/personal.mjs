import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, readFileSync, readlinkSync } from 'node:fs'
import { userInfo } from 'node:os'
import { join } from 'node:path'

const shared = 'admin|administrator|example|node|public|root|runner|runneradmin|ubuntu|user|username|vscode|you'
const publicEmail = /[\w.+[\]-]+@(?:users\.noreply\.github\.com|example\.(?:com|org|net))(?![\w-]|\.\w)|\bnoreply@(?:anthropic|github)\.com\b/gi
const email = /[\w.+-]+@[\w-]+(?:\.[\w-]+)*\.[a-z]{2,}\b/i
const homePath = new RegExp(String.raw`(?:/Users|/home|\b[a-z]:[\\/]+Users)[\\/]+(?!(?:${shared})(?![\p{L}\p{N}_-]|\.\p{L}))[\p{L}\p{N}_.-]+`, 'iu')

// Whole words only, so a short name inside a longer word does not count.
const wordsOf = names => [...new Set(names.flatMap(name => [name, ...name.split(/[\s@.+_-]+/)]))]
  .filter(word => word.length > 3 && /\D/.test(word) && !new RegExp(`^(?:${shared})$`, 'i').test(word))
const anyOf = words => words.length
  ? new RegExp(`(?<![a-z])(?:${words.map(word => word.replace(/[^\w\s]/g, '\\$&')).join('|')})(?![a-z])`, 'i') : null

const kindsFor = names => [[homePath, 'personal file path'], [email, 'email address'], [anyOf(wordsOf(names)), 'name or username']]
  .filter(([pattern]) => pattern)

export const hidePersonal = (text, { names }) => kindsFor(names)
  .reduce((rest, [pattern]) => rest.replaceAll(new RegExp(pattern, `${pattern.flags}g`), '…'), text)

// Lists the line and kind of each personal detail. It never repeats the detail, because GitHub's logs are public.
export function findPersonal(text, { names, repository = '' }) {
  const kinds = kindsFor(names)
  return text.split('\n').flatMap((line, i) => {
    const rest = line.replaceAll(repository || '\0', '').replace(publicEmail, '')
    return kinds.filter(([pattern]) => pattern.test(rest)).map(([, kind]) => ({ line: i + 1, kind }))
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

  // Git stores a link as the path it points to.
  const contentOf = path => lstatSync(path).isSymbolicLink() ? readlinkSync(path) : readFileSync(path, 'utf8')
  const places = git('ls-files', '-z', '--cached', '--others', '--exclude-standard').split('\0')
    .filter(file => file && existsSync(join(root, file)))
    .map(file => [file, file + '\n' + contentOf(join(root, file)), 1])
  const event = GITHUB_EVENT_PATH ? JSON.parse(readFileSync(GITHUB_EVENT_PATH, 'utf8')) : {}
  const pull = event.pull_request
  // After a push to main, origin/main is already HEAD. The event names the commit before the push.
  const base = !pull && event.before || 'origin/main'
  for (const commit of git('log', '--format=%h', `${base}..HEAD`).split('\n').filter(Boolean)) {
    places.push([`commit ${commit}`, git('show', '--format=%ae%n%ce%n%B', '-m', commit), 0])
  }
  if (pull) places.push(['pull request text', [pull.head.ref, pull.title, pull.body ?? ''].join('\n'), 0])

  const found = places.flatMap(([place, text, offset]) => text.slice(0, 8000).includes('\0') ? []
    : findPersonal(text, { names, repository }).map(({ line, kind }) => `${hidePersonal(place, { names })}:${line - offset}  ${kind}`))
  if (!found.length) return
  console.error(found.join('\n'))
  console.error('This repository is public. Replace each one with made-up data, such as "player" or C:\\Users\\you. Rewrite an unpushed commit that has one.')
  process.exitCode = 1
}

if (import.meta.main) check()
