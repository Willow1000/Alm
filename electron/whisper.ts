import { app } from "electron"
import { ChildProcess, spawn } from "node:child_process"
import fs from "node:fs"
import path from "node:path"

// Whisper takes ISO codes; the setting is free text, so accept common names.
const LANGUAGE_CODES: Record<string, string> = {
  english: "en", spanish: "es", french: "fr", german: "de", italian: "it",
  portuguese: "pt", dutch: "nl", russian: "ru", chinese: "zh", mandarin: "zh",
  japanese: "ja", korean: "ko", arabic: "ar", hindi: "hi", turkish: "tr",
  polish: "pl", swahili: "sw", hebrew: "he", swedish: "sv", indonesian: "id"
}

function languageCode(setting: string): string | null {
  const s = setting.trim().toLowerCase()
  if (!s) return null
  return LANGUAGE_CODES[s] || (/^[a-z]{2}$/.test(s) ? s : null)
}

/** The Python that `npm run setup:whisper` installs faster-whisper into. */
export const whisperPython = () =>
  path.join(app.getPath("userData"), "whisper-venv", "bin", "python")

export const whisperInstalled = () => fs.existsSync(whisperPython())

interface Waiter {
  resolve: (text: string) => void
  reject: (err: Error) => void
}

/**
 * Speech-to-text on this machine, through a long-lived Python worker running
 * faster-whisper. Nothing leaves the computer and there is no quota.
 */
export class LocalWhisper {
  private proc: ChildProcess | null = null
  private ready: Promise<void> | null = null
  private model = ""
  private waiting = new Map<number, Waiter>()
  private buffer = ""
  private nextId = 1
  private queue: { id: number; pcm: Buffer; language: string; urgent: boolean }[] = []
  private inFlight = 0

  /** Starts the worker if needed; resolves once the model is loaded. */
  start(model: string): Promise<void> {
    if (this.proc && this.ready && this.model === model) return this.ready
    this.stop()
    if (!whisperInstalled()) {
      return Promise.reject(
        new Error("Local transcription isn't set up. Run `npm run setup:whisper` once.")
      )
    }
    this.model = model
    const proc = spawn(
      whisperPython(),
      [path.join(__dirname, "../assets/whisper_server.py"), model],
      { stdio: ["pipe", "pipe", "pipe"] }
    )
    this.proc = proc
    let stderr = ""
    proc.stderr!.on("data", (chunk: Buffer) => (stderr = (stderr + chunk).slice(-2000)))

    this.ready = new Promise<void>((resolve, reject) => {
      const fail = (err: Error) => {
        if (this.proc === proc) {
          this.proc = null
          this.ready = null
        }
        for (const waiter of this.waiting.values()) waiter.reject(err)
        this.waiting.clear()
        reject(err)
      }
      proc.on("error", (err) => fail(new Error(`Couldn't start local transcription: ${err.message}`)))
      proc.on("exit", () =>
        fail(new Error(`Local transcription stopped. ${stderr.trim().split("\n").pop() || ""}`.trim()))
      )
      proc.stdout!.on("data", (chunk: Buffer) => {
        this.buffer += chunk.toString()
        let nl: number
        while ((nl = this.buffer.indexOf("\n")) >= 0) {
          const line = this.buffer.slice(0, nl)
          this.buffer = this.buffer.slice(nl + 1)
          let message: any
          try {
            message = JSON.parse(line)
          } catch {
            continue // stray library output
          }
          if ("ready" in message) {
            if (message.ready) resolve()
            else fail(new Error(`Couldn't load the Whisper model "${model}": ${message.error}`))
            continue
          }
          const waiter = this.waiting.get(message.id)
          if (!waiter) continue
          this.waiting.delete(message.id)
          if (message.error) waiter.reject(new Error(`Local transcription failed: ${message.error}`))
          else waiter.resolve(message.text || "")
        }
      })
    })
    // Callers await this themselves; this keeps an early failure from being unhandled.
    this.ready.catch(() => {})
    return this.ready
  }

  /**
   * `pcm` is 16 kHz mono signed 16-bit audio. The worker does one utterance
   * at a time, so those marked `urgent` (the other side of the call, whose
   * questions need answering) go ahead of any that are still waiting.
   */
  async transcribe(pcm: Buffer, model: string, language: string, urgent = false): Promise<string> {
    await this.start(model)
    if (!this.proc) throw new Error("Local transcription is not running.")
    const id = this.nextId++
    return new Promise<string>((resolve, reject) => {
      const done = <T>(settle: (v: T) => void) => (v: T) => {
        if (this.inFlight === id) this.inFlight = 0
        settle(v)
        this.pump()
      }
      this.waiting.set(id, { resolve: done(resolve), reject: done(reject) })
      this.queue.push({ id, pcm, language, urgent })
      this.pump()
    })
  }

  /** Hands the worker its next utterance, once it has finished the last. */
  private pump() {
    const proc = this.proc
    if (!proc || this.inFlight || !this.queue.length) return
    const at = Math.max(0, this.queue.findIndex((j) => j.urgent))
    const [job] = this.queue.splice(at, 1)
    this.inFlight = job.id
    // The worker reads the header line, then exactly that many bytes.
    proc.stdin!.write(
      Buffer.concat([
        Buffer.from(JSON.stringify({ id: job.id, bytes: job.pcm.length, language: languageCode(job.language) }) + "\n"),
        job.pcm
      ])
    )
  }

  stop(): void {
    const proc = this.proc
    this.proc = null
    this.ready = null
    this.buffer = ""
    this.queue = []
    this.inFlight = 0
    proc?.removeAllListeners("exit")
    proc?.kill()
    for (const waiter of this.waiting.values()) waiter.reject(new Error("Local transcription stopped."))
    this.waiting.clear()
  }
}
