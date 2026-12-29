import { contextBridge, ipcRenderer } from 'electron'

for (const channel of ['drill', 'imports', 'practice', 'coach', 'analysis']) {
  contextBridge.exposeInMainWorld(channel, { send: (request: unknown) => ipcRenderer.invoke(channel, request) })
}
