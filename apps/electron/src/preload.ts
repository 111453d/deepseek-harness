/**
 * Preload bridge for the DeepSeek Harness desktop shell. Exposes a minimal,
 * read-only status surface to the renderer: the backend port and liveness.
 * Context isolation stays on; the page itself talks to the backend over the
 * same HTTP/SSE channels it uses in a plain browser.
 */

import { contextBridge, ipcRenderer } from 'electron'

export interface BackendStatus {
  port: number
  pid: number | null
  alive: boolean
}

contextBridge.exposeInMainWorld('dshDesktop', {
  /** Query the supervised backend's status from the main process. */
  backendStatus: (): Promise<BackendStatus> => ipcRenderer.invoke('backend:status'),
})
