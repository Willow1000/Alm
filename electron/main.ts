import {
  app,
  BrowserWindow,
  desktopCapturer,
  dialog,
  Display,
  globalShortcut,
  ipcMain,
  Menu,
  NativeImage,
  nativeImage,
  screen,
  shell,
  Tray
} from "electron"
import { randomBytes, randomUUID } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import QRCode from "qrcode"
import { AudioCapture, normalise, pcmToWav, SourceId } from "./audio"
import {
  activeMode,
  Config,
  getConfig,
  isConfigured,
  saveConfig,
  Shortcuts,
  validAccelerator
} from "./config"
import {
  ChatTurn,
  allowanceWaitMs,
  onKeySwitch,
  onFitted,
  resetAllowance,
  onFailover,
  onUsage,
  lastGeminiModel,
  streamChat,
  testConnection,
  transcribe,
  warmUp
} from "./llm"
import { materialFromFile, materialFromLink, materialFromText } from "./materials"
import {
  answerStyleNote,
  exportFileName,
  parseSpeakers,
  sessionDocument,
  speakerLines,
  SPEAKERS_SYSTEM,
  speakersPrompt,
  TRANSLATE_SYSTEM,
  translatePrompt
} from "./meeting"
import {
  questionsFile,
  recordsRoot,
  summaryPending,
  writeNotesRecord,
  writeQuestionsSummary,
  writeRecords
} from "./records"
import { insertText, insertUnavailable } from "./insert"
import { readScreenText, screenTextNote, stopReader } from "./reader"
import {
  GUIDE_SYSTEM,
  guideNote,
  guideRequest,
  platformGuide,
  saveGuide,
  sessionMaterial
} from "./memory"
import { exactRecall, knownNames, learnAnswer, learnReply, nothingLearned, platformOf, recallNote, relabel } from "./memory"
import { Mirror, MirrorCommand } from "./mirror"
import { freeSpot, Layout, readLayout } from "./placement"
import {
  Action,
  ACTIONS,
  Insight,
  insightRequest,
  INSIGHTS_SYSTEM,
  insightsPrompt,
  NOTES_SYSTEM,
  notesPrompt,
  parseInsights,
  SPOKEN_STYLE,
  systemPrompt,
  userTurn
} from "./prompts"
import {
  deleteSession,
  getSession,
  listSessions,
  newSession,
  saveSession,
  searchSessions,
  Session,
  TranscriptLine
} from "./sessions"
import {
  answeredIn,
  answerSections,
  changedFraction,
  ChangeDetector,
  ScreenText,
  DONE_SYSTEM,
  doneCheckPrompt,
  Frame,
  keyWords,
  parseDone,
  quotedQuestions,
  sameQuestion,
  withoutRepeats,
  saysEnded,
  vigilPrompt,
  watchPrompt
} from "./watch"
import { LocalWhisper, whisperInstalled } from "./whisper"

const isDev = process.env.NODE_ENV === "development"
const DEV_URL = "http://localhost:5180"
const OVERLAY_WIDTH = 640
const MOVE_STEP = 80

/**
 * Diagnostics for "why didn't it hear me": timings, sizes and errors only,
 * never what was said or shown. Kept small by starting fresh each launch.
 */
const logFile = () => path.join(app.getPath("userData"), "cluely.log")
function log(message: string) {
  try {
    fs.appendFileSync(logFile(), `${new Date().toISOString()} ${message}\n`)
  } catch {
    // Diagnostics must never get in the way.
  }
}
onKeySwitch((from, to, why) => log(`Gemini key ${from} failed (${why.slice(0, 200)}), trying key ${to}`))
onFitted((provider, note) => log(`${provider}: request fitted to its limit, ${note}`))
onFailover((provider, why) => log(`${provider} failed (${why.slice(0, 300)}), trying the other provider`))
onUsage((model, prompt, cached) =>
  log(`${model}: ${prompt} prompt tokens${cached ? `, ${cached} from cache` : ""}`)
)

let overlay: BrowserWindow | null = null
let dashboard: BrowserWindow | null = null
let tray: Tray | null = null
let quitting = false

// The running conversation shown in the overlay. Cleared by "clear session context".
let chat: { role: "user" | "assistant"; text: string }[] = []
let chatAbort: AbortController | null = null

interface Live {
  session: Session
  /** Null while audio is toggled off; the session itself keeps running. */
  capture: AudioCapture | null
  queues: Record<SourceId, TranscribeQueue>
  /** Start of the session clock; earlier than now for a resumed session. */
  timerStart: number
  lastError: string
  insights: Insight[]
  /** Insights already acted on or auto-answered, so they are not offered again. */
  handled: Set<string>
  insightTimer: NodeJS.Timeout | null
  insightBusy: boolean
  insightDirty: boolean
  vigilTimer: NodeJS.Timeout | null
  vigilBusy: boolean
  vigilDirty: boolean
  vigilRetries: number
}
let live: Live | null = null

const whisper = new LocalWhisper()

// ---------------------------------------------------------------------------
// Windows

function load(win: BrowserWindow, route: string) {
  if (isDev) win.loadURL(`${DEV_URL}/#${route}`)
  else win.loadFile(path.join(__dirname, "../dist/index.html"), { hash: route })
}

/** Sends an event to both windows, and to the phone where it has a counterpart. */
const send = (channel: string, payload?: any) => {
  for (const win of [overlay, dashboard]) {
    if (win && !win.isDestroyed()) win.webContents.send(channel, payload)
  }
  if (channel === "session:state") {
    mirror.publish({
      type: "state",
      listening: payload.active,
      audio: payload.audio,
      startedAt: payload.timerStart
    })
  } else if (channel === "watch:state") {
    mirror.publish({ type: "state", watching: payload })
  } else if (channel === "transcript:line") {
    mirror.publish({ type: "line", line: payload })
  } else if (channel === "insights:update") {
    mirror.publish({ type: "insights", items: payload })
  } else if (channel === "chat:reset") {
    mirror.publish({ type: "reset" })
  } else if (channel === "chat:clear") {
    mirror.publish({ type: "clear", ids: payload })
  } else if (channel === "chat:auto") {
    const { source, ...message } = payload
    mirror.publish({ type: "msg", auto: true, source, ...message })
  } else if (channel === "vigilance:state") {
    mirror.publish({ type: "state", vigilant: payload })
  } else if (channel === "session:error" || channel === "watch:error") {
    mirror.publish({ type: "msg", id: randomUUID(), text: payload, done: true, error: true })
  }
}

function createOverlay() {
  const area = screen.getPrimaryDisplay().workArea
  overlay = new BrowserWindow({
    width: OVERLAY_WIDTH,
    height: 64,
    x: Math.round(area.x + (area.width - OVERLAY_WIDTH) / 2),
    y: area.y + 16,
    frame: false,
    transparent: true,
    backgroundColor: "#00000000",
    hasShadow: false,
    resizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    show: false,
    // A tool window on Windows: left out of Alt+Tab and Task View as well as the taskbar.
    ...(process.platform === "win32" ? { type: "toolbar" } : {}),
    webPreferences: { preload: path.join(__dirname, "preload.js") }
  })
  overlay.setAlwaysOnTop(true, "screen-saver")
  overlay.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
  if (process.platform === "darwin") overlay.setHiddenInMissionControl(true)
  applyInvisibility()

  load(overlay, "/")
  overlay.once("ready-to-show", () => showOverlay())
  // Dragged somewhere by hand: leave it there for a while.
  overlay.on("move", () => {
    if (Date.now() - ownMoveAt > 400) holdUntil = Date.now() + PLACE_HOLD_MS
  })
  overlay.on("close", (e) => {
    if (!quitting) {
      e.preventDefault()
      hideOverlay()
    }
  })
}

/**
 * Keeps the windows out of screen shares and recordings. The OS feature behind
 * this exists on Windows and macOS only; on Linux the call is a no-op, which is
 * what the phone mirror is for.
 */
function applyInvisibility() {
  const invisible = getConfig().invisible
  overlay?.setContentProtection(invisible)
  if (dashboard && !dashboard.isDestroyed()) dashboard.setContentProtection(invisible)
}

function showOverlay(focus = false) {
  if (!overlay) return
  ownMoveAt = Date.now()
  if (focus) {
    overlay.show()
    // Windows only hands focus to a window it already lets to the front.
    if (process.platform === "win32") overlay.moveTop()
    overlay.focus()
  } else if (!overlay.isVisible()) {
    overlay.showInactive()
  }
  overlay.setAlwaysOnTop(true, "screen-saver")
  // Windows can lose a window's exclusion from capture across hide and show.
  if (process.platform === "win32") applyInvisibility()
  syncPresence()
}

function hideOverlay() {
  overlay?.hide()
  syncPresence()
  // Going invisible in a vigilant mode means "keep watch for me": make sure a
  // session is actually running, since there is nothing left on screen to click.
  if (stealth()) ensureVigilantSession("went invisible")
}

/** Starts a session if the active mode is meant to be on watch and none is running. */
function ensureVigilantSession(why: string) {
  if (live || !activeMode(getConfig())?.vigilant) return
  log(`vigilant: starting a session (${why})`)
  toggleSession()
}

function moveOverlay(dx: number) {
  if (!overlay) return
  const b = overlay.getBounds()
  const area = screen.getDisplayMatching(b).workArea
  const x = Math.min(Math.max(b.x + dx, area.x - b.width + 80), area.x + area.width - 80)
  holdUntil = Date.now() + PLACE_HOLD_MS
  overlay.setPosition(x, b.y)
}

// ---------------------------------------------------------------------------
// Keeping out of the way
//
// The overlay floats over whatever the user is working in, so it moves itself
// off buttons, inputs and other content. Each time the screen changes and comes
// to rest, the display is read into a map of where its content is, and if the
// overlay is covering some of it, it slides to the nearest clear spot. It stays
// put while the screen is still, while it is being used, and after being
// placed by hand.

const PLACE_INTERVAL_MS = 1000
const PLACE_THUMB_WIDTH = 960
const PLACE_SETTLE_MS = 1200
// Share of the screen that has to change before the layout is read again:
// a scroll, a new page or a dialog, but not a line being typed.
const PLACE_CHANGE = 0.01
const PLACE_LOOK_GAP_MS = 5000
const PLACE_MOVE_GAP_MS = 2500
const PLACE_HOLD_MS = 20000
const GLIDE_STEPS = 10

const placeDetector = new ChangeDetector(PLACE_SETTLE_MS, PLACE_CHANGE)
let layout: { displayId: number; map: Layout } | null = null
let placeTimer: NodeJS.Timeout | null = null
let glide: NodeJS.Timeout | null = null
let placeSampling = false
let lastLookAt = 0
let lastMoveAt = 0
let holdUntil = 0
// When the app itself last moved the overlay, to tell that from a drag.
let ownMoveAt = 0

/** Whether a capture of the screen would have the overlay in it. */
const overlayInCapture = () =>
  !!overlay && overlay.isVisible() && (process.platform === "linux" || !getConfig().invisible || captureLeaks)

let aside: Promise<unknown> = Promise.resolve()

/**
 * Runs a capture with the overlay out of the picture, hiding it for a moment
 * when `hide` says the capture would otherwise include it. One at a time, so
 * one capture cannot bring the overlay back in the middle of another.
 */
function withOverlayAside<T>(hide: () => boolean, capture: () => Promise<T>): Promise<T> {
  const run = async () => {
    const stepAside = !!overlay && overlay.isVisible() && hide()
    if (stepAside) {
      ownMoveAt = Date.now()
      overlay?.hide()
      await new Promise((r) => setTimeout(r, 180))
    }
    try {
      return await capture()
    } finally {
      if (stepAside && overlay && !overlay.isDestroyed()) {
        ownMoveAt = Date.now()
        overlay.showInactive()
      }
    }
  }
  const next = aside.then(run, run)
  aside = next.catch(() => {})
  return next
}

function setOverlayBounds(bounds: Electron.Rectangle) {
  ownMoveAt = Date.now()
  overlay?.setBounds(bounds)
}

const cursorOnOverlay = () => {
  if (!overlay) return false
  const p = screen.getCursorScreenPoint()
  const b = overlay.getBounds()
  return p.x >= b.x && p.x < b.x + b.width && p.y >= b.y && p.y < b.y + b.height
}

