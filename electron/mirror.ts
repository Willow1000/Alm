import fs from "node:fs"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import { Action, Insight } from "./prompts"
import { TranscriptLine } from "./sessions"

export interface MirrorMessage {
  id: string
  question?: string
  auto?: boolean
  source?: "screen" | "call"
  text: string
  done: boolean
  error?: boolean
}

export type MirrorEvent =
  | {
      type: "state"
      listening?: boolean
      audio?: boolean
      startedAt?: number | null
      watching?: boolean
      vigilant?: boolean
    }
  | { type: "insights"; items: Insight[] }
  | { type: "line"; line: TranscriptLine }
  | ({ type: "msg" } & MirrorMessage)
  | { type: "reset" }
  | { type: "clear"; ids: string[] }

export type MirrorCommand =
  | { kind: "ask"; text?: string; action?: Action; insightId?: string }
  | { kind: "listen" }
  | { kind: "watch" }
  | { kind: "revive" }
  | { kind: "reset" }

const MAX_MESSAGES = 100
const MAX_BODY_BYTES = 16 * 1024

export function lanAddress(): string {
  for (const addresses of Object.values(os.networkInterfaces())) {
    for (const a of addresses || []) {
      if (a.family === "IPv4" && !a.internal) return a.address
    }
  }
  return "127.0.0.1"
}

/**
 * Serves the assistant to a phone on the local network, so nothing has to be
 * drawn on this computer's screen. The page lives under a secret path; anyone
 * without the token gets a 404.
 */
export class Mirror {
  private server: http.Server | null = null
  private clients = new Set<http.ServerResponse>()
  private heartbeat: NodeJS.Timeout | null = null
  private port = 0
  private token = ""

  private state = {
    listening: false,
    audio: false,
    startedAt: null as number | null,
    watching: false,
    vigilant: false
  }
  private insights: Insight[] = []
  private lines: TranscriptLine[] = []
  private messages: MirrorMessage[] = []

  constructor(
    private onCommand: (command: MirrorCommand) => void,
    private onClientsChanged: () => void
  ) {}

  get running(): boolean {
    return !!this.server
  }

  get clientCount(): number {
    return this.clients.size
  }

  get url(): string {
    return `http://${lanAddress()}:${this.port}/m/${this.token}`
  }

  start(port: number, token: string): Promise<void> {
    if (this.server && port === this.port && token === this.token) return Promise.resolve()
    this.stop()
    this.port = port
    this.token = token
    const server = http.createServer((req, res) => this.handle(req, res))
    return new Promise((resolve, reject) => {
      server.once("error", (err: NodeJS.ErrnoException) =>
        reject(
          new Error(
            err.code === "EADDRINUSE" ? `Port ${port} is already in use.` : err.message
          )
        )
      )
      server.listen(port, "0.0.0.0", () => {
        this.server = server
        this.heartbeat = setInterval(() => this.write(": keep-alive\n\n"), 20000)
        resolve()
      })
    })
  }

  stop(): void {
    if (this.heartbeat) clearInterval(this.heartbeat)
    this.heartbeat = null
    for (const res of this.clients) res.end()
    this.clients.clear()
    this.server?.close()
    this.server = null
    this.onClientsChanged()
  }

  /** Records an event so late joiners get it in their snapshot, and pushes it live. */
  publish(event: MirrorEvent): void {
    if (event.type === "state") {
      const { type, ...patch } = event
      if (patch.listening && !this.state.listening) this.lines = []
      Object.assign(this.state, patch)
    } else if (event.type === "insights") {
      this.insights = event.items
    } else if (event.type === "line") {
      this.lines.push(event.line)
      this.lines.sort((a, b) => a.t - b.t)
    } else if (event.type === "msg") {
      const { type, ...message } = event
      const i = this.messages.findIndex((m) => m.id === message.id)
      if (i >= 0) this.messages[i] = { ...this.messages[i], ...message }
      else this.messages = [...this.messages, message].slice(-MAX_MESSAGES)
    } else if (event.type === "clear") {
      this.messages = this.messages.filter((m) => !event.ids.includes(m.id))
    } else {
      this.messages = []
    }
    this.write(`data: ${JSON.stringify(event)}\n\n`)
  }

  private write(chunk: string): void {
    for (const res of this.clients) res.write(chunk)
  }

  private handle(req: http.IncomingMessage, res: http.ServerResponse): void {
    const base = `/m/${this.token}`
    const url = (req.url || "").split("?")[0]
    if (!this.token || (url !== base && !url.startsWith(`${base}/`))) {
      res.writeHead(404).end()
      return
    }
    const route = url.slice(base.length)

    if (req.method === "GET" && route === "") {
      const page = fs.readFileSync(path.join(__dirname, "../assets/mirror.html"))
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "referrer-policy": "no-referrer"
      })
      res.end(page)
    } else if (req.method === "GET" && route === "/events") {
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-store",
        connection: "keep-alive"
      })
      const snapshot = {
        type: "snapshot",
        ...this.state,
        lines: this.lines,
        insights: this.insights,
        messages: this.messages
      }
      res.write(`data: ${JSON.stringify(snapshot)}\n\n`)
      this.clients.add(res)
      this.onClientsChanged()
      req.on("close", () => {
        this.clients.delete(res)
        this.onClientsChanged()
      })
    } else if (req.method === "POST" && route === "/command") {
      let body = ""
      req.on("data", (chunk) => {
        body += chunk
        if (body.length > MAX_BODY_BYTES) req.destroy()
      })
      req.on("end", () => {
        try {
          const command = JSON.parse(body)
          if (!["ask", "listen", "watch", "revive", "reset"].includes(command?.kind)) throw new Error()
          this.onCommand(command)
          res.writeHead(204).end()
        } catch {
          res.writeHead(400).end()
        }
      })
    } else {
      res.writeHead(404).end()
    }
  }
}
