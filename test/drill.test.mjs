import assert from 'node:assert/strict'
import test from 'node:test'
import { advance, present } from '../build/drill.js'
import { game, moves, root } from '../build/position.js'

const ready = { kind: 'ready' }
const start = advance(ready, { kind: 'start', seconds: 5 }, 43, moves)
const lock = { kind: 'lock', uci: 'f6e4' }
const compare = { kind: 'compare', uci: 'c5c4', confidence: 0, note: 'Plan' }

test('only the first legal move strictly before the deadline counts', () => {
  assert.equal(start.deadline, 5043)
  const early = advance(start, lock, 5042.99, moves)
  assert.equal(early.first.san, 'Nxe4')
  assert.throws(() => advance(start, { ...lock, uci: 'f6f4' }, 5042, moves))
  assert.throws(() => advance(early, lock, 5042.995, moves))
  for (const time of [5043, 5044, 12000]) {
    assert.equal(advance(start, lock, time, moves).first, null)
  }
})

test('different first moves give identical calculation views and no early analysis', () => {
  const one = advance(start, lock, 50, moves)
  const two = advance(start, { ...lock, uci: 'c5c4' }, 51, moves)
  const view = state => present(state, root, moves, game)
  assert.deepEqual(view(ready), ready)
  assert.deepEqual(view(one), view(two))
  assert.deepEqual(view(one), { kind: 'calculate', root, moves, timedOut: false })
  for (const state of [ready, start, one]) {
    assert.throws(() => advance(state, { kind: 'analyze' }, 52, moves))
  }
  assert.throws(() => advance(start, compare, 52, moves))
  for (const confidence of [null, -25, '0', 1, 101]) {
    assert.throws(() => advance(one, { ...compare, confidence }, 53, moves))
  }
  assert.throws(() => advance(one, { ...compare, uci: 'a1a8' }, 54, moves))
  const saved = advance(one, compare, 90000, moves)
  assert.equal(saved.choices.confidence, 0)
  assert.equal(saved.choices.first.san, 'Nxe4')
  assert.equal(saved.choices.second.san, 'c4')
})
