import { setTimeout as sleep } from 'node:timers/promises'
import { parentPort, workerData } from 'node:worker_threads'
import type { Command, Status } from './import'
import { createImporter } from './importer'
import { openLibrary } from './library'

const { file, userAgent } = workerData as { file: string; userAgent: string }
const importer = createImporter(openLibrary(file), {
  fetch, now: Date.now, userAgent, idleLimit: 60_000,
  sleep: (ms, signal) => sleep(ms, undefined, { signal })
})

function run(command: Command): Status | null {
  try {
    if (command.kind === 'start') importer.start(command.source)
    else if (command.kind !== 'status') importer[command.kind]()
    return importer.status()
  } catch {
    return null
  }
}

parentPort?.on('message', ({ id, command }: { id: number; command: Command }) => {
  parentPort?.postMessage({ id, status: run(command) })
})