/** Takes in a capture of a display that does not have the overlay in it. */
function noteLayout(image: NativeImage, display: Display) {
  if (!getConfig().avoidContent) return
  const small = image.getSize().width > PLACE_THUMB_WIDTH ? image.resize({ width: PLACE_THUMB_WIDTH }) : image
  const { width, height } = small.getSize()
  layout = {
    displayId: display.id,
    map: readLayout(small.toBitmap(), width, height, display.bounds.width, display.bounds.height)
  }
  lastLookAt = Date.now()
  placeDetector.seen(lastLookAt)
  schedulePlace(250)
}

async function lookAtLayout() {
  await withOverlayAside(overlayInCapture, async () => {
    if (!overlay) return
    const display = screen.getDisplayMatching(overlay.getBounds())
    const sources = await desktopCapturer.getSources({
      types: ["screen"],
      thumbnailSize: {
        width: PLACE_THUMB_WIDTH,
        height: Math.round((display.size.height * PLACE_THUMB_WIDTH) / display.size.width)
      }
    })
    const source = sources.find((s) => s.display_id === String(display.id)) || sources[0]
    if (source && !source.thumbnail.isEmpty()) noteLayout(source.thumbnail, display)
  })
}

async function placeTick() {
  if (!overlay || !overlay.isVisible() || !getConfig().avoidContent || placeSampling) return
  placeSampling = true
  try {
    const now = Date.now()
    const frame =
      latestSample && now - latestSample.at < PLACE_INTERVAL_MS ? latestSample.frame : await sampleScreen()
    if (!frame) return
    // With the watcher on, the capture it takes of a new screen is used when it
    // comes, so the overlay does not step aside twice for the same change.
    placeDetector.settleMs = watch ? watch.detector.settleMs + 1500 : PLACE_SETTLE_MS
    // Hiding the overlay to look would take the keyboard away from someone typing in it.
    const busy =
      answering() ||
      overlay.isFocused() || cursorOnOverlay() || now < holdUntil || now - lastLookAt < PLACE_LOOK_GAP_MS
    if (placeDetector.sample(frame, now, busy)) await lookAtLayout()
  } catch (err) {
    console.error("Layout check failed:", err)
  } finally {
    placeSampling = false
  }
}

/** Reconsiders where the overlay sits, shortly; calls while one is pending are folded in. */
function schedulePlace(delayMs: number) {
  if (!placeTimer) placeTimer = setTimeout(placeOverlay, delayMs)
}

function placeOverlay() {
  placeTimer = null
  if (!overlay || !overlay.isVisible() || !layout || !getConfig().avoidContent) return
  const now = Date.now()
  const wait = Math.max(lastMoveAt + PLACE_MOVE_GAP_MS, holdUntil) - now
  // Never moves out from under the pointer.
  if (wait > 0 || cursorOnOverlay()) return schedulePlace(Math.max(wait, 500))
  const bounds = overlay.getBounds()
  const display = screen.getDisplayMatching(bounds)
  if (display.id !== layout.displayId) return
  const origin = display.bounds
  const local = (r: Electron.Rectangle) => ({ ...r, x: r.x - origin.x, y: r.y - origin.y })
  const spot = freeSpot(layout.map, local(bounds), local(display.workArea))
  if (!spot) return
  lastMoveAt = now
  log(`overlay moved clear of the page content${spot.width < bounds.width ? `, narrowed to ${spot.width}px` : spot.width > bounds.width ? `, widened to ${spot.width}px` : ""}`)
  glideOverlay(spot.x + origin.x, spot.y + origin.y, spot.width)
}

/** Slides the overlay to a new position, so the eye can follow where it went. */
function glideOverlay(x: number, y: number, width = OVERLAY_WIDTH) {
  if (!overlay) return
  if (glide) clearInterval(glide)
  const from = overlay.getBounds()
  let step = 0
  glide = setInterval(() => {
    const done = !overlay || overlay.isDestroyed() || ++step >= GLIDE_STEPS
    if (overlay && !overlay.isDestroyed()) {
      const eased = 1 - (1 - step / GLIDE_STEPS) ** 3
      setOverlayBounds({
        x: Math.round(from.x + (x - from.x) * eased),
        y: Math.round(from.y + (y - from.y) * eased),
        width: Math.round(from.width + (width - from.width) * eased),
        height: overlay.getBounds().height
      })
    }
    if (done && glide) {
      clearInterval(glide)
      glide = null
    }
  }, 16)
}

function openDashboard(route: string) {
  if (dashboard && !dashboard.isDestroyed()) {
    dashboard.webContents.send("dashboard:navigate", route)
    if (dashboard.isMinimized()) dashboard.restore()
    dashboard.show()
    dashboard.focus()
    return
  }
  dashboard = new BrowserWindow({
    width: 1060,
    height: 740,
    minWidth: 780,
    minHeight: 480,
    title: "Cluely",
    backgroundColor: "#0b0b0d",
    autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, "preload.js") }
  })
  applyInvisibility()
  dashboard.on("show", () => applyInvisibility())
  dashboard.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url)
    return { action: "deny" }
  })
  load(dashboard, route)
  dashboard.on("closed", () => (dashboard = null))
}

function toggleDashboard() {
  if (dashboard && !dashboard.isDestroyed() && dashboard.isVisible() && dashboard.isFocused()) {
    dashboard.close()
  } else {
    openDashboard("/dashboard")
  }
}

// ---------------------------------------------------------------------------
// Shortcuts

/** Stealth: nothing on this screen, the phone mirror is the only display. */
const stealth = () => mirror.running && !!overlay && !overlay.isVisible()

// "always" is live whenever the app runs. "active" keys are common in other
// apps, so they are only claimed while the assistant is in use: the overlay is
// on screen, or hidden with the phone mirror on. "visible" needs the overlay.
const SHORTCUT_ACTIONS: Record<
  keyof Shortcuts,
  { scope: "always" | "active" | "visible"; run: () => void }
> = {
  toggle: {
    scope: "always",
    run: () => (overlay?.isVisible() ? hideOverlay() : showOverlay())
  },
  ask: {
    scope: "active",
    run: () => {
      if (stealth()) {
        void sendChat({ id: randomUUID(), action: "assist" }, true)
      } else {
        showOverlay(true)
        overlay?.webContents.send("shortcut", "ask")
      }
    }
  },
  answer: {
    scope: "active",
    run: () => void sendChat({ id: randomUUID(), action: "assist" }, true)
  },
  // The overlay knows what is on display, so it picks the text and calls back.
  insert: { scope: "visible", run: () => overlay?.webContents.send("shortcut", "insert") },
  session: { scope: "active", run: () => toggleSession() },
  clear: { scope: "active", run: () => resetChat() },
  left: { scope: "visible", run: () => moveOverlay(-MOVE_STEP) },
  right: { scope: "visible", run: () => moveOverlay(MOVE_STEP) },
  up: { scope: "visible", run: () => overlay?.webContents.send("shortcut", "scroll-up") },
  down: { scope: "visible", run: () => overlay?.webContents.send("shortcut", "scroll-down") },
  revive: { scope: "active", run: () => reviveWatch() }
}

// Accelerators currently claimed, and what each one does.
const claimed = new Map<string, keyof Shortcuts>()
let claimPending = false

/**
 * Claims and releases only the shortcuts that changed, and never from inside a
 * shortcut's own handler: registering a key while it is being handled makes it
 * fire again, without end.
 */
function claimShortcuts() {
  if (claimPending) return
  claimPending = true
  setImmediate(() => {
    claimPending = false
    if (quitting) return
    const visible = !!overlay && overlay.isVisible()
    const shortcuts = getConfig().shortcuts
    const wanted = new Map<string, keyof Shortcuts>()
    for (const name of Object.keys(SHORTCUT_ACTIONS) as (keyof Shortcuts)[]) {
      const { scope } = SHORTCUT_ACTIONS[name]
      const accelerator = shortcuts[name]
      const use = scope === "always" || (scope === "active" ? visible || stealth() : visible)
      if (!use || !accelerator || !validAccelerator(accelerator) || wanted.has(accelerator)) continue
      wanted.set(accelerator, name)
    }
    for (const [accelerator, name] of claimed) {
      if (wanted.get(accelerator) === name) continue
      globalShortcut.unregister(accelerator)
      claimed.delete(accelerator)
    }
    for (const [accelerator, name] of wanted) {
      if (claimed.has(accelerator)) continue
      // Taken by another app: not recorded, so it is tried again next time.
      if (globalShortcut.register(accelerator, SHORTCUT_ACTIONS[name].run)) claimed.set(accelerator, name)
    }
  })
}

/** Brings shortcuts and the tray icon in line with what is currently on screen. */
function syncPresence() {
  if (!app.isReady()) return
  const hidden = stealth()
  claimShortcuts()
  if (hidden) {
    tray?.destroy()
    tray = null
  } else if (!tray) {
    createTray()
  }
}

/**
 * Puts text into the field the user was last in. Pressing a button on the
 * overlay takes the focus, so it steps aside to hand that back first.
 */
let inserting = false
async function insertAnswer(text: string): Promise<void> {
  const problem = insertUnavailable()
  if (problem) throw new Error(problem)
  // A held shortcut repeats; one press is one insertion. Checked here, before
  // the queue below, which would otherwise run the repeats one after another.
  if (inserting) return
  inserting = true
  await withOverlayAside(
    () => !!overlay?.isFocused(),
    async () => {
      if (BrowserWindow.getFocusedWindow()) {
        throw new Error("Click the field you want the answer in, then insert again.")
      }
      await insertText(text)
    }
  ).finally(() => {
    inserting = false
  })
}

// ---------------------------------------------------------------------------
// Checking that invisibility works
//
// Hiding from capture depends on the OS (Windows 10 2004 or later, macOS), so
// rather than trust it, the app captures the screen the way a meeting app
// does, once with the overlay hidden and once with it shown, and compares the
// spot where the overlay sits. If it shows up, the user is told, and the app's
// own screen reads step the overlay aside as they do where hiding is not possible.

// Set when a check found the overlay in a capture despite protection.
let captureLeaks = false
// A pixel this much brighter or darker (0-765 scale) counts as changed...
const LEAK_PIXEL = 60
// ...and this share of the overlay's window changing, beyond what changes
// anyway with the overlay away, means it was captured. Most of the window is
// transparent around the bar, so a visible overlay changes only 10-15% of it.
const LEAK_SHARE = 0.03

const pause = (ms: number) => new Promise((done) => setTimeout(done, ms))

interface InvisibilityCheck {
  hidden: boolean
  /** Share of the overlay's area that differed with it shown, 0 to 1. */
  changed: number
  detail: string
}

async function checkInvisibility(): Promise<InvisibilityCheck> {
  if (!overlay) throw new Error("Cluely's overlay isn't open.")
  if (process.platform === "linux") {
    return { hidden: false, changed: 1, detail: "Linux has no way to hide a window from screen sharing. Use the phone mirror." }
  }
  if (!getConfig().invisible) {
    return { hidden: false, changed: 1, detail: "Make invisible is off, so Cluely shows in screen shares." }
  }
  applyInvisibility()
  const wasVisible = overlay.isVisible()
  const bounds = overlay.getBounds()
  const display = screen.getDisplayMatching(bounds)
  const grab = async () => {
    const sources = await desktopCapturer.getSources({
      types: ["screen"],
      thumbnailSize: { width: display.size.width, height: display.size.height }
    })
    const source = sources.find((s) => s.display_id === String(display.id)) || sources[0]
    if (!source || source.thumbnail.isEmpty()) throw new Error("Couldn't capture the screen to check.")
    const shot = source.thumbnail
    const sx = shot.getSize().width / display.size.width
    const sy = shot.getSize().height / display.size.height
    const rect = {
      x: Math.max(0, Math.round((bounds.x - display.bounds.x) * sx)),
      y: Math.max(0, Math.round((bounds.y - display.bounds.y) * sy)),
      width: Math.max(1, Math.round(bounds.width * sx)),
      height: Math.max(1, Math.round(bounds.height * sy))
    }
    rect.width = Math.min(rect.width, shot.getSize().width - rect.x)
    rect.height = Math.min(rect.height, shot.getSize().height - rect.y)
    return shot.crop(rect).toBitmap()
  }
  let without: Buffer
  let again: Buffer
  let withIt: Buffer
  ownMoveAt = Date.now()
  try {
    overlay.hide()
    await pause(350)
    without = await grab()
    // A second look with the overlay away measures what moves by itself (a video, a clock).
    await pause(250)
    again = await grab()
    overlay.showInactive()
    overlay.setAlwaysOnTop(true, "screen-saver")
    applyInvisibility()
    // Long enough for the window to be drawn and composited.
    await pause(700)
    withIt = await grab()
  } finally {
    if (wasVisible) {
      if (!overlay.isVisible()) overlay.showInactive()
    } else {
      overlay.hide()
    }
    syncPresence()
  }
  const differ = (a: Buffer, b: Buffer) => {
    const pixels = Math.min(a.length, b.length) / 4
    let changed = 0
    for (let i = 0; i < pixels * 4; i += 4) {
      if (Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]) > LEAK_PIXEL) changed++
    }
    return pixels ? changed / pixels : 0
  }
  const share = Math.max(0, differ(again, withIt) - differ(without, again))
  const hidden = share < LEAK_SHARE
  captureLeaks = !hidden
  log(`invisibility check: ${hidden ? "hidden" : "VISIBLE"} in capture (${Math.round(share * 100)}% of the overlay's area changed)`)
  return {
    hidden,
    changed: share,
    detail: hidden
      ? "Cluely did not show up in a capture of your screen, so screen shares won't see it."
      : process.platform === "win32"
        ? "Cluely SHOWED UP in a capture of your screen. Hiding needs Windows 10 version 2004 or later; update Windows, or use the phone mirror. If a video was playing behind the overlay, pause it and test again."
        : "Cluely SHOWED UP in a capture of your screen. Use the phone mirror, or test again with nothing moving behind the overlay."
  }
}

