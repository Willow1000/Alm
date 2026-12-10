import { clipboard } from "electron"
import { execFile } from "node:child_process"
import fs from "node:fs"
import path from "node:path"

// How long the target gets to ask for the clipboard before it is put back.
const PASTE_SETTLE_MS = 600

/** Why text cannot be put into other windows here, or "" if it can. */
export function insertUnavailable(): string {
  if (process.platform === "win32") return ""
  if (process.platform !== "linux") return "Inserting answers is only available on Windows and Linux."
  if (process.env.XDG_SESSION_TYPE === "wayland") {
    return "Inserting answers needs an X11 session; Wayland does not allow it."
  }
  return ""
}

// Waits for the shortcut's own keys to be let go (they would combine with the
// Ctrl+V), then sends Ctrl+V to the focused window.
const WINDOWS_PASTE = `
Add-Type -Namespace Cluely -Name Keys -MemberDefinition '
[DllImport("user32.dll")] public static extern short GetAsyncKeyState(int key);
[DllImport("user32.dll")] public static extern void keybd_event(byte key, byte scan, uint flags, System.UIntPtr extra);'
$held = 0x10, 0x11, 0x12, 0x5B, 0x5C
$until = (Get-Date).AddSeconds(3)
while ((Get-Date) -lt $until -and ($held | Where-Object { [Cluely.Keys]::GetAsyncKeyState($_) -band 0x8000 })) { Start-Sleep -Milliseconds 20 }
[Cluely.Keys]::keybd_event(0x11, 0, 0, [UIntPtr]::Zero)
[Cluely.Keys]::keybd_event(0x56, 0, 0, [UIntPtr]::Zero)
[Cluely.Keys]::keybd_event(0x56, 0, 2, [UIntPtr]::Zero)
[Cluely.Keys]::keybd_event(0x11, 0, 2, [UIntPtr]::Zero)
`

function pressPasteWindows(): Promise<void> {
  // Encoded, so the script needs no quoting on the command line.
  const encoded = Buffer.from(WINDOWS_PASTE, "utf16le").toString("base64")
  return new Promise((resolve, reject) =>
    execFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded],
      { timeout: 10000, windowsHide: true },
      (err, _out, stderr) =>
        err ? reject(new Error(`Couldn't insert the answer: ${stderr.trim() || err.message}.`)) : resolve()
    )
  )
}

function pressPaste(): Promise<void> {
  if (process.platform === "win32") return pressPasteWindows()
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
