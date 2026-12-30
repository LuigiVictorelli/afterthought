import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'

const root = realpathSync.native(join(import.meta.dirname, '..'))
export const temp = realpathSync.native(tmpdir())

// Each checkout owns one temp folder. A verification copy inside that folder belongs to the same checkout.
export const ownTemp = /[\\/]afterthought-[0-9a-f]{8}[\\/]test-proof-[^\\/]+[\\/]Afterthought \[1\] ~$/.test(root)
  ? resolve(root, '../..')
  : join(temp, 'afterthought-' + createHash('sha256').update(root).digest('hex').slice(0, 8))

export function makeTemp(kind) {
  const parent = temp.startsWith(ownTemp + sep) ? temp : ownTemp
  mkdirSync(parent, { recursive: true })
  return mkdtempSync(join(parent, `test-${kind}-`))
}
