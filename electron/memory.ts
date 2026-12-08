import { app } from "electron"
import fs from "node:fs"
import path from "node:path"
import { Config } from "./config"
import { answerSections, keyWords, sameQuestion } from "./watch"

/** A question met in an earlier session, with the answer that was given for it. */
export interface Learned {
  /** The platform that hosted the interview; empty when it was not named. */
  platform: string
  /** The project on that platform the interview was for; empty when not known. */
  project: string
  question: string
  answer: string
  /** When it last came up, and how many times it has. */
  t: number
  asked: number
  role?: string
  company?: string
  /** The session it was first answered in. */
  session?: string
}

/** The interview a session belongs to: what it was for, and which session it is. */
export interface About {
  id?: string
  project?: string
  role?: string
  company?: string
}

const MAX_LEARNED = 600
const MAX_RECALLED = 8
const MAX_ANSWER_CHARS = 1200
const file = () => path.join(app.getPath("userData"), "learned.json")

let bank: Learned[] | null = null

function load(): Learned[] {
  if (bank) return bank
  try {
    bank = JSON.parse(fs.readFileSync(file(), "utf8")) as Learned[]
  } catch {
    bank = []
  }
  return bank
}

function save() {
  try {
    fs.mkdirSync(path.dirname(file()), { recursive: true })
    fs.writeFileSync(file(), JSON.stringify(bank, null, 2), { mode: 0o600 })
  } catch {
    // Remembering is a convenience; it must not get in the way of answering.
  }
}

/** True until something has been learnt, which is when earlier sessions get read in. */
export const nothingLearned = (): boolean => !fs.existsSync(file())

/**
 * The platform hosting the interview (Outlier, Handshake, Mindrift), as named
 * on the preparation screen. Empty when it was not named.
 */
export function platformOf(cfg: Config): string {
  return cfg.modes.find((m) => m.id === cfg.activeModeId)?.details?.platform?.trim() || ""
}

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase()

function add(platform: string, question: string, answer: string, t: number, about?: About) {
  const all = load()
  question = question.trim()
  answer = answer.trim()
  if (!question || answer.length < 20) return
  const project = about?.project?.trim() || ""
  const known = all.find(
    (e) => same(e.platform, platform) && same(e.project || "", project) && sameQuestion(e.question, question)
  )
  if (known) {
    // The first answer is kept, so the same question keeps getting the same answer.
    known.asked++
    known.t = Math.max(known.t, t)
    return
  }
  all.push({
    platform,
    project,
    question,
    answer,
    t,
    asked: 1,
    role: about?.role || undefined,
    company: about?.company || undefined,
    session: about?.id
  })
  if (all.length > MAX_LEARNED) all.sort((a, b) => a.t - b.t).splice(0, all.length - MAX_LEARNED)
}

/** Files away each question answered in a reply written in the "### question" shape. */
export function learnReply(platform: string, reply: string, t: number, about?: About) {
  const sections = answerSections(reply)
  for (const s of sections) add(platform, s.question, s.answer, t, about)
  if (sections.length) save()
}

/**
 * The platform and project of a session became known part-way through it:
 * what it has already taught is filed under them too.
 */
export function relabel(session: string, platform: string, project: string) {
  let changed = false
  for (const e of load()) {
    if (e.session !== session) continue
    e.platform = platform
    e.project = project
    changed = true
  }
  if (changed) save()
}

/** Platform and project names already in use, so the same ones get the same spelling. */
export function knownNames(): { platforms: string[]; projects: string[] } {
  const uniq = (values: string[]) => [...new Set(values.filter(Boolean))].slice(-30)
  return { platforms: uniq(load().map((e) => e.platform)), projects: uniq(load().map((e) => e.project)) }
}

/** Files away one question and the answer given for it. */
export function learnAnswer(platform: string, question: string, answer: string, about?: About) {
  add(platform, question, answer, Date.now(), about)
  save()
}

/**
 * Answers from an earlier sitting of this same interview, most relevant to
 * `hint` (what is being said now) first. Only when it is certain the interview
 * has been done before: an earlier session on the same platform and project,
 * for the same role at the same company. Either the platform and the project
 * have to be known, or the role and one of the platform and the company;
 * otherwise there is no telling, and nothing is offered.
 */
function earlierSitting(platform: string, about?: About): Learned[] {
  if (!about) return []
  const project = about.project?.trim() || ""
  const named = !!platform.trim() && !!project
  if (!named && !(about.role?.trim() && (platform.trim() || about.company?.trim()))) return []
  return load().filter(
    (e) =>
      e.session !== about.id &&
      same(e.platform, platform) &&
      same(e.project || "", project) &&
      same(e.role || "", about.role || "") &&
      same(e.company || "", about.company || "")
  )
}

