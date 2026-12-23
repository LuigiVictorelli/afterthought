import { contextBridge, ipcRenderer } from 'electron'

contextBridge.exposeInMainWorld('drill', {
  send: (command: unknown) => ipcRenderer.invoke('drill', command)
})
contextBridge.exposeInMainWorld('imports', {
  send: (request: unknown) => ipcRenderer.invoke('imports', request)
})