/** Checks invisibility when an interview starts, and warns only if it fails. */
async function checkInvisibilityQuietly() {
  try {
    const result = await checkInvisibility()
    if (!result.hidden) send("session:error", `Warning: ${result.detail}`)
  } catch (err: any) {
    log(`invisibility check FAILED: ${err?.message || err}`)
  }
}

// ---------------------------------------------------------------------------
// Screen capture

async function captureScreen(): Promise<string | undefined> {
  if (!overlay) return undefined
  const display = screen.getDisplayMatching(overlay.getBounds())
  const scale = Math.min(1, 1920 / Math.max(display.size.width, display.size.height))
  // Without content protection the overlay would cover part of the capture,
  // so step out of the way for the frame.
  return withOverlayAside(
    () => process.platform === "linux" || overlayInCapture(),
    async () => {
      try {
        const sources = await desktopCapturer.getSources({
          types: ["screen"],
          thumbnailSize: {
            width: Math.round(display.size.width * scale),
            height: Math.round(display.size.height * scale)
          }
        })
        const source =
          sources.find((s) => s.display_id === String(display.id)) || sources[0]
        if (!source || source.thumbnail.isEmpty()) return undefined
        if (!overlayInCapture()) noteLayout(source.thumbnail, display)
        return source.thumbnail.toJPEG(80).toString("base64")
      } catch (err) {
        console.error("Screen capture failed:", err)
        return undefined
      }
    }
  )
}

// ---------------------------------------------------------------------------
// Chat

function resetChat() {
  chatAbort?.abort()
  chat = []
  answered = []
  answeredWordings = []
  onDisplay = []
  lastSeenScreen = null
  screenHistory = []
  if (doneTimer) clearTimeout(doneTimer)
  if (watch) {
    watch.abort?.abort()
    watch.detector = new ChangeDetector(settleMs())
    watch.text = new ScreenText()
  }
  send("chat:reset")
}

interface ChatRequest {
  id: string
  text?: string
  action?: Action
  insightId?: string
}

// Earlier exchanges sent with a request; the live transcript carries the rest.
const CHAT_HISTORY_MESSAGES = 16

const chatModel = (cfg: Config) => (cfg.smartMode ? cfg.smartModel : cfg.chatModel)

/**
 * `external` marks a request that did not come from the overlay's own input
 * (the phone, a shortcut, an automatic answer): the overlay is told about it,
 * and errors are delivered as messages instead of thrown.
 */
async function sendChat(req: ChatRequest, external = false): Promise<string> {
  lastActivityAt = Date.now()
  const cfg = getConfig()
  const action = req.action ? ACTIONS[req.action] : null
  const insight = req.insightId ? takeInsight(req.insightId) : null
  const asked = insight?.type === "question" ? insight.text : ""
  const request =
    (action ? action.prompt : insight ? insightRequest(insight) : (req.text || "").trim()) +
    (asked ? recalled(asked) : "")
  const shown = action ? action.label : insight ? insight.text : request
  if (!request) return ""

  chatAbort?.abort()
  const abort = (chatAbort = new AbortController())
  const report = (text: string, done: boolean, error = false) => {
    mirror.publish({ type: "msg", id: req.id, question: shown, text, done, error })
    if (external) {
      overlay?.webContents.send("chat:external", { id: req.id, question: shown, text, done, error })
    }
  }
  report("", false)

  // Insights from the call are answered from the conversation alone, which is
  // fast. Something the user said to the assistant may be about the screen.
  const fromCall = !!insight && insight.type !== "command"
  const wantsScreen = cfg.includeScreen && !fromCall && (!action || action.screen)
  const image = wantsScreen ? await captureScreen() : undefined
  const frame = latestSample && Date.now() - latestSample.at < 2000 ? latestSample.frame : null
  const earlier = image ? earlierScreens(frame) : []
  if (image) keepScreen(image, frame)
  const turns: ChatTurn[] = [
    // The whole history made every request of a long session slower to start.
    ...chat.slice(-CHAT_HISTORY_MESSAGES).map((m) => ({ role: m.role, text: m.text })),
    {
      role: "user",
      text: userTurn(request + (earlier.length ? EARLIER_NOTE : ""), live?.session.transcript || []),
      imageJpegBase64: image,
      earlierImages: earlier
    }
  ]

  let text = ""
  try {
    text = await streamChat(
      cfg,
      // Automatic answers keep their own format; the style is for things asked for.
      system(cfg) + (!insight && !watch && !vigilant() ? answerStyleNote(cfg) : ""),
      turns,
      (delta) => {
        text += delta
        overlay?.webContents.send("chat:delta", { id: req.id, text })
        mirror.publish({ type: "msg", id: req.id, text, done: false })
      },
      abort.signal,
      chatModel(cfg),
      true
    )
  } catch (err: any) {
    if (abort.signal.aborted) {
      report(text || "Stopped.", true)
      return text
    }
    report(err?.message || String(err), true, true)
    if (external) return ""
    throw err
  } finally {
    if (chatAbort === abort) chatAbort = null
    if (live?.vigilDirty) scheduleVigil()
  }
  const exchange = [
    { role: "user" as const, text: shown },
    { role: "assistant" as const, text }
  ]
  chat.push(...exchange)
  live?.session.chat.push(...exchange)
  if (asked && cfg.learn) learnAnswer(platform(), asked, text, live?.session)
  report(text, true)
  return text
}

// ---------------------------------------------------------------------------
// Screen watching: answer questions as they appear or scroll into view

const WATCH_INTERVAL_MS = 600
const WATCH_THUMB_WIDTH = 384
const WATCH_MAX_FAILURES = 6
// How long after someone speaks a small screen change is put down to captions.
const SPEECH_RECENT_MS = 6000
let lastSpeechAt = 0
const MAX_REMEMBERED_QUESTIONS = 60

interface Watch {
  timer: NodeJS.Timeout
  detector: ChangeDetector
  /** The text of screens already dealt with, as read on this machine. */
  text: ScreenText
  sampling: boolean
  /** When the current sample started, to spot one that never finishes. */
  samplingSince: number
  busy: boolean
  /** When the current look started, to spot one that never finishes. */
  busySince: number
  abort: AbortController | null
  failures: number
}
let watch: Watch | null = null
// A sample or a look that has not finished after this long is stuck (a
// capture or the local reader that never answered): reset it rather than let
// watching go quiet for good.
const WATCH_STUCK_MS = 120000

// Questions and points already answered unprompted, whether they came from the
// screen or the call, so the same one is not answered twice.
let answered: string[] = []
// The same questions as they were worded in full, for recognising a repeat.
let answeredWordings: string[] = []
// Unprompted answers currently on display, by question, so each can be cleared
// once the user has dealt with it.
interface Displayed {
  messageId: string
  question: string
  source: "screen" | "call"
  at: number
  /** Set once the answered check has judged it finished; it goes after a quiet spell. */
  doneAt?: number
  /** The screen at that moment, to tell whether the user has typed any more since. */
  doneFrame?: Frame | null
}
let onDisplay: Displayed[] = []

const remember = (reply: string, messageId: string, source: "screen" | "call") => {
  const questions = answeredIn(reply)
  answered = [...answered, ...questions].slice(-MAX_REMEMBERED_QUESTIONS)
  answeredWordings = [...answeredWordings, ...quotedQuestions(reply)].slice(-MAX_REMEMBERED_QUESTIONS)
  if (source === "screen" && live) {
    const seen = (live.session.screenQuestions ||= [])
    seen.push(...quotedQuestions(reply).map((question) => ({ t: Date.now(), question })))
  }
  onDisplay.push(...questions.map((question) => ({ messageId, question, source, at: Date.now() })))
  if (getConfig().learn) learnReply(platform(), reply, Date.now(), live?.session)
}

/** Where the current session is being held, for what is learnt and recalled. */
const platform = () => live?.session.platform ?? platformOf(getConfig())

/**
 * Earlier answers worth reusing now, as a note for the model. What is being
 * asked is not known yet, so the last things the other side said stand in for it.
 */
function recalled(extra = ""): string {
  if (!getConfig().learn) return ""
  const said = (live?.session.transcript || [])
    .filter((l) => l.speaker === "them")
    .slice(-3)
    .map((l) => l.text)
    .join(" ")
  return recallNote(platform(), `${said} ${extra}`, live?.session, getConfig().provider === "groq")
}

/** True while an answer is being fetched; background requests wait their turn. */
const answering = () => !!watch?.busy || !!live?.vigilBusy || !!chatAbort

/**
 * In an interview that has been sat before, a question asked aloud in the
 * same words gets its stored answer straight away, with no request made.
 */
function reuseAtOnce(said: string): boolean {
  const l = live
  if (!l || !getConfig().learn) return false
  const hit = exactRecall(platform(), said, l.session)
  if (!hit || [...answered, ...answeredWordings].some((q) => sameQuestion(q, hit.question))) return false
  const id = randomUUID()
  const text = `### ${hit.question}\n${hit.answer}`
  send("chat:auto", { id, text, done: true, source: "call" })
  remember(text, id, "call")
  const exchange = [
    { role: "user" as const, text: "(Something in the call needed a response.)" },
    { role: "assistant" as const, text }
  ]
  chat.push(...exchange)
  l.session.chat.push(...exchange)
  log("stored answer shown at once for a question asked before")
  return true
}

// Working out where an interview is being held, when the user has not said.
// Each try is a request with a screenshot, so give up early: most sites never
// show the project, and the platform alone is enough to learn from.
const IDENTIFY_TRIES = 2
const IDENTIFY_GAP_MS = 25000
let identify: { session: string; tries: number; last: number; busy: boolean } | null = null

/**
 * Reads the platform hosting the interview, and the project it is for, off
 * the screen, so what is learnt is filed under them without the user having
 * to type either. Tried a few times, since the first screens of a session are
 * often a lobby or a blank tab. Nothing is guessed: a name is only taken when
 * the screen clearly shows it.
 */
