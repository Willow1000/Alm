import { clipboard } from "electron"
import { execFile } from "node:child_process"
import fs from "node:fs"
import path from "node:path"

// How long the target gets to ask for the clipboard before it is put back.
const PASTE_SETTLE_MS = 600

/** Why text cannot be put into other windows here, or "" if it can. */
export function insertUnavailable(): string {
  if (process.platform !== "linux") return "Inserting answers is only available on Linux."
  if (process.env.XDG_SESSION_TYPE === "wayland") {
    return "Inserting answers needs an X11 session; Wayland does not allow it."
  }
  return ""
}

function pressPaste(): Promise<void> {
  // Passed as code rather than a path, so it also works from a packaged app.
  const script = fs.readFileSync(path.join(__dirname, "../assets/paste_key.py"), "utf8")
  return new Promise((resolve, reject) =>
    execFile("python3", ["-I", "-c", script], { timeout: 6000 }, (err, _out, stderr) => {
      if (!err) return resolve()
      const why = (err as any).code === "ENOENT" ? "python3 is not installed" : stderr.trim() || err.message
      reject(new Error(`Couldn't insert the answer: ${why}.`))
    })
  )
}

/**
 * Puts text into whatever field has the keyboard focus by pasting it, then
 * restores the clipboard. Pasting keeps line breaks from being pressed as
 * Enter, which would submit chat boxes and forms, and stops code editors
 * adding their own indentation and brackets.
 */
export async function insertText(text: string): Promise<void> {
  // Every format on the clipboard (text, HTML, images…), written back afterwards.
  const before = await clipboard.read().catch((): Electron.ClipboardItem[] => [])
  await clipboard.writeText(text)
  try {
    await pressPaste()
    await new Promise((r) => setTimeout(r, PASTE_SETTLE_MS))
  } finally {
    // Leave it alone if something else was copied in the meantime.
    if ((await clipboard.readText().catch(() => "")) === text) {
      if (before.length) await clipboard.write(before).catch(() => clipboard.clear())
      else clipboard.clear()
    }
  }
}
