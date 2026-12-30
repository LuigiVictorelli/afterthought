import { contextBridge, ipcRenderer } from 'electron'
import type { Bridge } from './bridge'

const channels: (keyof Bridge)[] = ['drill', 'imports', 'practice', 'coach', 'analysis']
for (const channel of channels) {
  contextBridge.exposeInMainWorld(channel, { send: (request: unknown) => ipcRenderer.invoke(channel, request) })
}