export function recall(platform: string, hint: string, about?: About): Learned[] {
  const now = keyWords(hint)
  return earlierSitting(platform, about)
    .map((entry) => {
      const words = keyWords(entry.question)
      let shared = 0
      for (const w of words) if (now.has(w)) shared++
      return { entry, score: (words.size ? shared / words.size : 0) * 2 + Math.min(entry.asked, 5) * 0.05 }
    })
    .sort((a, b) => b.score - a.score || b.entry.t - a.entry.t)
    .slice(0, MAX_RECALLED)
    .map((s) => s.entry)
}

/**
 * The stored answer for something just said, when it is word for word a
 * question from an earlier sitting of this interview. Found without asking the
 * model, so it can be on screen at once. A line often wraps the question in
 * other talk ("Thank you. Next, ..."), so each sentence is tried too.
 */
export function exactRecall(platform: string, said: string, about?: About): Learned | null {
  const entries = earlierSitting(platform, about)
  if (!entries.length) return null
  const tries = [said, ...said.split(/(?<=[.?!])\s+/)].filter((s) => keyWords(s).size >= 3)
  return entries.find((e) => tries.some((s) => sameQuestion(e.question, s))) || null
}

// From interviews other than this one: only questions that clearly match what
// is being asked now, and only a few, since they are a reference and not a script.
const MAX_REFERRED = 4
const REFERRED_ANSWER_CHARS = 500
const REFERRED_MATCH = 0.6

/**
 * Questions from other interviews that match what is being asked now. With
 * nothing said to match against (a question that is only on screen), the ones
 * that came up most on the same platform stand in.
 */
function fromOtherInterviews(platform: string, hint: string, about: About | undefined, not: Learned[]): Learned[] {
  const rest = load().filter((e) => e.session !== about?.id && !not.includes(e))
  const now = keyWords(hint)
  const matched = rest
    .map((entry) => {
      const words = keyWords(entry.question)
      let shared = 0
      for (const w of words) if (now.has(w)) shared++
      return { entry, score: words.size >= 3 ? shared / words.size : 0 }
    })
    .filter((m) => m.score >= REFERRED_MATCH)
    .sort((a, b) => b.score - a.score || b.entry.t - a.entry.t)
    .map((m) => m.entry)
  if (matched.length || now.size || !platform.trim()) return matched.slice(0, MAX_REFERRED)
  return rest
    .filter((e) => same(e.platform, platform))
    .sort((a, b) => b.asked - a.asked || b.t - a.t)
    .slice(0, MAX_REFERRED)
}

/**
 * The note added to a request: the answers a repeated interview got before, to
 * be given again, and matching questions from other interviews, to draw on.
 *
 * `tight` keeps the note short, for a provider that counts every word against
 * a small allowance.
 */
export function recallNote(platform: string, hint: string, about?: About, tight = false): string {
  const entries = recall(platform, hint, about).slice(0, tight ? 3 : MAX_RECALLED)
  const others = fromOtherInterviews(platform, hint, about, entries).slice(0, tight ? 2 : MAX_REFERRED)
  const answerChars = tight ? 400 : MAX_ANSWER_CHARS
  const referredChars = tight ? 300 : REFERRED_ANSWER_CHARS
  const where = (e: Learned) =>
    [e.platform, e.project].filter(Boolean).join(", ") || [e.role, e.company].filter(Boolean).join(", ")
  const referred = others.length
    ? "\n\nFrom my other interviews, questions that may match what I am being asked now, " +
      "with the answers you gave me then:\n\n" +
      others
        .map(
          (e) =>
            `Q${where(e) ? ` (${where(e)})` : ""}: ${e.question}\nA: ${e.answer.slice(0, referredChars)}`
        )
        .join("\n\n") +
      "\n\nHow to use these: when what I am being asked now is the same question as one of " +
      "them, base your answer on that earlier answer so that I stay consistent, adjusting it " +
      "to this interview and to anything on my screen that differs. Otherwise ignore them. " +
      "Never mention that an answer was used before."
    : ""
  if (!entries.length) return referred
  const list = entries
    .map((e) => `Q: ${e.question}${e.asked > 1 ? ` (asked ${e.asked} times)` : ""}\nA: ${e.answer.slice(0, answerChars)}`)
    .join("\n\n")
  return (
    `\n\nI have done this interview before (${[
      about!.role,
      about!.company ? `at ${about!.company}` : "",
      platform ? `on ${platform}` : "",
      about!.project ? `for the project ${about!.project}` : ""
    ]
      .filter(Boolean)
      .join(" ")}). ` +
    "Questions from that earlier sitting and the answers you gave me:\n\n" +
    list +
    "\n\nHow to use these: only if you are certain that what I am being asked now is the same " +
    "question as one of them, give me that earlier answer again rather than writing a new one, " +
    "changing only a detail of the question that differs. If you are not certain it is the " +
    "same question, ignore these completely and answer as usual. Never mention that an answer " +
    "was used before." +
    referred
  )
}

// ---------------------------------------------------------------------------
// What each platform's interviews and assessments are like

