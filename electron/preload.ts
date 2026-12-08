import { contextBridge, ipcRenderer } from "electron"

const INVOKE = /^(config|chat|session|sessions|watch|vigilance|materials|interview|mirror|overlay|dashboard|app):[a-z]+$/
const EVENTS = /^(config|chat|session|sessions|watch|vigilance|mirror|insights|transcript|audio|dashboard):[a-z]+$|^shortcut$/

contextBridge.exposeInMainWorld("cluely", {
  invoke: (channel: string, ...args: unknown[]) => {
    if (!INVOKE.test(channel)) return Promise.reject(new Error(`Unknown channel ${channel}`))
    return ipcRenderer.invoke(channel, ...args)
  },
  on: (channel: string, callback: (payload: any) => void) => {
    if (!EVENTS.test(channel)) throw new Error(`Unknown event ${channel}`)
    const handler = (_e: unknown, payload: any) => callback(payload)
    ipcRenderer.on(channel, handler)
    return () => {
      ipcRenderer.removeListener(channel, handler)
    }
  }
})