async function identifyInterview(): Promise<void> {
  const l = live
  const cfg = getConfig()
  if (!l || !cfg.learn || !isConfigured(cfg)) return
  const session = l.session
  if (session.platform) return
  if (identify?.session !== session.id) identify = { session: session.id, tries: 0, last: 0, busy: false }
  const state = identify
  if (state.busy || state.tries >= IDENTIFY_TRIES || Date.now() - state.last < IDENTIFY_GAP_MS) return
  // An answer comes first; this can wait.
  if (answering()) return void setTimeout(() => void identifyInterview(), 4000)
  state.busy = true
  state.tries++
  state.last = Date.now()
  try {
    const image = await captureScreen()
    if (!image) return
    const known = knownNames()
    const raw = await streamChat(
      cfg,
      "You identify, from an image of someone's screen, which online platform is hosting the " +
        "interview or assessment they are taking. You only report what the screen clearly " +
        "shows, and you reply with JSON only.",
      [
        {
          role: "user",
          text:
            "Which platform is hosting this interview or assessment (the site or company running " +
            "it, such as Outlier, Handshake or Mindrift), and which project, programme or job " +
            "on that platform is it for? Go only by what is clearly visible: the address bar, " +
            "page and tab titles, logos and headings. Give names as short as they are shown, " +
            "without words like \"AI\" or \"Inc\" unless they are part of the name on screen." +
            (known.platforms.length ? `\nPlatforms I have used before; use the exact same spelling if it is one of these: ${known.platforms.join(", ")}.` : "") +
            (known.projects.length ? `\nProjects I have worked on before; use the exact same spelling if it is one of these: ${known.projects.join(", ")}.` : "") +
            "\nReply with JSON only, like {\"platform\":\"Outlier\",\"project\":\"Aether Coding\"}, " +
            "using null for anything the screen does not clearly show.",
          imageJpegBase64: image
        }
      ],
      () => {},
      AbortSignal.timeout(45000),
      chatModel(cfg)
    )
    const found = JSON.parse(raw.match(/\{[\s\S]*\}/)?.[0] || "{}")
    const name = (v: unknown) => (typeof v === "string" && !/^(null|unknown|n\/a|none)$/i.test(v.trim()) ? v.trim().slice(0, 80) : "")
    if (live !== l) return
    const platformName = session.platform || name(found.platform)
    const project = session.project || name(found.project)
    log(`interview identified (try ${state.tries}): platform ${platformName ? "found" : "not shown"}, project ${project ? "found" : "not shown"}`)
    if (platformName === (session.platform || "") && project === (session.project || "")) return
    session.platform = platformName
    session.project = project
    relabel(session.id, platformName, project)
  } catch (err: any) {
    log(`interview identify FAILED: ${err?.message || err}`)
  } finally {
    state.busy = false
    // Not there yet: look again in a while, whether or not the screen is being watched.
    if (live === l && !session.platform && state.tries < IDENTIFY_TRIES) {
      setTimeout(() => void identifyInterview(), IDENTIFY_GAP_MS + 5000)
    }
  }
}

/** First run with learning: take in what the sessions already on disk have to teach. */
/** The standing instructions, with what is known about this platform's interviews. */
const system = (cfg: Config) => systemPrompt(cfg, cfg.smartMode) + (cfg.learn ? guideNote(platform()) : "")

/** Rewrites the notes on how a platform's interviews go, from sessions held there. */
async function learnPlatform(name: string, sessions: Session[]) {
  const material = sessions
    .map(sessionMaterial)
    .filter(Boolean)
    .join("\n\n---\n\n")
    .slice(0, 9000)
  if (!material) return
  const began = Date.now()
  try {
    const notes = await streamChat(
      getConfig(),
      GUIDE_SYSTEM,
      [{ role: "user", text: guideRequest(name, material) }],
      () => {},
      AbortSignal.timeout(90000)
    )
    if (notes.trim().length < 40) return
    saveGuide(name, notes, sessions.map((s) => s.id))
    log(`learning: notes on the platform updated from ${sessions.length} session(s) in ${Date.now() - began}ms`)
  } catch (err: any) {
    log(`learning: notes on the platform FAILED: ${err?.message || err}`)
  }
}

/** Notes for each platform with saved sessions that have not been learnt from yet. */
async function learnPlatformsFromPast() {
  const cfg = getConfig()
  if (!cfg.learn || !isConfigured(cfg) || live) return
  const byPlatform = new Map<string, Session[]>()
  for (const summary of listSessions()) {
    const session = getSession(summary.id)
    if (!session?.platform?.trim()) continue
    if (platformGuide(session.platform)?.from.includes(session.id)) continue
    const key = session.platform.trim().toLowerCase()
    byPlatform.set(key, [...(byPlatform.get(key) || []), session])
  }
  for (const sessions of byPlatform.values()) {
    // A session started meanwhile gets the provider's allowance instead.
    if (live) return
    const recent = sessions.sort((a, b) => b.startedAt - a.startedAt).slice(0, 5)
    await learnPlatform(recent[0].platform!, recent)
  }
}