/** Notes on how one platform runs its interviews, rewritten after each session there. */
export interface PlatformGuide {
  platform: string
  notes: string
  /** How many sessions the notes are drawn from, and the ids already counted. */
  sessions: number
  from: string[]
  updated: number
}

const guidesFile = () => path.join(app.getPath("userData"), "platforms.json")
const MAX_GUIDE_CHARS = 2500
// Of one session, what the notes are rewritten from.
const MAX_MATERIAL_CHARS = 7000

let guides: Record<string, PlatformGuide> | null = null

function loadGuides(): Record<string, PlatformGuide> {
  if (guides) return guides
  try {
    guides = JSON.parse(fs.readFileSync(guidesFile(), "utf8")) as Record<string, PlatformGuide>
  } catch {
    guides = {}
  }
  return guides
}

const guideKey = (platform: string) => platform.trim().toLowerCase()

export function platformGuide(platform: string): PlatformGuide | null {
  return platform.trim() ? loadGuides()[guideKey(platform)] || null : null
}

export function saveGuide(platform: string, notes: string, sessionIds: string[]): void {
  const all = loadGuides()
  const old = all[guideKey(platform)]
  const from = [...new Set([...(old?.from || []), ...sessionIds])]
  all[guideKey(platform)] = {
    platform: old?.platform || platform.trim(),
    notes: notes.trim().slice(0, MAX_GUIDE_CHARS),
    sessions: from.length,
    from,
    updated: Date.now()
  }
  try {
    fs.writeFileSync(guidesFile(), JSON.stringify(all, null, 2), { mode: 0o600 })
  } catch {
    // As with answers, learning must not get in the way.
  }
}

/** Added to the instructions once the platform is known, so answers fit its format from the start. */
export function guideNote(platform: string): string {
  const guide = platformGuide(platform)
  if (!guide?.notes) return ""
  return (
    `\n\nWhat earlier sessions on ${guide.platform} (${guide.sessions}) showed about how its ` +
    `interviews and assessments work:\n${guide.notes}\n` +
    "Use this to recognise the format and what each task expects, and answer in the way " +
    "that suits it. It describes past sessions: what is on screen and in the conversation " +
    "now always comes first."
  )
}

export interface SessionLike {
  id: string
  startedAt: number
  endedAt: number | null
  project?: string
  aiInterviewer?: boolean
  interviewerName?: string
  transcript: { speaker: "me" | "them"; text: string }[]
  chat: { role: "user" | "assistant"; text: string }[]
  screenQuestions?: { question: string }[]
}

/** What a session showed about its platform's format, for rewriting the notes. */
export function sessionMaterial(s: SessionLike): string {
  const parts: string[] = []
  if (s.project) parts.push(`Project: ${s.project}`)
  if (s.aiInterviewer) parts.push(`Conducted by an AI interviewer${s.interviewerName ? ` (${s.interviewerName})` : ""}.`)
  const minutes = s.endedAt ? Math.round((s.endedAt - s.startedAt) / 60000) : 0
  if (minutes) parts.push(`Length: ${minutes} minutes.`)
  const shown = (s.screenQuestions || []).map((q) => `- ${q.question}`)
  if (shown.length) parts.push(`Questions and tasks shown on screen, in order:\n${shown.join("\n")}`)
  const said = s.transcript.filter((l) => l.speaker === "them").map((l) => l.text)
  if (said.length) parts.push(`Said by the interviewer:\n${said.join("\n")}`)
  const answered = s.chat
    .filter((m) => m.role === "assistant")
    .flatMap((m) => answerSections(m.text).map((a) => `- ${a.question}`))
  if (answered.length && !shown.length) parts.push(`Questions answered:\n${answered.join("\n")}`)
  return parts.join("\n\n").slice(0, MAX_MATERIAL_CHARS)
}

export const GUIDE_SYSTEM =
  "You keep a short field guide on how one hiring platform runs its interviews and " +
  "assessments, for an assistant that helps a candidate live during them."

export function guideRequest(platform: string, material: string): string {
  const guide = platformGuide(platform)
  return (
    `Platform: ${platform}\n\nThe guide so far${guide ? ` (from ${guide.sessions} sessions)` : ""}:\n` +
    `${guide?.notes || "(nothing yet)"}\n\nWhat the latest session${material.includes("\n\n") ? "s" : ""} showed:\n` +
    `${material}\n\n` +
    "Rewrite the guide to take this in. Cover, as far as the sessions show it: the stages " +
    "and formats (AI interviewer, live call, timed test, written or annotation tasks); the " +
    "kinds of questions and tasks and how they are worded; how material is laid out on " +
    "screen (a passage to scroll through, questions about earlier text, multiple choice, " +
    "free text, counting or rating tasks); timing and rules; and what to watch for when " +
    "answering. Record patterns, not answers to particular questions, and nothing about the " +
    "candidate personally. Keep what is still true from the guide so far and drop what the " +
    "new session contradicts. Short headings with plain bullet points, at most 250 words. " +
    "Reply with the guide only."
  )
}
