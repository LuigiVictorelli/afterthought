import { setTimeout as sleep } from 'node:timers/promises'
import { parentPort, workerData } from 'node:worker_threads'
import type { Command, Status } from './import'
import { createImporter } from './importer'
import { openLibrary } from './library'
import { localDate, type PracticeRequest } from './practice'
import type { AttemptCommand } from './practice-store'
import { createPractice } from './selector'

const { file, userAgent, engine } = workerData as { file: string; userAgent: string; engine: string }
const library = openLibrary(file)
const practice = createPractice(library.practice, engine)
const importer = createImporter(library, {
  fetch, now: Date.now, userAgent, idleLimit: 60_000,
  sleep: (ms, signal) => sleep(ms, undefined, { signal })
})

async function run(command: Command): Promise<Status> {
  if (command.kind === 'start') importer.start(command.source)
  else if (command.kind === 'retry') importer.retry()
  else if (command.kind === 'stop') {
    importer.stop()
    await importer.finished()
  }
  return importer.status()
}

export type Request =
  | { kind: 'imports'; command: Command }
  | { kind: 'practice'; command: PracticeRequest }
  | { kind: 'attempt'; command: AttemptCommand }
type Message = { kind: 'close' } | { id: number } & Request

function answer(message: Request) {
  switch (message.kind) {
    case 'imports': return run(message.command)
    case 'practice': return practice.request(message.command)
    case 'attempt': return library.practice.attempt(message.command, localDate())
  }
}

parentPort?.on('message', async (message: Message) => {
  if (message.kind === 'close') {
    importer.stop()
    await Promise.all([practice.stop(), importer.finished()])
    library.close()
    process.exit(0)
  }
  const { id } = message
  try {
    parentPort?.postMessage({ id, reply: await answer(message) })
  } catch {
    parentPort?.postMessage({ id, reply: null })
  }
})
