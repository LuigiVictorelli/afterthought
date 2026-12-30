import assert from 'node:assert/strict'
import test from 'node:test'
import { findPersonal, hidePersonal } from '../scripts/personal.mjs'

const settings = { names: ['PatMorgan', 'Pat Morgan-Lee'], repository: 'PatMorgan/afterthought' }
const kinds = text => findPersonal(text, settings).map(({ kind }) => kind)

test('finds the names, emails and home folders that identify a person', () => {
  assert.deepEqual(findPersonal('## Why\n\n**For Morgan to decide.**', settings), [{ line: 3, kind: 'name or username' }])
  for (const text of ['@PatMorgan', 'MORGAN-PC']) assert.deepEqual(kinds(text), ['name or username'], text)
  // Joined here, or the check would find them in this file.
  for (const [home, slash] of [['/Users', '/'], ['/home', '/'], ['C:\\Users', '\\'], ['"c:\\\\Users', '\\\\']]) {
    for (const user of ['sam', 'user.smith', '李明']) {
      const text = [home, user, 'games.pgn'].join(slash)
      assert.deepEqual(kinds(text), ['personal file path'], text)
    }
  }
  for (const address of [['Write to sam.fox+chess', 'mail.example.co'], ['dev', 'example.com.br']]) {
    assert.deepEqual(kinds(address.join('@')), ['email address'], address.join(' at '))
  }
})

test('hides the detail when it names the file it was found in', () => {
  assert.equal(hidePersonal('docs/PatMorgan-notes.md', settings), 'docs/…-notes.md')
  assert.equal(hidePersonal(['docs/sam', 'mail.example.co'].join('@') + '/a.txt', settings), 'docs/…/a.txt')
})

test('allows the repository, public addresses and made-up accounts', () => {
  for (const text of [
    'https://github.com/PatMorgan/afterthought/pull/52', 'Co-Authored-By: Claude <noreply@anthropic.com>',
    '123+PatMorgan@users.noreply.github.com', 'player@example.com', String.raw`C:\Users\you\games`, '/Users/<name>/games',
    'npm@11.21.3', 'Write to player@example.com.', 'organs and pathways'
  ]) assert.deepEqual(kinds(text), [], text)
})
