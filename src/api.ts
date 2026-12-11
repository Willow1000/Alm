/**
 * Live listening is Linux-only. Elsewhere a session watches and answers the
 * screen, and the audio controls and settings are hidden.
 */
export const canListen = navigator.userAgent.includes("Linux")

export interface ModeFile {
  name: string
  text: string
  brief?: string
  kind?: "file" | "link" | "note"
  slot?: "cv" | "job" | "notes"
}

export interface Mode {
  id: string
  name: string
  prompt: string
  files: ModeFile[]
  vigilant?: boolean
  details?: {
    role: string
    company: string
    /** Whether a person or an AI agent (such as Zara) is conducting the interview. */
    interviewer?: "human" | "ai"
    interviewerName?: string
    platform?: string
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
  geminiBackupKeys: string[]
  groqApiKey: string
  groqModel: string
  openrouterApiKey: string
  openrouterModel: string
  chatModel: string
  smartModel: string
  transcribeModel: string
  transcriber: "local" | "gemini"
  whisperModel: string
  whisperInstalled: boolean
  ollamaUrl: string
  ollamaModel: string
  smartMode: boolean
  modes: Mode[]
  activeModeId: string
  outputLanguage: string
  audioLanguage: string
  autoAnswer: boolean
  invisible: boolean
  avoidContent: boolean
  learn: boolean
  readLocally: boolean
  includeScreen: boolean
  screenSettleMs: number
  captureMic: boolean
  systemAudioSource: string
  micSource: string
  mirrorEnabled: boolean
  mirrorPort: number
  recordsDir: string
  answerStyle: "standard" | "concise" | "detailed" | "natural"
  translateTo: string
  /** The folder actually in use, after applying the default. */
  recordsPath: string
  shortcuts: Shortcuts
  configured: boolean
  platform: string
}

export interface TranscriptLine {
  t: number
  speaker: "me" | "them"
  text: string
  who?: string
  translation?: string
}

export interface ChatMessage {
  role: "user" | "assistant"
  text: string
}

export interface Insight {
  id: string
  type: "command" | "question" | "keyword" | "suggestion"
  text: string
}

export interface SessionSummary {
  id: string
  title: string
  startedAt: number
  endedAt: number | null
  notesStatus: "none" | "pending" | "ready" | "error"
}

export interface SessionHit extends SessionSummary {
  snippet: string
}

export interface Session extends SessionSummary {
  transcript: TranscriptLine[]
  chat: ChatMessage[]
  notes: string
  modeId?: string
  role?: string
  company?: string
  recordDir?: string
}

export interface SessionState {
  active: boolean
  audio: boolean
  timerStart: number | null
  transcript: TranscriptLine[]
  insights: Insight[]
}

export interface MirrorInfo {
  running: boolean
  url: string
  qr: string
  clients: number
  error: string
}

export type Action = "say" | "followup" | "factcheck" | "who" | "recap" | "assist"

declare global {
  interface Window {
    cluely: {
      invoke: (channel: string, ...args: unknown[]) => Promise<any>
      on: (channel: string, callback: (payload: any) => void) => () => void
    }
  }
}

export const invoke = <T = void>(channel: string, ...args: unknown[]): Promise<T> =>
  window.cluely.invoke(channel, ...args)

export const on = (channel: string, callback: (payload: any) => void) =>
  window.cluely.on(channel, callback)

/** Electron prefixes rejected invokes with the channel name; keep just the cause. */
export const errorText = (err: unknown): string =>
  String((err as Error)?.message || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, "")

export const clock = (ms: number): string => {
  const total = Math.max(0, Math.floor(ms / 1000))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  const mm = h ? String(m).padStart(2, "0") : String(m)
  return `${h ? `${h}:` : ""}${mm}:${String(s).padStart(2, "0")}`
}

/** "CommandOrControl+Shift+Enter" as the key caps shown to the user. */
export const keyCaps = (accelerator: string): string[] =>
  accelerator
    ? accelerator.split("+").map(
        (k) =>
          ({ CommandOrControl: "Ctrl", Control: "Ctrl", Enter: "↵", Return: "↵", Left: "←", Right: "→", Up: "↑", Down: "↓" })[
            k
          ] || k
      )
    : []
