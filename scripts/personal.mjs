import { execFileSync } from 'node:child_process'
import { lstatSync, readFileSync, readlinkSync } from 'node:fs'
import { userInfo } from 'node:os'
import { join } from 'node:path'
import { TextDecoder } from 'node:util'

// Each pattern finds one whole detail, and an exception must match all of it. Nothing is allowed for how it starts or for what is beside it.
const shared = /^(?:admin|administrator|example|node|public|root|runner|runneradmin|ubuntu|user|username|vscode|you)$/i
const publicEmail = /^(?:.+@(?:users\.noreply\.github\.com|example\.(?:com|org|net))|noreply@(?:anthropic|github)\.com)$/i

const letter = String.raw`\p{L}\p{M}\p{N}`
const inFolder = String.raw`[^\s\\/:*?"'<>|\x60,;]`
// A name can go on after a space if a backslash ends it, or with a capital letter as in a full name.
const folder = String.raw`[${letter}_.-]${inFolder}*(?:(?: +${inFolder}+)+(?=\\)|(?:(?<=[${letter}]) (?-i:\p{Lu}\p{Ll})${inFolder}*)+)?`
const homePath = String.raw`(?:/Users|/home|\b[a-z]:[\\/]+Users)[\\/]+(?<folder>${folder})`
const domain = String.raw`(?:[${letter}_-]+\.)+\p{L}{2}(?:[${letter}_-]*[${letter}])?`
const email = String.raw`(?<email>[${letter}_.+[\]-]+@${domain})`

// Whole words only, so a short name inside a longer word does not count.
const wordsOf = names => [...new Set(names.flatMap(name => [name, ...name.split(/[\s@.+_-]+/)]))]
  .filter(word => word.length > 3 && /\D/.test(word) && !shared.test(word))
function patternFor({ names, repository = '' }) {
  const words = wordsOf(names).map(RegExp.escape)
  return new RegExp([
    homePath, email, repository && String.raw`(?<![\w.-])${RegExp.escape(repository)}(?![\w-])`,
    words.length && `(?<![a-z])(?<name>${words.join('|')})(?![a-z])`
  ].filter(Boolean).join('|'), 'giu')
}
function kindOf({ folder, email, name }) {
  if (folder) return !shared.test(folder.replace(/[^\p{L}\p{N}_-]+$/u, '')) && 'personal file path'
  if (email) return !publicEmail.test(email) && 'email address'
  return !!name && 'name or username'
}

export const hidePersonal = (text, settings) =>
  text.replace(patternFor(settings), (found, ...rest) => kindOf(rest.at(-1)) ? '…' : found)

// Lists the line and kind of each personal detail. It never repeats the detail, because GitHub's logs are public.
export function findPersonal(text, settings) {
  const pattern = patternFor(settings)
  return text.split('\n').flatMap((line, i) => {
    const kinds = new Set([...line.matchAll(pattern)].map(({ groups }) => kindOf(groups)).filter(Boolean))
    return [...kinds].map(kind => ({ line: i + 1, kind }))
  })
}

// Windows PowerShell writes UTF-16. Without a mark at the start, dropping the zero bytes still leaves its plain letters.
function decode(bytes) {
  const encoding = { fffe: 'utf-16le', feff: 'utf-16be' }[bytes.toString('hex', 0, 2)]
  return new TextDecoder(encoding).decode(bytes).replaceAll('\0', '')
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
  const contentOf = path => lstatSync(path).isSymbolicLink() ? readlinkSync(path) : decode(readFileSync(path))
  const places = git('ls-files', '-z', '--cached', '--others', '--exclude-standard').split('\0')
    .filter(file => file && lstatSync(join(root, file), { throwIfNoEntry: false }))
    .map(file => [file, file + '\n' + contentOf(join(root, file)), 1])
  const event = GITHUB_EVENT_PATH ? JSON.parse(readFileSync(GITHUB_EVENT_PATH, 'utf8')) : {}
  const pull = event.pull_request
  // After a push to main, origin/main is already HEAD. The event names the commit before the push.
  const base = !pull && event.before || 'origin/main'
  for (const commit of git('log', '--format=%h', `${base}..HEAD`).split('\n').filter(Boolean)) {
    places.push([`commit ${commit}`, git('show', '--text', '--format=%ae%n%ce%n%B', '-m', commit).replaceAll('\0', ''), 0])
  }
  if (pull) places.push(['pull request text', [pull.head.ref, pull.title, pull.body ?? ''].join('\n'), 0])

  const found = places.flatMap(([place, text, offset]) => findPersonal(text, { names, repository })
    .map(({ line, kind }) => `${hidePersonal(place, { names })}:${line - offset}  ${kind}`))
  if (!found.length) return
  console.error(found.join('\n'))
  console.error('This repository is public. Replace each one with made-up data, such as "player" or C:\\Users\\you. Rewrite an unpushed commit that has one.')
  process.exitCode = 1
}

if (import.meta.main) check()