function learnFromPastSessions() {
  if (!getConfig().learn || !nothingLearned()) return
  let count = 0
  for (const summary of listSessions().reverse()) {
    const session = getSession(summary.id)
    if (!session) continue
    for (const m of session.chat) {
      if (m.role !== "assistant" || !/^###\s/m.test(m.text)) continue
      learnReply(session.platform || "", m.text, session.startedAt, session)
      count++
    }
  }
  log(`learning: read ${count} earlier answers from saved sessions`)
}

/** An unprompted reply, less any part of it that repeats an earlier answer. */
const fresh = (reply: string, partial: boolean) =>
  withoutRepeats(reply, [...answered, ...answeredWordings], partial)

const DONE_MIN_AGE_MS = 4000
// Being judged finished is not enough to take an answer away: the user must
// also have stopped speaking or typing for this long, since a pause in the
// middle of an answer looks finished too.
const DONE_QUIET_MS = 6000
let confirmTimer: NodeJS.Timeout | null = null
let meSpeaking = false
let lastMeSpeechAt = 0
let doneTimer: NodeJS.Timeout | null = null
let doneBusy = false
let doneAgain: boolean | null = null

/** Checks soon whether the user has answered what is on display. */
function scheduleDoneCheck(withScreen: boolean, delayMs: number) {
  if (!onDisplay.length) return
  if (doneTimer) clearTimeout(doneTimer)
  doneTimer = setTimeout(() => void checkDone(withScreen), delayMs)
}

/**
 * Asks, as its own narrow question, which displayed answers the user has now
 * dealt with, and clears those. Kept apart from answering because deciding
 * both at once made the model clear things too eagerly.
 */
// The text last read off the screen on this machine, for the local done check.
let lastScreenLines: { lines: string[]; at: number } | null = null
const SCREEN_LINES_FRESH_MS = 15000
// Share of a question's key words that must still be read on screen for it to
// count as still there. Low on purpose: reading errors drop words, and an
// answer cleared too soon is worse than one left up a little longer.
const STILL_SHOWN = 0.4

/**
 * Which screen questions are no longer on screen, judged from text read on
 * this machine, so the check costs no request. Null when there is no fresh
 * reading to go by.
 */
function goneFromScreen(items: Displayed[]): Set<Displayed> | null {
  if (!lastScreenLines || Date.now() - lastScreenLines.at > SCREEN_LINES_FRESH_MS) return null
  const onScreen = keyWords(lastScreenLines.lines.join(" "))
  if (onScreen.size < 10) return null
  const gone = new Set<Displayed>()
  for (const item of items) {
    const words = [...keyWords(item.question)]
    if (!words.length) continue
    const found = words.filter((w) => onScreen.has(w)).length
    if (found / words.length < STILL_SHOWN) gone.add(item)
  }
  return gone
}

async function checkDone(withScreen: boolean) {
  if (doneBusy) {
    doneAgain = doneAgain || withScreen
    return
  }
  // An answer on its way is not held up by tidying away old ones.
  if (answering()) return scheduleDoneCheck(withScreen, 1500)
  // What allowance the provider has goes to answers first.
  const wait = allowanceWaitMs(getConfig())
  if (wait > 0) return scheduleDoneCheck(withScreen, Math.min(wait, 60000) + 3000)
  // Speech can only settle questions asked in the call, and a screen change
  // only ones that were on screen; mixing them made unrelated answers vanish.
  // Something that has only just appeared cannot have been answered yet.
  const items = onDisplay.filter(
    (i) => i.source === (withScreen ? "screen" : "call") && Date.now() - i.at > DONE_MIN_AGE_MS
  )
  if (!items.length) return
  // Screen questions: with the screen's text read here, a question is done once
  // it has left the screen, and asking the AI would cost a request per change.
  const local = withScreen && getConfig().readLocally ? goneFromScreen(items) : null
  if (local) {
    log(`answered check (read here, no request): ${local.size} of ${items.length} gone from screen`)
    for (const item of items) {
      if (!local.has(item)) {
        delete item.doneAt
        delete item.doneFrame
      } else if (!item.doneAt) {
        item.doneAt = Date.now()
        item.doneFrame = await sampleScreen().catch((): null => null)
      }
    }
    scheduleConfirm(DONE_QUIET_MS)
    return
  }
  doneBusy = true
  const began = Date.now()
  try {
    const cfg = getConfig()
    // The conversation since the first of these came up, with a marker where
    // each answer appeared, so "after the answer was shown" is unambiguous.
    const since = Math.min(...items.map((i) => i.at)) - 20000
    const events = [
      ...(live?.session.transcript || [])
        .filter((l) => l.t >= since)
        .map((l) => ({ t: l.t, text: `${l.speaker === "me" ? "Me" : "Them"}: ${l.text}` })),
      ...items.map((i) => ({ t: i.at, text: `[An answer was put on display for: ${i.question}]` }))
    ].sort((a, b) => a.t - b.t)
    const image = withScreen && cfg.includeScreen ? await captureScreen() : undefined
    const raw = await streamChat(
      cfg,
      DONE_SYSTEM,
      [
        {
          role: "user",
          text: doneCheckPrompt(
            items.map((i) => ({ question: i.question, source: i.source })),
            events.map((e) => e.text).join("\n"),
            !!image
          ),
          imageJpegBase64: image
        }
      ],
      () => {},
      AbortSignal.timeout(45000)
    )
    const finished = new Set(parseDone(raw, items.length).map((n) => items[n]))
    log(`answered check in ${Date.now() - began}ms: ${finished.size} of ${items.length} done`)
    for (const item of items) {
      if (!finished.has(item)) {
        // Judged unfinished after all: an earlier verdict no longer stands.
        delete item.doneAt
        delete item.doneFrame
      } else if (!item.doneAt) {
        item.doneAt = Date.now()
        item.doneFrame = withScreen ? await sampleScreen().catch((): null => null) : null
      }
    }
    scheduleConfirm(DONE_QUIET_MS)
  } catch (err: any) {
    log(`answered check FAILED after ${Date.now() - began}ms: ${err?.message || err}`)
  } finally {
    doneBusy = false
    if (doneAgain !== null) {
      const again = doneAgain
      doneAgain = null
      scheduleDoneCheck(again, 300)
    }
  }
}

function scheduleConfirm(delayMs: number) {
  if (confirmTimer) clearTimeout(confirmTimer)
  confirmTimer = setTimeout(() => void confirmDone(), delayMs)
}

/**
 * Clears the answers judged finished, provided the user has been quiet since:
 * nothing more said for a spoken answer, nothing more typed for one on screen.
 * Any that were still being worked on are judged again from scratch.
 */
async function confirmDone() {
  confirmTimer = null
  const now = Date.now()
  const due = onDisplay.filter((i) => i.doneAt && now - i.doneAt >= DONE_QUIET_MS - 100)
  if (onDisplay.some((i) => i.doneAt && !due.includes(i))) scheduleConfirm(1000)
  if (!due.length) return
  const frame = due.some((i) => i.doneFrame) ? await sampleScreen().catch((): null => null) : null
  const settled = new Set<Displayed>()
  for (const item of due) {
    const spoke = (meSpeaking && !!live?.capture) || lastMeSpeechAt > item.doneAt!
    const typed =
      !!item.doneFrame &&
      (!frame || (watch ? watch.detector.differs(item.doneFrame, frame) : changedFraction(item.doneFrame, frame) > 0.001))
    if (spoke || typed) {
      delete item.doneAt
      delete item.doneFrame
      log(`answer kept: still ${spoke ? "speaking" : "typing"} after it was judged finished`)
      scheduleDoneCheck(item.source === "screen", DONE_QUIET_MS)
    } else {
      settled.add(item)
    }
  }
  if (!settled.size) return
  onDisplay = onDisplay.filter((i) => !settled.has(i))
  // A message goes once every question it answered is done.
  const cleared = [...new Set([...settled].map((i) => i.messageId))].filter(
    (id) => !onDisplay.some((i) => i.messageId === id)
  )
  log(`cleared ${cleared.length} answer(s) after ${DONE_QUIET_MS}ms of quiet`)
  if (cleared.length) send("chat:clear", cleared)
}

// The most recent sample, so the two things that keep an eye on the screen
// do not each capture it.
let latestSample: { frame: Frame; at: number } | null = null

/** A small capture of the overlay's display, with the overlay itself masked out. */
async function sampleScreen(): Promise<Frame | null> {
  const frame = await takeSample()
  if (frame) latestSample = { frame, at: Date.now() }
  return frame
}

async function takeSample(): Promise<Frame | null> {
  if (!overlay) return null
  const bounds = overlay.getBounds()
  const display = screen.getDisplayMatching(bounds)
  const scale = WATCH_THUMB_WIDTH / display.size.width
  const sources = await desktopCapturer.getSources({
    types: ["screen"],
    thumbnailSize: {
      width: WATCH_THUMB_WIDTH,
      height: Math.round(display.size.height * scale)
    }
  })
  const source = sources.find((s) => s.display_id === String(display.id)) || sources[0]
  if (!source || source.thumbnail.isEmpty()) return null
  const { width, height } = source.thumbnail.getSize()
  return {
    data: source.thumbnail.toBitmap(),
    width,
    height,
    mask: overlay.isVisible()
      ? {
          x: Math.floor((bounds.x - display.bounds.x) * scale) - 1,
          y: Math.floor((bounds.y - display.bounds.y) * scale) - 1,
          width: Math.ceil(bounds.width * scale) + 2,
          height: Math.ceil(bounds.height * scale) + 2
        }
      : null
  }
}

async function watchTick() {
  const w = watch
  if (!w) return
  const now = Date.now()
  if (w.busy && now - w.busySince > WATCH_STUCK_MS) {
    log(`screen check stuck for ${Math.round((now - w.busySince) / 1000)}s, starting over`)
    w.abort?.abort()
    w.abort = null
    w.busy = false
    stopReader()
    w.detector.retry(now, 0)
  }
  if (w.sampling && now - w.samplingSince > WATCH_STUCK_MS) {
    log("screen sample stuck, starting over")
    w.sampling = false
  }
  if (w.sampling) return
  w.sampling = true
  w.samplingSince = now
  try {
    const frame = await sampleScreen()
    // One unprompted answer at a time: wait out a response to the call too.
    // Nor is there any point reading the screen while the provider is refusing
    // requests: the change keeps until it has allowance again.
    const busy = w.busy || !!live?.vigilBusy || allowanceWaitMs(getConfig()) > 0
    const speechRecent = !!live && Date.now() - lastSpeechAt < SPEECH_RECENT_MS
    if (frame && watch === w && w.detector.sample(frame, Date.now(), busy, speechRecent)) {
      log(`screen changed and has been still for ${w.detector.settleMs}ms, reading it`)
      void answerScreen(w)
    }
  } catch (err) {
    console.error("Screen watch sample failed:", err)
  } finally {
    w.sampling = false
  }
}

/**
 * How long the screen must be still before it is looked at. Reading it locally
 * takes over a second and starts again if the screen moves meanwhile, which
 * already proves it has settled, so the wait before it can be short.
 */
const settleMs = () => {
  const cfg = getConfig()
  return cfg.readLocally ? Math.min(cfg.screenSettleMs, 1000) : cfg.screenSettleMs
}

// Share of the screen that must change during a local read for it to count as moved.
const MOVED_WHILE_READING = 0.01

// Screens seen lately, so a question can be answered from a passage that has
// since been scrolled out of view.
// Each one costs as much as the screen itself, so only the latest is sent.
const EARLIER_SCREENS = 1
const EARLIER_SCREENS_MS = 5 * 60000
// Less different than this from a newer screen, and it adds nothing.
const SAME_SCREEN_BELOW = 0.02
let screenHistory: { image: string; frame: Frame | null; at: number }[] = []

function keepScreen(image: string, frame: Frame | null) {
  if (frame) {
    screenHistory = screenHistory.filter((s) => !s.frame || changedFraction(s.frame, frame) >= SAME_SCREEN_BELOW)
  }
  screenHistory.push({ image, frame, at: Date.now() })
  if (screenHistory.length > EARLIER_SCREENS * 2) screenHistory.shift()
}

/** Recent screens that differ from the current one, oldest first. */
function earlierScreens(now: Frame | null): string[] {
  const since = Date.now() - EARLIER_SCREENS_MS
  return screenHistory
    .filter((s) => s.at >= since && (!now || !s.frame || changedFraction(s.frame, now) >= SAME_SCREEN_BELOW))
    .slice(-EARLIER_SCREENS)
    .map((s) => s.image)
}

const EARLIER_NOTE =
  "\n\nThe images before the last one show what my screen had on it shortly before, " +
  "oldest first, such as a passage I have since scrolled past. The last image is my " +
  "screen now. Questions on screen now may be about material in those earlier images: use it."

// Reading a screen locally takes 1-3 seconds; this long means the reader is stuck.
const LOCAL_READ_LIMIT_MS = 20000

// When the screen was last taken to say the interview is over, so it is said once.
let endedNoticeAt = 0

// Whether the local reader last failed, so its failure is logged once.
let readerDown = false

async function answerScreen(w: Watch) {
  w.busy = true
  w.busySince = Date.now()
  const abort = (w.abort = new AbortController())
  const id = randomUUID()
  const cfg = getConfig()
  const began = Date.now()
  let text = ""
  // Most looks find nothing new, so hold the reply back until it is clearly an answer.
  const isAnswer = () => text.trim().length >= 5 && !/^\s*(NONE|ENDED)\b/i.test(text)
  let raw = ""
  try {
    // The sample that prompted this look is moments old; taking another only adds delay.
    const seen =
      latestSample && Date.now() - latestSample.at < 1000
        ? latestSample.frame
        : await sampleScreen().catch((): null => null)
    const image = await captureScreen()
    if (!image) throw new Error("Couldn't capture the screen.")
    const earlier = earlierScreens(seen)
    keepScreen(image, seen)
    // Read the text here first: a request is only worth making once the screen
    // has stopped moving and says something new that asks for an answer.
    let lines: string[] | null = null
    let asks = ""
    // Groq counts an image as much as a page of text against a small allowance,
    // so a screen that read cleanly goes to it as text.
    let asText = false
    if (cfg.readLocally) {
      try {
        lines = await Promise.race([
          readScreenText(image),
          pause(LOCAL_READ_LIMIT_MS).then((): never => {
            // A reader that hangs would hold up every look after it: start it afresh.
            stopReader()
            throw new Error(`no result within ${LOCAL_READ_LIMIT_MS / 1000}s`)
          })
        ])
      } catch (err: any) {
        if (!readerDown) log(`reading the screen locally FAILED, sending screens unread: ${err?.message || err}`)
        readerDown = true
      }
      if (abort.signal.aborted) return
      if (lines) {
        readerDown = false
        lastScreenLines = { lines, at: Date.now() }
        const now = await sampleScreen().catch((): null => null)
        // A blinking cursor or a ticking clock is not movement; a scroll is.
        if (seen && now && changedFraction(seen, now) > MOVED_WHILE_READING) {
          // Still scrolling or loading; the watcher comes back once it is still.
          log(`screen moved while being read (${Date.now() - began}ms), not sent yet`)
          w.detector.retry(Date.now(), 0)
          return
        }
        const verdict = w.text.judge(lines)
        if (!verdict.unreadable && !verdict.asks.length) {
          w.text.note(lines)
          log(`screen read locally in ${Date.now() - began}ms: no new question text, not sent`)
          scheduleDoneCheck(true, 200)
          return
        }
        asks = verdict.asks.join(" ")
        asText = !verdict.unreadable && cfg.provider === "groq"
        log(
          `screen read locally in ${Date.now() - began}ms: ${
            verdict.unreadable ? "too little text to judge" : `${verdict.asks.length} new lines that ask something`
          }, sending${asText ? " as text" : ""}`
        )
      }
    }
    lastSeenScreen = seen
    await streamChat(
      cfg,
      // Nothing is being listened to (always so on Windows), so these answers
      // are read, not spoken: the speaking style would only cost tokens.
      live?.capture ? system(cfg) : system(cfg).replace(SPOKEN_STYLE, ""),
      [
        ...chat.slice(-CHAT_HISTORY_MESSAGES).map((m) => ({ role: m.role, text: m.text })),
        {
          role: "user",
          text: userTurn(
            watchPrompt(answered) +
              (asText && lines ? screenTextNote(lines) : earlier.length ? EARLIER_NOTE : "") +
              recalled(asks),
            live?.session.transcript || []
          ),
          imageJpegBase64: asText ? undefined : image,
          earlierImages: asText ? undefined : earlier
        }
      ],
      (delta) => {
        raw += delta
        text = fresh(raw, true)
        if (isAnswer()) send("chat:auto", { id, text, done: false, source: "screen" })
      },
      abort.signal,
      chatModel(cfg),
      true
    )
    w.failures = 0
    if (saysEnded(raw)) {
      // Said, not acted on: a page between sections can look like the end, and
      // stopping there would leave the rest unanswered. Watching a still screen
      // costs nothing, so it carries on until the user presses Stop.
      log(`screen checked in ${Date.now() - began}ms -> looks like the interview is over, still watching`)
      if (lines) w.text.note(lines)
      if (Date.now() - endedNoticeAt > 10 * 60000) {
        endedNoticeAt = Date.now()
        send("session:error", "The screen looks like the interview is over. Cluely is still reading the screen: press Stop when you're done.")
      }
      return
    }
    const shown = isAnswer()
    text = fresh(raw, false)
    if (lines) {
      if (/^\s*NONE\b/i.test(raw)) w.text.note(lines)
      else w.text.noteAnswered(lines, [...answered, ...answeredWordings, ...answerSections(raw).map((s) => s.question)])
    }
    // What was on its way turned out to be a repeat: take it back.
    if (shown && !isAnswer()) send("chat:clear", [id])
    log(
      `screen checked in ${Date.now() - began}ms -> ${
        isAnswer() ? "answered" : /^\s*NONE\b/i.test(raw) ? "nothing new" : "only repeats, dropped"
      }`
    )
    // The screen changed, so an earlier question may have been answered or left.
    scheduleDoneCheck(true, 200)
    void identifyInterview()
    if (!isAnswer()) return
    lastActivityAt = Date.now()
    send("chat:auto", { id, text, done: true, source: "screen" })
    remember(text, id, "screen")
    const exchange = [
      { role: "user" as const, text: "(New questions appeared on my screen.)" },
      { role: "assistant" as const, text }
    ]
    chat.push(...exchange)
    live?.session.chat.push(...exchange)
  } catch (err: any) {
    if (abort.signal.aborted) return
    const message = err?.message || String(err)
    const wait = allowanceWaitMs(getConfig())
    if (wait > 0) {
      // Out of allowance rather than broken: look again once there is some.
      log(`screen check put off ${Math.ceil(wait / 1000)}s, provider at its limit: ${message.slice(0, 120)}`)
      w.detector.retry(Date.now(), Math.min(wait, 60000) + 500)
      return
    }
    w.failures++
    log(`screen check FAILED after ${Date.now() - began}ms (${w.failures} in a row): ${message}`)
    if (w.failures < WATCH_MAX_FAILURES) {
      // Usually a busy or slow provider: the screen still needs looking at, so
      // try again shortly instead of giving up on watching.
      w.detector.retry(Date.now(), 2500 * w.failures)
      if (w.failures === 2) reportSessionError(message)
    } else if (vigilant()) {
      // A vigilant session must come back on its own once the connection or
      // the provider does, so keep looking, just much less often.
      w.detector.retry(Date.now(), 30000)
      if (w.failures === WATCH_MAX_FAILURES) {
        send("session:error", `Still can't check the screen (${message}) Retrying every 30 seconds.`)
      }
    } else {
      // Failing every time; stop spending requests and say why.
      setWatching(false)
      send("watch:error", message)
    }
  } finally {
    // A revive may have replaced this look with a newer one: leave that be.
    if (w.abort === abort) {
      w.busy = false
      w.abort = null
    }
    // Something may have been said while the screen was being answered.
    if (live?.vigilDirty) scheduleVigil()
  }
}

/**
 * Starts reading the screen again by hand, for when a rate limit has reset
 * but the watcher has not noticed: it may still be holding off for the time
 * the provider gave, or have given up after failing too often. Forgets those
 * waits, turns watching back on, and looks at the screen straight away.
 */
function reviveWatch() {
  resetAllowance()
  try {
    if (!watch) setWatching(true)
  } catch (err: any) {
    send("watch:error", err?.message || String(err))
    return
  }
  const w = watch!
  w.failures = 0
  // A look already under way may be stuck waiting on the old limit: start over.
  w.abort?.abort()
  w.busy = false
  log("screen reading revived by hand")
  send("watch:revived")
  void answerScreen(w)
}

function setWatching(on: boolean) {
  if (on === !!watch) return
  if (on) {
    if (!isConfigured(getConfig())) {
      throw new Error("Add an API key in Settings before watching the screen.")
    }
    lastActivityAt = Date.now()
    watch = {
      timer: setInterval(watchTick, WATCH_INTERVAL_MS),
      detector: new ChangeDetector(settleMs()),
      text: new ScreenText(),
      sampling: false,
      samplingSince: 0,
      busy: false,
      busySince: 0,
      abort: null,
      failures: 0
    }
  } else if (watch) {
    clearInterval(watch.timer)
    watch.abort?.abort()
    watch = null
    stopReader()
  }
  send("watch:state", !!watch)
}

// ---------------------------------------------------------------------------
// Live sessions

/** Transcribes one source's utterances in order, batching any that pile up. */
class TranscribeQueue {
  private pending: { pcm: Buffer; t: number }[] = []
  private running: Promise<void> | null = null

  constructor(private handle: (pcm: Buffer, t: number) => Promise<void>) {}

  push(pcm: Buffer, t: number) {
    this.pending.push({ pcm, t })
    if (!this.running) {
      this.running = this.drain().finally(() => (this.running = null))
    }
  }

  idle(): Promise<void> {
    return this.running || Promise.resolve()
  }

  private async drain() {
    while (this.pending.length) {
      const batch = this.pending.splice(0)
      await this.handle(Buffer.concat(batch.map((b) => b.pcm)), batch[0].t)
    }
  }
}

function sessionState() {
  return {
    active: !!live,
    audio: !!live?.capture,
    timerStart: live?.timerStart ?? null,
    transcript: live?.session.transcript ?? [],
    insights: live?.insights ?? []
  }
}

function reportSessionError(message: string) {
  log(`session error: ${message}`)
  if (!live || live.lastError === message) return
  live.lastError = message
  send("session:error", message)
}

/** Live listening uses PulseAudio/PipeWire, so it exists on Linux only. */
const canListen = process.platform === "linux"

function startSession(resumeId?: string) {
  if (live) return
  const cfg = getConfig()
  // Listening needs PulseAudio/PipeWire, so elsewhere (Windows) a session
  // watches and answers the screen only.
  if (!canListen) {
    if (!isConfigured(cfg)) throw new Error("Add an API key in Settings before starting.")
  } else if (cfg.transcriber === "local") {
    if (!whisperInstalled()) {
      throw new Error("Local transcription isn't set up. Run `npm run setup:whisper`, or switch transcription to Gemini in Settings.")
    }
    // Load the model now so the first utterance isn't kept waiting for it.
    whisper.start(cfg.whisperModel).catch((err) => reportSessionError(err.message))
  } else if (!cfg.geminiApiKey) {
    throw new Error("Transcribing with Gemini needs an API key. Add one in Settings, or switch transcription to Local.")
  }

  log(`session start${resumeId ? " (resumed)" : ""}`)
  lastActivityAt = Date.now()
  warmUp(cfg)
  const resumed = resumeId ? getSession(resumeId) : null
  const session = resumed || newSession()
  if (!resumed) {
    const mode = activeMode(cfg)
    session.modeId = mode?.id
    session.role = mode?.details?.role || ""
    session.company = mode?.details?.company || ""
    session.aiInterviewer = mode?.details?.interviewer === "ai"
    session.interviewerName = mode?.details?.interviewerName || ""
    session.platform = platformOf(cfg)
    session.project = mode?.details?.project?.trim() || ""
  }
  const elapsed = resumed?.endedAt ? resumed.endedAt - resumed.startedAt : 0
  session.endedAt = null

  const queueFor = (speaker: SourceId) =>
    new TranscribeQueue(async (pcm, t) => {
      const seconds = (pcm.length / 32000).toFixed(1)
      const began = Date.now()
      try {
        const cfg = getConfig()
        const local = cfg.transcriber === "local"
        const audio = normalise(pcm)
        const text = local
          ? await whisper.transcribe(audio, cfg.whisperModel, cfg.audioLanguage, speaker === "them")
          : await transcribe(cfg, pcmToWav(audio))
        log(
          `transcribed ${speaker} ${seconds}s in ${Date.now() - began}ms via ${
            local ? `local whisper ${cfg.whisperModel}` : lastGeminiModel
          } -> ${text.length} chars`
        )
        if (!text) return
        // Room noise comes out as a word or two of mine; that is not the interview going on.
        if (speaker === "them" || text.split(/\s+/).length >= 4) lastActivityAt = Date.now()
        const line = { t, speaker, text }
        session.transcript.push(line)
        session.transcript.sort((a, b) => a.t - b.t)
        send("transcript:line", line)
        translateLine(session, line)
        if (speaker === "them") reuseAtOnce(text)
        // Only what the other side says can need a response; checking after
        // each of my own lines cost a request for nothing.
        if (vigilant()) {
          if (speaker === "them") scheduleVigil()
        } else scheduleInsights()
        // What I just said may have been my answer to something on display.
        if (speaker === "me") scheduleDoneCheck(false, 2500)
      } catch (err: any) {
        log(`transcribe ${speaker} ${seconds}s FAILED after ${Date.now() - began}ms: ${err?.message || err}`)
        reportSessionError(err?.message || String(err))
      }
    })

  live = {
    session,
    capture: null,
    queues: { them: queueFor("them"), me: queueFor("me") },
    timerStart: Date.now() - elapsed,
    lastError: "",
    insights: [],
    handled: new Set(),
    insightTimer: null,
    insightBusy: false,
    insightDirty: false,
    vigilTimer: null,
    vigilBusy: false,
    vigilDirty: false,
    vigilRetries: 0
  }
  if (resumed) {
    chat = resumed.chat.map((m) => ({ ...m }))
    send("chat:reset")
  }
  if (canListen) setAudio(true)
  syncVigilance()
  // Once whatever is on screen at the start has had a moment to be the interview.
  setTimeout(() => void identifyInterview(), 4000)
}

// On speakers the microphone re-hears the call, which would show every line
// twice and double the transcription requests. A microphone utterance that
// mostly coincides with call audio is treated as that echo and dropped.
const ECHO_OVERLAP = 0.6
const ECHO_MEMORY_MS = 60000
let themActive: { from: number; to: number | null }[] = []

function markThem(speaking: boolean, now = Date.now()) {
  const open = themActive.find((i) => i.to === null)
  if (speaking && !open) themActive.push({ from: now, to: null })
  else if (!speaking && open) open.to = now
  themActive = themActive.filter((i) => i.to === null || i.to > now - ECHO_MEMORY_MS)
}

function isEcho(from: number, to: number): boolean {
  let overlap = 0
  for (const i of themActive) {
    overlap += Math.max(0, Math.min(to, i.to ?? Date.now()) - Math.max(from, i.from))
  }
  return overlap >= (to - from) * ECHO_OVERLAP
}

/** Pauses or resumes listening without ending the session. */
function setAudio(on: boolean) {
  const l = live
  if (!l || on === !!l.capture || (on && !canListen)) return
  if (on) {
    const cfg = getConfig()
    l.capture = new AudioCapture(
      [
        { id: "them" as const, device: cfg.systemAudioSource },
        ...(cfg.captureMic ? [{ id: "me" as const, device: cfg.micSource }] : [])
      ],
      {
        onSegment: (source, pcm, startedAt) => {
          const seconds = pcm.length / 32000
          if (source === "me" && isEcho(startedAt, startedAt + seconds * 1000)) {
            log(`heard me ${seconds.toFixed(1)}s, dropped as echo of the call`)
            return
          }
          log(`heard ${source} ${seconds.toFixed(1)}s`)
          l.queues[source].push(pcm, startedAt)
        },
        onSpeaking: (source, speaking) => {
          lastSpeechAt = Date.now()
          if (source === "me") {
            meSpeaking = speaking
            lastMeSpeechAt = Date.now()
          }
          if (source === "them") {
            markThem(speaking)
            if (speaking) keepConnectionWarm()
            else {
              themSpeechEndedAt = Date.now()
              prefetchScreen()
            }
            // A check held back while they were talking: run it once their
            // last words have had time to be transcribed, in case that
            // transcription comes back empty and never triggers it.
            if (!speaking && l.vigilDirty) {
              setTimeout(() => live === l && l.vigilDirty && scheduleVigil(), 2500)
            }
          }
          send("audio:speaking", { source, speaking })
        },
        onError: (source, message) =>
          reportSessionError(`${source === "them" ? "System audio" : "Microphone"}: ${message}`)
      }
    )
    l.capture.start()
    log(`audio on: them=${cfg.systemAudioSource} me=${cfg.captureMic ? cfg.micSource : "off"}`)
  } else {
    themActive = []
    log("audio off")
    l.capture?.stop()
    l.capture = null
  }
  send("session:state", sessionState())
}

// With nothing said by the other side and nothing much said by me for this
// long, listening is paused, so a call left running spends no allowance.
const IDLE_END_MS = 20 * 60000
let lastActivityAt = Date.now()

// Only listening is paused: screen watching costs nothing while the screen is
// still, and stopping it left people mid-assessment with nothing reading.
setInterval(() => {
  if (live?.capture && Date.now() - lastActivityAt > IDLE_END_MS) {
    log(`nothing said for ${IDLE_END_MS / 60000} minutes, pausing listening; still watching the screen`)
    setAudio(false)
    send("session:state", sessionState())
    send(
      "session:error",
      `Nothing was said for ${IDLE_END_MS / 60000} minutes, so Cluely paused listening to save API requests. It is still reading the screen. Turn audio back on from the bar.`
    )
  }
}, 30000)

/**
 * The interview is over: stop listening and watching so nothing more is sent
 * to the provider, keep the session, and say why.
 */
async function endInterview(why: string) {
  if (!live && !watch) return
  log(`interview over, stopping: ${why}`)
  if (watch) setWatching(false)
  await stopSession()
  if (watch) setWatching(false)
  send("session:error", `${why} Cluely stopped listening and watching, so it uses no more API requests.`)
}

async function stopSession() {
  if (!live) return
  const { session, capture, queues, timerStart, insightTimer, vigilTimer } = live
  capture?.stop()
  live.capture = null
  // Stop means stop: no more looks at the screen, whoever turned them on.
  if (watch) setWatching(false)
  if (insightTimer) clearTimeout(insightTimer)
  if (vigilTimer) clearTimeout(vigilTimer)
  // Let utterances that were mid-flight land before the transcript is closed.
  await Promise.race([
    Promise.all([queues.them.idle(), queues.me.idle()]),
    new Promise((r) => setTimeout(r, 15000))
  ])
  live = null
  log(`session stop: ${session.transcript.length} lines, ${session.chat.length} chat messages`)
  // Keeps the recorded duration right for a session that was resumed.
  session.endedAt = session.startedAt + (Date.now() - timerStart)
  send("session:state", sessionState())
  send("insights:update", [])
  syncVigilance()

  if (!session.transcript.length && !session.chat.length) return
  session.notesStatus = session.transcript.length ? "pending" : "none"
  exportInterview(session)
  saveSession(session)
  send("sessions:changed", { id: session.id })
  send("session:saved", { id: session.id })
  if (session.transcript.length) void writeNotes(session)
  if (getConfig().learn && session.platform?.trim()) void learnPlatform(session.platform, [session])
}

function toggleSession() {
  if (live) void stopSession()
  else {
    try {
      startSession()
    } catch (err: any) {
      send("session:error", err?.message || String(err))
    }
  }
}

/**
 * Puts an interview's transcript and summaries in its own folder. The files
 * that need no model are written straight away; the questions summary follows.
 */
function exportInterview(session: Session) {
  if (session.modeId !== "interview") return
  try {
    const dir = writeRecords(getConfig(), session)
    log(`interview records written to ${dir}`)
    void writeQuestionsSummary(getConfig(), session)
      .then(() => log("interview questions summary written"))
      .catch((err) => log(`interview questions summary FAILED: ${err?.message || err}`))
      .finally(() => send("sessions:changed", { id: session.id }))
  } catch (err: any) {
    log(`interview records FAILED: ${err?.message || err}`)
    send("session:error", `Couldn't save the interview files: ${err?.message || err}`)
  }
}

// One at a time and in order. Falling this far behind means lines are arriving
// faster than they can be translated, and a stale caption is no use to anyone.
const MAX_TRANSLATIONS_WAITING = 8
let translations: Promise<void> = Promise.resolve()
let translationsWaiting = 0

/** Never runs in a vigilant session, so it cannot use up the allowance answers depend on. */
function translateLine(session: Session, line: TranscriptLine) {
  const language = getConfig().translateTo.trim()
  if (!language || vigilant() || translationsWaiting >= MAX_TRANSLATIONS_WAITING) return
  translationsWaiting++
  translations = translations.then(async () => {
    try {
      const translation = (
        await streamChat(
          getConfig(),
          TRANSLATE_SYSTEM,
          [{ role: "user", text: translatePrompt(line.text, language) }],
          () => {}
        )
      ).trim()
      if (!translation) return
      line.translation = translation
      send("transcript:translation", { t: line.t, speaker: line.speaker, text: line.text, translation })
      // The session may have been saved and closed while this was running.
      if (live?.session !== session) {
        saveSession(session)
        send("sessions:changed", { id: session.id })
      }
    } catch (err: any) {
      log(`translation FAILED: ${err?.message || err}`)
    } finally {
      translationsWaiting--
    }
  })
}

/** Labels the other side's lines by participant, working from what was said. */
async function identifySpeakers(id: string) {
  if (live?.session.id === id) throw new Error("End the session before identifying speakers.")
  const before = getSession(id)
  if (!before) throw new Error("That meeting no longer exists.")
  const lines = speakerLines(before.transcript)
  if (!lines.length) throw new Error("Nobody else was transcribed in this meeting.")
  const reply = await streamChat(
    getConfig(),
    SPEAKERS_SYSTEM,
    [{ role: "user", text: speakersPrompt(lines) }],
    () => {}
  )
  const labels = parseSpeakers(reply, lines.length)
  if (!labels) throw new Error("Couldn't tell the speakers apart. Try again.")
  // Read again: notes may have been written to the file in the meantime.
  const session = getSession(id)
  if (!session) throw new Error("That meeting no longer exists.")
  lines.forEach(({ index, text }, i) => {
    const line = session.transcript[index]
    if (line?.speaker === "them" && line.text === text) line.who = labels[i]
  })
  saveSession(session)
  send("sessions:changed", { id })
}

async function exportSession(id: string): Promise<string> {
  const session = getSession(id)
  if (!session) throw new Error("That meeting no longer exists.")
  const options = {
    title: "Export meeting",
    defaultPath: path.join(app.getPath("documents"), exportFileName(session)),
    filters: [
      { name: "Markdown", extensions: ["md"] },
      { name: "Text", extensions: ["txt"] }
    ]
  }
  const { canceled, filePath } = dashboard
    ? await dialog.showSaveDialog(dashboard, options)
    : await dialog.showSaveDialog(options)
  if (canceled || !filePath) return ""
  fs.writeFileSync(filePath, sessionDocument(session), { mode: 0o600 })
  return filePath
}

async function writeNotes(session: Session) {
  session.notesStatus = "pending"
  saveSession(session)
  send("sessions:changed", { id: session.id })
  const cfg = getConfig()
  try {
    const notes = await streamChat(
      cfg,
      NOTES_SYSTEM,
      [{ role: "user", text: notesPrompt(session.transcript, cfg.outputLanguage) }],
      () => {}
    )
    const title = notes.match(/^#\s+(.+)$/m)
    session.title = title ? title[1].trim() : session.title
    session.notes = notes.replace(/^#\s+.+\n+/, "").trim()
    session.notesStatus = "ready"
    writeNotesRecord(session)
  } catch (err: any) {
    session.notes = err?.message || String(err)
    session.notesStatus = "error"
  }
  saveSession(session)
  send("sessions:changed", { id: session.id })
}

// ---------------------------------------------------------------------------
// Vigilant modes: watch the screen and the call, and answer without being asked

const VIGIL_DEBOUNCE_MS = 100
const VIGIL_MAX_RETRIES = 2

// Enough of the conversation to answer the latest thing said, without making
// every request carry the whole call.
const VIGIL_TRANSCRIPT_LINES = 14
const VIGIL_HISTORY_MESSAGES = 6

// The screen as the model last saw it. Re-sending an unchanged screen with
// every utterance costs a capture, an upload and the model's time to read it.
let lastSeenScreen: Frame | null = null

interface ScreenGrab {
  image?: string
  frame: Frame | null
}

/** The screen, if it has changed since the model last saw it. */
async function grabIfChanged(): Promise<ScreenGrab> {
  const frame = await sampleScreen().catch((): null => null)
  // Judged the way the watcher does, so a video tile does not count as a change.
  const same =
    frame &&
    lastSeenScreen &&
    (watch ? !watch.detector.differs(lastSeenScreen, frame) : changedFraction(lastSeenScreen, frame) < 0.001)
  if (same) return { frame }
  return { image: await captureScreen(), frame }
}

async function screenIfChanged(): Promise<string | undefined> {
  const grab = await grabIfChanged()
  if (grab.image) lastSeenScreen = grab.frame
  return grab.image
}

// The screen taken the moment the other side stopped talking, while their words
// are still being transcribed, so the response to them does not wait for it.
const PREFETCH_FRESH_MS = 4000
let prefetched: { at: number; grab: Promise<ScreenGrab> } | null = null
let themSpeechEndedAt = 0

function prefetchScreen() {
  const l = live
  if (!l || !vigilant() || !getConfig().includeScreen || l.vigilBusy || chatAbort) return
  prefetched = { at: Date.now(), grab: grabIfChanged().catch((): ScreenGrab => ({ frame: null })) }
}

/** The prefetched screen if it is recent, otherwise a fresh look. */
async function screenForResponse(): Promise<string | undefined> {
  const p = prefetched
  prefetched = null
  if (!p || Date.now() - p.at > PREFETCH_FRESH_MS) return screenIfChanged()
  const grab = await p.grab
  if (grab.image) lastSeenScreen = grab.frame
  return grab.image
}

// Chromium keeps the provider's connection for a while, but not for ever; when
// the other side starts talking, make sure it is open before their question ends.
const WARM_EVERY_MS = 45000
let warmedAt = 0
function keepConnectionWarm() {
  if (Date.now() - warmedAt < WARM_EVERY_MS) return
  warmedAt = Date.now()
  warmUp(getConfig())
}

/** True while a session runs in a mode that asks for constant attention. */
const vigilant = () => !!live && !!activeMode(getConfig())?.vigilant

// Whether the screen watcher was switched on by vigilance rather than by hand,
// so leaving the mode or the session only undoes what it started.
let watchByVigilance = false

function syncVigilance() {
  if (vigilant() && !watch) {
    try {
      setWatching(true)
      watchByVigilance = true
      log("vigilant: watching the screen")
    } catch (err: any) {
      reportSessionError(err?.message || String(err))
    }
  } else if (!vigilant() && watch && watchByVigilance) {
    setWatching(false)
  }
  if (!watch) watchByVigilance = false
  send("vigilance:state", vigilant())
}

function scheduleVigil() {
  const l = live
  if (!l) return
  if (l.vigilTimer) clearTimeout(l.vigilTimer)
  l.vigilTimer = setTimeout(() => void respondToCall(), VIGIL_DEBOUNCE_MS)
}

/**
 * One request per thing said: the model either answers or says there is
 * nothing to answer, which is quicker than detecting first and answering second.
 */
async function respondToCall() {
  const l = live
  if (!l) return
  // Wait for whatever is already being answered, then look again.
  if (l.vigilBusy || watch?.busy || chatAbort) {
    l.vigilDirty = true
    return
  }
  // Still talking: a long stretch of speech arrives in pieces, and answering
  // a piece would mean answering half a question or an instruction.
  if (themActive.some((i) => i.to === null)) {
    l.vigilDirty = true
    return
  }
  l.vigilBusy = true
  l.vigilDirty = false
  const id = randomUUID()
  const cfg = getConfig()
  const began = Date.now()
  let text = ""
  let firstToken = 0
  const isAnswer = () => text.trim().length >= 5 && !/^\s*(NONE|ENDED)\b/i.test(text)
  let raw = ""
  try {
    const image = cfg.includeScreen ? await screenForResponse() : undefined
    const sent = Date.now()
    const request =
      vigilPrompt(answered) +
      (cfg.includeScreen && !image
        ? "\n(My screen has not changed since you last saw it, so no new image is attached.)"
        : "") +
      recalled()
    await streamChat(
      cfg,
      system(cfg),
      [
        ...chat.slice(-VIGIL_HISTORY_MESSAGES).map((m) => ({ role: m.role, text: m.text })),
        {
          role: "user",
          text: userTurn(request, l.session.transcript.slice(-VIGIL_TRANSCRIPT_LINES)),
          imageJpegBase64: image
        }
      ],
      (delta) => {
        if (!firstToken) firstToken = Date.now() - began
        raw += delta
        text = fresh(raw, true)
        if (isAnswer()) send("chat:auto", { id, text, done: false, source: "call" })
      },
      AbortSignal.timeout(60000),
      chatModel(cfg),
      true
    )
    if (saysEnded(raw)) {
      log(`vigilant: call checked in ${Date.now() - began}ms -> the interview is over`)
      void endInterview("The interviewer closed the interview.")
      return
    }
    const shown = isAnswer()
    text = fresh(raw, false)
    if (shown && !isAnswer()) send("chat:clear", [id])
    log(
      `vigilant: call checked, screen ${sent - began}ms, first words at ${firstToken}ms, done at ${
        Date.now() - began
      }ms${image ? " (with screen)" : ""}, ${
        themSpeechEndedAt ? `${began + firstToken - themSpeechEndedAt}ms after they stopped speaking` : ""
      } -> ${isAnswer() ? "answered" : /^\s*NONE\b/i.test(raw) ? "nothing to answer" : "only repeats, dropped"}`
    )
    l.vigilRetries = 0
    if (!isAnswer() || live !== l) return
    lastActivityAt = Date.now()
    send("chat:auto", { id, text, done: true, source: "call" })
    remember(text, id, "call")
    const exchange = [
      { role: "user" as const, text: "(Something in the call needed a response.)" },
      { role: "assistant" as const, text }
    ]
    chat.push(...exchange)
    l.session.chat.push(...exchange)
  } catch (err: any) {
    log(`vigilant: call check FAILED after ${Date.now() - began}ms: ${err?.message || err}`)
    const wait = allowanceWaitMs(getConfig())
    if (wait > 0 && live === l) {
      // Out of allowance: retrying at once only fails again. Look once it is back.
      l.vigilDirty = false
      if (l.vigilTimer) clearTimeout(l.vigilTimer)
      l.vigilTimer = setTimeout(() => void respondToCall(), Math.min(wait, 60000) + 500)
      if (l.vigilRetries++ === 0) reportSessionError(err?.message || String(err))
      return
    }
    // Whatever was said is still waiting for a response, so try again shortly
    // rather than leaving it until the next thing is said.
    if (live === l && l.vigilRetries < VIGIL_MAX_RETRIES) {
      l.vigilRetries++
      l.vigilDirty = true
    } else if (live === l) {
      l.vigilRetries = 0
      reportSessionError(err?.message || String(err))
    }
  } finally {
    l.vigilBusy = false
    if (l.vigilDirty && live === l) scheduleVigil()
  }
}

// ---------------------------------------------------------------------------
// Dynamic insights: questions, keywords and suggestions picked out of the call

const INSIGHT_DEBOUNCE_MS = 250
const INSIGHT_CONTEXT_LINES = 12

const insightKey = (i: { type: string; text: string }) =>
  `${i.type}:${i.text.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()}`

function scheduleInsights() {
  const l = live
  if (!l) return
  if (l.insightTimer) clearTimeout(l.insightTimer)
  l.insightTimer = setTimeout(() => void detectInsights(), INSIGHT_DEBOUNCE_MS)
}

async function detectInsights() {
  const l = live
  if (!l) return
  if (l.insightBusy) {
    l.insightDirty = true
    return
  }
  l.insightBusy = true
  try {
    const cfg = getConfig()
    const raw = await streamChat(
      cfg,
      INSIGHTS_SYSTEM,
      [{ role: "user", text: insightsPrompt(l.session.transcript.slice(-INSIGHT_CONTEXT_LINES)) }],
      () => {},
      AbortSignal.timeout(45000),
      undefined,
      true
    )
    if (live !== l) return
    l.insights = parseInsights(raw)
      .filter((i) => !l.handled.has(insightKey(i)))
      .map((i) => ({ ...i, id: insightKey(i) }))
    send("insights:update", l.insights)

    // Answer unprompted, unless the user is mid-request: first anything the
    // user said to the assistant, otherwise a question the other side asked.
    const urgent =
      l.insights.find((i) => i.type === "command") ||
      l.insights.find((i) => i.type === "question")
    if (cfg.autoAnswer && urgent && !chatAbort) {
      void sendChat({ id: randomUUID(), insightId: urgent.id }, true)
    }
  } catch (err: any) {
    // Insights are a convenience, so a failed detection just waits for the next
    // line, but the user should know when the provider is the reason.
    if (live === l) reportSessionError(err?.message || String(err))
  } finally {
    l.insightBusy = false
    if (l.insightDirty) {
      l.insightDirty = false
      scheduleInsights()
    }
  }
}

/** Removes an insight from the offered list and returns it for answering. */
function takeInsight(id: string): Insight | null {
  const l = live
  const insight = l?.insights.find((i) => i.id === id)
  if (!l || !insight) return null
  l.handled.add(insight.id)
  l.insights = l.insights.filter((i) => i.id !== id)
  send("insights:update", l.insights)
  return insight
}

// ---------------------------------------------------------------------------
// Phone mirror

let mirrorError = ""

const mirror = new Mirror(
  (command: MirrorCommand) => {
    if (command.kind === "ask") {
      void sendChat(
        {
          id: randomUUID(),
          text: command.text,
          action: command.action,
          insightId: command.insightId
        },
        true
      )
    } else if (command.kind === "listen") {
      toggleSession()
    } else if (command.kind === "reset") {
      resetChat()
    } else if (command.kind === "revive") {
      reviveWatch()
    } else {
      try {
        setWatching(!watch)
      } catch (err: any) {
        send("watch:error", err?.message || String(err))
      }
    }
  },
  () => send("mirror:changed")
)

async function applyMirrorConfig() {
  let cfg = getConfig()
  mirrorError = ""
  if (!cfg.mirrorEnabled) {
    mirror.stop()
  } else {
    if (!cfg.mirrorToken) cfg = saveConfig({ mirrorToken: randomBytes(16).toString("hex") })
    try {
      await mirror.start(cfg.mirrorPort, cfg.mirrorToken)
      const state = sessionState()
      mirror.publish({
        type: "state",
        listening: state.active,
        audio: state.audio,
        startedAt: state.timerStart,
        watching: !!watch
      })
    } catch (err: any) {
      mirrorError = err?.message || String(err)
    }
  }
  syncPresence()
  send("mirror:changed")
}

async function mirrorInfo() {
  const url = mirror.running ? mirror.url : ""
  return {
    running: mirror.running,
    url,
    qr: url ? await QRCode.toDataURL(url, { margin: 1, width: 220 }) : "",
    clients: mirror.clientCount,
    error: mirrorError
  }
}

// ---------------------------------------------------------------------------
// IPC

const publicConfig = (cfg: Config) => ({
  ...cfg,
  configured: isConfigured(cfg),
  whisperInstalled: whisperInstalled(),
  recordsPath: recordsRoot(cfg),
  platform: process.platform
})

function registerIpc() {
  ipcMain.handle("config:get", () => publicConfig(getConfig()))
  ipcMain.handle("config:set", async (_e, patch: Partial<Config>) => {
    const cfg = publicConfig(saveConfig(patch))
    if ("mirrorEnabled" in patch || "mirrorPort" in patch || "mirrorToken" in patch) {
      await applyMirrorConfig()
    }
    if ("shortcuts" in patch) syncPresence()
    if ("invisible" in patch) {
      applyInvisibility()
      captureLeaks = false
    }
    // Turned on: read the screen afresh rather than wait for it to change.
    if (patch.avoidContent) placeDetector.retry(Date.now(), 0)
    if (("screenSettleMs" in patch || "readLocally" in patch) && watch) watch.detector.settleMs = settleMs()
    if ("activeModeId" in patch) {
      // An interview is worth preparing for: show where the CV and job
      // description go rather than starting cold. Other vigilant modes just start.
      if (patch.activeModeId === "interview" && !live) openDashboard("/dashboard/prepare")
      else ensureVigilantSession("vigilant mode selected")
    }
    if ("activeModeId" in patch || "modes" in patch) syncVigilance()
    if (patch.transcriber === "gemini") whisper.stop()
    send("config:changed", cfg)
    return cfg
  })
  ipcMain.handle("config:test", () => testConnection(getConfig()))

  // Interview or call material attached to a mode. Reading and condensing
  // happens once here, so live requests only carry the prepared text.
  ipcMain.handle(
    "materials:add",
    async (
      _e,
      modeId: string,
      item: {
        name?: string
        data?: Uint8Array
        link?: string
        text?: string
        slot?: "cv" | "job" | "notes"
      }
    ) => {
      const cfg = getConfig()
      const began = Date.now()
      const material = item.link
        ? await materialFromLink(cfg, item.link)
        : item.data
          ? await materialFromFile(cfg, item.name || "file", Buffer.from(item.data))
          : await materialFromText(cfg, item.name || "", item.text || "")
      log(
        `material added in ${Date.now() - began}ms: ${material.kind} ${material.text.length} chars${
          material.brief ? `, condensed to ${material.brief.length}` : ""
        }`
      )
      if (item.slot) material.slot = item.slot
      // Re-read the settings: other changes may have landed while this was being prepared.
      const modes = getConfig().modes.map((m) =>
        m.id === modeId ? { ...m, files: [...m.files, material] } : m
      )
      const next = publicConfig(saveConfig({ modes }))
      send("config:changed", next)
      return next
    }
  )
  ipcMain.handle("mirror:info", () => mirrorInfo())
  ipcMain.handle("mirror:rotate", async () => {
    saveConfig({ mirrorToken: randomBytes(16).toString("hex") })
    await applyMirrorConfig()
  })

  ipcMain.handle("chat:send", (_e, req: ChatRequest) => sendChat(req))
  ipcMain.handle("chat:cancel", () => chatAbort?.abort())
  ipcMain.handle("chat:reset", () => resetChat())

  ipcMain.handle("vigilance:state", () => vigilant())
  ipcMain.handle("watch:state", () => !!watch)
  ipcMain.handle("watch:revive", () => reviveWatch())
  ipcMain.handle("watch:set", (_e, on: boolean) => {
    watchByVigilance = false
    setWatching(!!on)
  })

  ipcMain.handle("session:state", () => sessionState())
  ipcMain.handle("session:start", () => {
    try {
      startSession()
    } catch (err: any) {
      log(`session start FAILED: ${err?.message || err}`)
      throw err
    }
    showOverlay()
  })
  ipcMain.handle("session:resume", (_e, id: string) => {
    if (live) throw new Error("End the current session before resuming another.")
    startSession(id)
    showOverlay()
  })
  // "Start interview" on the preparation screen.
  ipcMain.handle("interview:start", (_e, invisible: boolean) => {
    if (getConfig().activeModeId !== "interview") {
      send("config:changed", publicConfig(saveConfig({ activeModeId: "interview" })))
    }
    if (!live) startSession()
    if (process.platform !== "linux" && getConfig().invisible) dashboard?.hide()
    else dashboard?.minimize()
    if (invisible && mirror.running) hideOverlay()
    else {
      showOverlay()
      if (process.platform !== "linux" && getConfig().invisible) setTimeout(() => void checkInvisibilityQuietly(), 800)
    }
  })
  ipcMain.handle("session:audio", (_e, on: boolean) => setAudio(!!on))
  ipcMain.handle("session:stop", () => {
    // Watching can run without a session (Watch screen, Read now); stop that too.
    if (watch) setWatching(false)
    return stopSession()
  })

  ipcMain.handle("sessions:list", () => listSessions())
  ipcMain.handle("sessions:get", (_e, id: string) => getSession(id))
  ipcMain.handle("sessions:search", (_e, query: string) => searchSessions(String(query || "")))
  ipcMain.handle("sessions:export", (_e, id: string) => exportSession(id))
  ipcMain.handle("sessions:speakers", (_e, id: string) => identifySpeakers(id))
  ipcMain.handle(
    "sessions:update",
    (_e, id: string, patch: { title?: string; notes?: string }) => {
      const session = getSession(id)
      if (!session) return
      if (typeof patch.title === "string") session.title = patch.title.trim() || session.title
      if (typeof patch.notes === "string") {
        session.notes = patch.notes
        session.notesStatus = "ready"
      }
      saveSession(session)
      send("sessions:changed", { id })
    }
  )
  ipcMain.handle("sessions:delete", (_e, id: string) => {
    deleteSession(id)
    send("sessions:changed", { id })
  })
  ipcMain.handle("sessions:notes", (_e, id: string) => {
    const session = getSession(id)
    if (!session) return
    if (session.transcript.length) void writeNotes(session)
    if (session.modeId === "interview") exportInterview(session)
  })
  // Opens the folder holding an interview's files (or the folder of all of them).
  ipcMain.handle("sessions:reveal", (_e, id?: string) => {
    const session = id ? getSession(id) : null
    const file = session ? questionsFile(session) : null
    if (file && session?.recordDir) return shell.openPath(session.recordDir)
    const root = recordsRoot(getConfig())
    fs.mkdirSync(root, { recursive: true })
    return shell.openPath(root)
  })

  ipcMain.handle("overlay:resize", (_e, height: number) => {
    if (!overlay) return
    const b = overlay.getBounds()
    const area = screen.getDisplayMatching(b).workArea
    const max = area.height - 40
    const next = Math.max(40, Math.min(Math.ceil(height), max))
    if (next === b.height) return
    // It grows downwards, so near the bottom of the screen it has to shift up to fit.
    const y = Math.max(area.y, Math.min(b.y, area.y + area.height - next - 8))
    setOverlayBounds({ ...b, y, height: next })
    // A taller overlay may now be over something it was clear of.
    schedulePlace(800)
  })
  ipcMain.handle("overlay:insert", (_e, text: unknown) => {
    if (typeof text !== "string" || !text) return
    return insertAnswer(text)
  })
  ipcMain.handle("overlay:hide", () => hideOverlay())
  ipcMain.handle("overlay:checkhidden", () => checkInvisibility())
  // The eye on the nav bar. Where the OS can hide windows from capture it
  // toggles that; on Linux it drops to the phone, or explains how to set it up.
  ipcMain.handle("overlay:eye", () => {
    if (process.platform !== "linux") {
      const cfg = publicConfig(saveConfig({ invisible: !getConfig().invisible }))
      applyInvisibility()
      captureLeaks = false
      send("config:changed", cfg)
    } else if (mirror.running) {
      hideOverlay()
    } else {
      openDashboard("/dashboard/settings")
    }
  })
  ipcMain.handle("dashboard:open", (_e, route: string) => openDashboard(route || "/dashboard"))
  ipcMain.handle("dashboard:toggle", () => toggleDashboard())
  ipcMain.handle("app:quit", () => app.quit())
}

// ---------------------------------------------------------------------------
// App

function createTray() {
  const icon = nativeImage.createFromPath(path.join(__dirname, "../assets/tray.png"))
  tray = new Tray(icon)
  tray.setToolTip("Cluely")
  tray.setContextMenu(
    Menu.buildFromTemplate([
      {
        label: "Show / hide Cluely",
        click: () => (overlay?.isVisible() ? hideOverlay() : showOverlay())
      },
      { label: "Prepare interview", click: () => openDashboard("/dashboard/prepare") },
      { label: "Dashboard", click: () => openDashboard("/dashboard") },
      { label: "Settings", click: () => openDashboard("/dashboard/settings") },
      { type: "separator" },
      { label: "Quit Cluely", click: () => app.quit() }
    ])
  )
}

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on("second-instance", () => showOverlay(true))
  app.commandLine.appendSwitch("disable-background-timer-throttling")

  app.whenReady().then(() => {
    fs.rmSync(logFile(), { force: true })
    log(`started v${app.getVersion()} on ${process.platform}`)
    registerIpc()
    createOverlay()
    learnFromPastSessions()
    setTimeout(() => void learnPlatformsFromPast(), 60000)
    setInterval(placeTick, PLACE_INTERVAL_MS)
    void applyMirrorConfig()
    // Finish notes that were still being written when the app last closed.
    for (const summary of listSessions()) {
      const session = getSession(summary.id)
      if (!session) continue
      if (session.notesStatus === "pending" && session.transcript.length) void writeNotes(session)
      if (session.modeId === "interview" && session.recordDir && summaryPending(session)) {
        void writeQuestionsSummary(getConfig(), session).catch(() => {})
      }
    }
    app.dock?.hide()
  })

  // The overlay is the app; closing the dashboard should not end it.
  app.on("window-all-closed", () => {})
  app.on("before-quit", () => {
    quitting = true
    live?.capture?.stop()
    // Keep a session that was still running; its notes are written next launch.
    if (live && (live.session.transcript.length || live.session.chat.length)) {
      live.session.endedAt = live.session.startedAt + (Date.now() - live.timerStart)
      live.session.notesStatus = live.session.transcript.length ? "pending" : "none"
      if (live.session.modeId === "interview") {
        try {
          writeRecords(getConfig(), live.session)
        } catch {
          // Quitting must not be held up by a failed write.
        }
      }
      saveSession(live.session)
    }
    if (watch) clearInterval(watch.timer)
    mirror.stop()
    whisper.stop()
  })
  app.on("will-quit", () => globalShortcut.unregisterAll())
}
