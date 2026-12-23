import { contextBridge, ipcRenderer } from 'electron'

contextBridge.exposeInMainWorld('drill', {
  send: (command: unknown) => ipcRenderer.invoke('drill', command)
})
