import { rmSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { afterEach, beforeEach } from 'node:test'
import { temp } from './temp.mjs'

// Node buffers test output. Leave the current name readable even if this worker freezes.
const marker = join(temp, `running-${process.pid}`)
beforeEach(t => writeFileSync(marker, `${basename(process.argv[1])} — ${t.name}`))
afterEach(() => rmSync(marker, { recursive: true, maxRetries: 8 }))
