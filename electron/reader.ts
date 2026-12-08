import { app, nativeImage } from "electron"
import fs from "node:fs"
import path from "node:path"
import { createWorker, Worker } from "tesseract.js"

// Reading a whole screen in one piece took 2.5 seconds or more; three bands
// read side by side take about 1.5 (four took 1.2 but hold more memory).
const PARTS = 3
// Rows shared by neighbouring parts, so a line on the cut is whole in one of them.
const OVERLAP = 28

let workers: Promise<Worker[]> | null = null

function start(): Promise<Worker[]> {
  // The language data is fetched once and kept here.
  const cachePath = path.join(app.getPath("userData"), "tessdata")
  fs.mkdirSync(cachePath, { recursive: true })
  return Promise.all(Array.from({ length: PARTS }, () => createWorker("eng", 1, { cachePath })))
}

/**
 * The text read off a screen, as a note to send in place of the image itself:
 * a fraction of the size, so it is answered sooner and uses less allowance.
 */
export function screenTextNote(lines: string[]): string {
  // Bands overlap, so a line on a cut can come out twice in a row.
  const kept = lines.filter((line, i) => line !== lines[i - 1])
  return (
    "\n\nNo image this time: this is the text read off my screen, top to bottom. It can " +
    "have small reading errors, and selected options or layout may not show.\n\n" +
    kept.join("\n").slice(0, MAX_NOTE_CHARS)
  )
}

const MAX_NOTE_CHARS = 8000

/**
 * The lines of text on a screen capture, read on this machine. Lets the
 * watcher know what a screen says before deciding to spend a request on it.
 */
export async function readScreenText(jpegBase64: string): Promise<string[]> {
  workers ??= start()
  let ready: Worker[]
  try {
    ready = await workers
  } catch (err) {
    workers = null
    throw err
  }
  const image = nativeImage.createFromBuffer(Buffer.from(jpegBase64, "base64"))
  const { width, height } = image.getSize()
  const step = Math.ceil(height / PARTS)
  const texts = await Promise.all(
    ready.map((worker, i) => {
      const y = Math.max(0, i * step - OVERLAP)
      const part = image.crop({ x: 0, y, width, height: Math.min(height, (i + 1) * step + OVERLAP) - y })
      return worker.recognize(part.toPNG()).then((r) => r.data.text)
    })
  )
  return texts
    .join("\n")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
}

/** Frees the memory the reader holds; it starts again when next needed. */
export function stopReader(): void {
  const old = workers
  workers = null
  void old?.then((all) => all.forEach((w) => void w.terminate())).catch(() => {})
}
