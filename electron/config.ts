import { app } from "electron"
import fs from "node:fs"
import path from "node:path"

export interface ModeFile {
  name: string
  /** Everything read from the material. */
  text: string
  /** A condensed fact sheet of long material; sent with live requests instead. */
  brief?: string
  kind?: "file" | "link" | "note"
  /** What the material is, when added through the interview preparation screen. */
  slot?: "cv" | "job" | "notes"
}

/** A "Customize Cluely" prompt: who you are and what this kind of call needs. */
export interface Mode {
  id: string
  name: string
  prompt: string
  files: ModeFile[]
  /**
   * Stay on watch for the whole session: follow the screen and the conversation
   * and answer unprompted the moment something needs a response.
   */
  vigilant?: boolean
  /** What the call is about, filled in on the preparation screen. */
  details?: {
    role: string
    company: string
    /** Whether a person or an AI agent (such as Zara) is conducting the interview. */
    interviewer?: "human" | "ai"
    interviewerName?: string
    /** The platform hosting the interview (Outlier, Handshake, Mindrift). */
    platform?: string
    /** The project, programme or job on that platform the interview is for. */
    project?: string
  }
}

export interface Shortcuts {
  ask: string
  answer: string
  insert: string
  session: string
  clear: string
  toggle: string
  left: string
  right: string
  up: string
  down: string
  /** Read the screen again now, clearing any wait on the provider's limit. */
  revive: string
}

export interface Config {
  provider: "gemini" | "groq" | "openrouter" | "ollama"
  geminiApiKey: string
  /** More Gemini keys, tried in order when the one before fails or runs out. */
  geminiBackupKeys: string[]
  groqApiKey: string
  /** Has to be one that reads images, for the screen. */
  groqModel: string
  openrouterApiKey: string
  /** Has to be one that reads images, for the screen. */
  openrouterModel: string
  /** Fast model for everyday answers and live insights. */
  chatModel: string
  /** Stronger model used when Smart Mode is on. */
  smartModel: string
  transcribeModel: string
  /** Where speech is turned into text: on this machine, or by Gemini. */
  transcriber: "local" | "gemini"
  whisperModel: string
  ollamaUrl: string
  ollamaModel: string
  smartMode: boolean
  modes: Mode[]
  activeModeId: string
  outputLanguage: string
  audioLanguage: string
  autoAnswer: boolean
  invisible: boolean
  /** Move the overlay off buttons, inputs and other content as the screen changes. */
  avoidContent: boolean
  /** Remember questions and answers across sessions, and reuse them when they come up again. */
  learn: boolean
  /**
   * Read the text of a changed screen on this machine first, and only ask the
   * provider about it when it shows question text that has not been sent before.
   */
  readLocally: boolean
  /** Which one-time setting upgrades have been applied to a saved config. */
  settingsVersion: number
  includeScreen: boolean
  /** How long the screen must be still before the watcher reads it. */
  screenSettleMs: number
  captureMic: boolean
  systemAudioSource: string
  micSource: string
  mirrorEnabled: boolean
  mirrorPort: number
  mirrorToken: string
  /** Folder for interview records; empty uses the default (see records.ts). */
  recordsDir: string
  /** How long answers are in ordinary meetings. Interview modes ignore it. */
  answerStyle: "standard" | "concise" | "detailed" | "natural"
  /** Translate the live transcript into this language; empty is off. */
  translateTo: string
  shortcuts: Shortcuts
}

export const DEFAULT_SHORTCUTS: Shortcuts = {
  ask: "CommandOrControl+Enter",
  answer: "CommandOrControl+Shift+Enter",
  insert: "CommandOrControl+Shift+Space",
  session: "CommandOrControl+Shift+\\",
  clear: "CommandOrControl+R",
  toggle: "CommandOrControl+\\",
  left: "CommandOrControl+Left",
  right: "CommandOrControl+Right",
  up: "CommandOrControl+Up",
  down: "CommandOrControl+Down",
  revive: "CommandOrControl+Shift+R"
}

