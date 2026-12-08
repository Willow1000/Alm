import { app } from "electron"
import fs from "node:fs"
import path from "node:path"

export interface TranscriptLine {
  t: number
  speaker: "me" | "them"
  text: string
  /** Which participant on the other side said it, once worked out. */
  who?: string
  /** The line in the language chosen for live translation. */
  translation?: string
}

export interface Session {
  id: string
  title: string
  startedAt: number
  endedAt: number | null
  transcript: TranscriptLine[]
  chat: { role: "user" | "assistant"; text: string }[]
  notes: string
  notesStatus: "none" | "pending" | "ready" | "error"
  /** The mode the session ran in, and what the interview was for. */
  modeId?: string
  role?: string
  company?: string
  /** Set when an AI agent conducted the interview; its name if known. */
  aiInterviewer?: boolean
  interviewerName?: string
  /** Where it was held; questions learnt from the session are filed under this. */
  platform?: string
  /** The project on that platform the interview was for. */
  project?: string
  /** Questions and problems that appeared on screen during the session. */
  screenQuestions?: { t: number; question: string }[]
  /** Folder holding this interview's transcript and summaries. */
  recordDir?: string
}

export type SessionSummary = Pick<
  Session,
  "id" | "title" | "startedAt" | "endedAt" | "notesStatus"
>

export type SessionHit = SessionSummary & { snippet: string }

const dir = () => path.join(app.getPath("userData"), "sessions")
const fileFor = (id: string) => path.join(dir(), `${id.replace(/[^a-z0-9-]/gi, "")}.json`)

export function newSession(): Session {
  const now = Date.now()
  return {
    id: `${new Date(now).toISOString().replace(/[:.]/g, "-")}`,
    title: "Untitled session",
    startedAt: now,
    endedAt: null,
    transcript: [],
    chat: [],
    notes: "",
    notesStatus: "none"
  }
}

export function saveSession(session: Session): void {
  fs.mkdirSync(dir(), { recursive: true })
  fs.writeFileSync(fileFor(session.id), JSON.stringify(session, null, 2))
}

export function getSession(id: string): Session | null {
  try {
    return JSON.parse(fs.readFileSync(fileFor(id), "utf8"))
  } catch {
    return null
  }
}

export function deleteSession(id: string): void {
  fs.rmSync(fileFor(id), { force: true })
}

/** Meetings containing every word of the query, newest first, each with where it matched. */
export function searchSessions(query: string): SessionHit[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  if (!words.length) return []
  const hits: SessionHit[] = []
  for (const { id } of listSessions()) {
    const s = getSession(id)
    if (!s) continue
    const parts = [
      s.title,
      s.notes,
      ...s.transcript.flatMap((l) => [l.text, l.who || "", l.translation || ""]),
      ...s.chat.map((m) => m.text)
    ].filter(Boolean)
    const all = parts.join("\n").toLowerCase()
    if (!words.every((w) => all.includes(w))) continue
    const part = parts.find((p) => p.toLowerCase().includes(words[0])) || ""
    const at = part.toLowerCase().indexOf(words[0])
    const from = Math.max(0, at - 30)
    const snippet = `${from ? "…" : ""}${part.slice(from, at + 70).replace(/\s+/g, " ")}`
    hits.push({
      id: s.id,
      title: s.title,
      startedAt: s.startedAt,
      endedAt: s.endedAt,
      notesStatus: s.notesStatus,
      snippet
    })
  }
  return hits
}

export function listSessions(): SessionSummary[] {
  let names: string[] = []
  try {
    names = fs.readdirSync(dir()).filter((n) => n.endsWith(".json"))
  } catch {
    return []
  }
  return names
    .map((n) => getSession(n.slice(0, -5)))
    .filter((s): s is Session => !!s)
    .map(({ id, title, startedAt, endedAt, notesStatus }) => ({
      id,
      title,
      startedAt,
      endedAt,
      notesStatus
    }))
    .sort((a, b) => b.startedAt - a.startedAt)
}
