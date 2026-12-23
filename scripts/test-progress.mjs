import { rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterEach, beforeEach } from 'node:test'

// Node buffers test output. Leave the current name readable even if this worker freezes.
const marker = join(tmpdir(), `running-${process.pid}`)
beforeEach(t => writeFileSync(marker, `${basename(process.argv[1])} — ${t.name}`))
afterEach(() => rmSync(marker))