const DEFAULT_MODES: Mode[] = [
  { id: "general", name: "General", prompt: "", files: [] },
  {
    id: "sales",
    name: "Cluely for Sales",
    prompt:
      "I am a sales rep on a call with a prospect. Help me discover their needs, handle " +
      "objections and move the deal forward. Suggest concise talk tracks and discovery " +
      "questions. Describe what I sell and my pricing here so answers use real details.",
    files: []
  },
  {
    id: "interview",
    name: "Cluely for Interviews",
    prompt:
      "I am a candidate in a job interview. For behavioural questions give a tight answer " +
      "in the STAR shape, in my voice. For technical questions give the answer first, then " +
      "the reasoning. Paste my CV and the job description into this mode's files.",
    files: [],
    vigilant: true
  },
  {
    id: "meetings",
    name: "Cluely for Meetings",
    prompt:
      "I am in a work meeting. Keep track of decisions, owners and open questions, and " +
      "help me contribute clearly and briefly.",
    files: []
  }
]

// Values from a .env file in the working directory, so the README's original
// setup (GEMINI_API_KEY / USE_OLLAMA) keeps working.
function readDotEnv(): Record<string, string> {
  const out: Record<string, string> = {}
  try {
    const raw = fs.readFileSync(path.join(process.cwd(), ".env"), "utf8")
    for (const line of raw.split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/)
      if (m) out[m[1]] = m[2].replace(/^(['"])(.*)\1$/, "$2")
    }
  } catch {
    // no .env
  }
  return out
}

function defaults(): Config {
  const env = { ...readDotEnv(), ...process.env } as Record<string, string | undefined>
  return {
    provider: env.USE_OLLAMA === "true" ? "ollama" : "gemini",
    geminiApiKey: env.GEMINI_API_KEY || "",
    geminiBackupKeys: [],
    groqApiKey: env.GROQ_API_KEY || "",
    groqModel: env.GROQ_MODEL || "qwen/qwen3.8-27b",
    openrouterApiKey: env.OPENROUTER_API_KEY || "",
    openrouterModel: env.OPENROUTER_MODEL || "google/gemma-4-31b-it:free",
    chatModel: env.GEMINI_MODEL || "gemini-3.5-flash-lite",
    smartModel: env.GEMINI_SMART_MODEL || "gemini-3.8-flash",
    transcribeModel: env.GEMINI_TRANSCRIBE_MODEL || "gemini-3.5-flash-lite",
    // Local when `npm run setup:whisper` has been run, otherwise Gemini.
    transcriber: fs.existsSync(path.join(app.getPath("userData"), "whisper-venv", "bin", "python"))
      ? "local"
      : "gemini",
    // "base" keeps up with live speech on a laptop CPU; "small" is more accurate
    // but took about as long to transcribe as the speech itself.
    whisperModel: "base",
    ollamaUrl: env.OLLAMA_URL || "http://localhost:11434",
    ollamaModel: env.OLLAMA_MODEL || "llama3.2",
    smartMode: false,
    modes: DEFAULT_MODES,
    activeModeId: "general",
    outputLanguage: "",
    audioLanguage: "",
    autoAnswer: true,
    invisible: true,
    avoidContent: true,
    learn: true,
    readLocally: true,
    settingsVersion: SETTINGS_VERSION,
    includeScreen: true,
    screenSettleMs: 2500,
    captureMic: true,
    systemAudioSource: "@DEFAULT_MONITOR@",
    micSource: "@DEFAULT_SOURCE@",
    mirrorEnabled: false,
    mirrorPort: 8765,
    mirrorToken: "",
    recordsDir: "",
    answerStyle: "standard",
    translateTo: "",
    shortcuts: DEFAULT_SHORTCUTS
  }
}

/** Carries settings saved by earlier versions over to the current shape. */
// Raised when a new default should also reach configs saved before it.
const SETTINGS_VERSION = 2

function migrate(saved: any, base: Config): Partial<Config> {
  const out = { ...saved }
  if (!(saved.settingsVersion >= 2)) {
    // Reading the screen here first saves most requests, and hiding from
    // screen shares is the point of the app: both on for everyone, once.
    out.readLocally = true
    out.invisible = true
  }
  out.settingsVersion = SETTINGS_VERSION
  out.geminiBackupKeys = Array.isArray(saved.geminiBackupKeys)
    ? saved.geminiBackupKeys.filter((k: unknown) => typeof k === "string" && k.trim()).map((k: string) => k.trim())
    : []
  // Only backup keys given: the first one stands in as the main key.
  if (!saved.geminiApiKey && out.geminiBackupKeys.length) out.geminiApiKey = out.geminiBackupKeys.shift()
  if (typeof saved.language === "string") {
    out.outputLanguage ??= saved.language
    out.audioLanguage ??= saved.language
  }
  if (!saved.modes && saved.customPrompt) {
    out.modes = base.modes.map((m) =>
      m.id === "general" ? { ...m, prompt: saved.customPrompt } : m
    )
  }
  // The larger model used to be the everyday one; it is now the Smart Mode model.
  if (!saved.smartModel && saved.chatModel === base.smartModel) out.chatModel = base.chatModel
  // Interview mode predates the vigilant setting and should have it on.
  if (Array.isArray(out.modes)) {
    out.modes = out.modes.map((m: Mode) =>
      m.id === "interview" && m.vigilant === undefined ? { ...m, vigilant: true } : m
    )
  }
  out.shortcuts = { ...base.shortcuts, ...(saved.shortcuts || {}) }
  delete out.language
  delete out.customPrompt
  return out
}

const file = () => path.join(app.getPath("userData"), "config.json")

let cached: Config | null = null

export function getConfig(): Config {
  if (cached) return cached
  let saved: any = {}
  try {
    saved = JSON.parse(fs.readFileSync(file(), "utf8"))
  } catch {
    // first run
  }
  const base = defaults()
  cached = { ...base, ...migrate(saved, base) }
  return cached
}

export function saveConfig(patch: Partial<Config>): Config {
  const current = getConfig()
  if (patch.shortcuts) {
    // Keep the previous binding for anything that is not a usable combination.
    const clean = { ...current.shortcuts }
    for (const name of Object.keys(clean) as (keyof Shortcuts)[]) {
      const value = patch.shortcuts[name]
      if (value === "" || (typeof value === "string" && validAccelerator(value))) clean[name] = value
    }
    patch = { ...patch, shortcuts: clean }
  }
  if (patch.geminiBackupKeys) {
    const keys = Array.isArray(patch.geminiBackupKeys) ? patch.geminiBackupKeys : []
    patch = {
      ...patch,
      geminiBackupKeys: [...new Set(keys.filter((k) => typeof k === "string" && k.trim()).map((k) => k.trim()))]
    }
  }
  cached = { ...current, ...patch }
  fs.mkdirSync(path.dirname(file()), { recursive: true })
  // Holds the API key, so keep it readable by the owner only.
  fs.writeFileSync(file(), JSON.stringify(cached, null, 2), { mode: 0o600 })
  return cached
}

export function isConfigured(cfg: Config): boolean {
  if (cfg.provider === "ollama") return !!cfg.ollamaModel
  return !!(cfg.geminiApiKey || cfg.geminiBackupKeys.some(Boolean) || cfg.groqApiKey || cfg.openrouterApiKey)
}

const MODIFIERS = /^(Command|Cmd|Control|Ctrl|CommandOrControl|CmdOrCtrl|Alt|Option|AltGr|Shift|Super|Meta)$/
const KEYS =
  /^([A-Z0-9]|F([1-9]|1[0-9]|2[0-4])|[`\-=\[\]\\;',./]|Plus|Space|Tab|Backspace|Delete|Insert|Return|Enter|Up|Down|Left|Right|Home|End|PageUp|PageDown|Escape|Esc)$/

/**
 * Whether Electron will accept this key combination. Checked up front because
 * handing it a malformed one can take the whole app down.
 */
export function validAccelerator(accelerator: string): boolean {
  const parts = accelerator.split("+")
  const key = parts.pop() || ""
  return parts.length > 0 && parts.every((p) => MODIFIERS.test(p)) && KEYS.test(key)
}

export function activeMode(cfg: Config): Mode {
  return cfg.modes.find((m) => m.id === cfg.activeModeId) || cfg.modes[0]
}
