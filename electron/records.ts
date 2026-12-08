import { app } from "electron"
import fs from "node:fs"
import path from "node:path"
import { Config } from "./config"
import { streamChat } from "./llm"
import { Session } from "./sessions"

/**
 * Where interview records are kept: an "interviews" folder in the project when
 * running from source, or in Documents for an installed build (whose own
 * folder is read-only).
 */
export function recordsRoot(cfg: Config): string {
  if (cfg.recordsDir.trim()) return cfg.recordsDir.trim()
  return app.isPackaged
    ? path.join(app.getPath("documents"), "Cluely Interviews")
    : path.join(app.getAppPath(), "interviews")
}

/** "Kijani Health" -> "Kijani-Health": safe in a file name on any system. */
const slug = (s: string, max = 40) =>
  s
    .normalize("NFKD")
    .replace(/[^\w\s-]/g, "")
    .trim()
    .replace(/[\s_]+/g, "-")
    .replace(/-+/g, "-")
    .slice(0, max)
    .replace(/-$/, "")

const pad = (n: number) => String(n).padStart(2, "0")
const day = (ms: number) => {
  const d = new Date(ms)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}
const clock = (ms: number) => {
  const d = new Date(ms)
  return `${pad(d.getHours())}${pad(d.getMinutes())}`
}
const offset = (ms: number) => {
  const total = Math.max(0, Math.floor(ms / 1000))
  return `${pad(Math.floor(total / 60))}:${pad(total % 60)}`
}

/** "Kijani-Health_Data-Analyst", or "Interview" when neither is known. */
function subject(session: Session): string {
  return [session.company, session.role].map((s) => slug(s || "")).filter(Boolean).join("_") || "Interview"
}

/** The folder for one interview, e.g. interviews/2026-10-07_1014_Kijani-Health_Data-Analyst. */
export function recordDir(cfg: Config, session: Session): string {
  return (
    session.recordDir ||
    path.join(recordsRoot(cfg), `${day(session.startedAt)}_${clock(session.startedAt)}_${subject(session)}`)
  )
}

/** File names carry the subject and date so they still make sense outside their folder. */
const fileName = (session: Session, what: string) =>
  `${subject(session)}_${day(session.startedAt)}_${what}.md`

function heading(session: Session, what: string): string {
  const about = [session.role, session.company].filter(Boolean).join(" at ") || "Interview"
  const started = new Date(session.startedAt)
  const minutes = session.endedAt ? Math.max(1, Math.round((session.endedAt - session.startedAt) / 60000)) : null
  return [
    `# ${what}: ${about}`,
    "",
    `- Date: ${started.toLocaleDateString(undefined, { weekday: "long", year: "numeric", month: "long", day: "numeric" })}`,
    `- Started: ${started.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`,
    minutes ? `- Length: ${minutes} minute${minutes === 1 ? "" : "s"}` : "",
    session.role ? `- Role: ${session.role}` : "",
    session.company ? `- Company: ${session.company}` : "",
    session.platform ? `- Platform: ${session.platform}` : "",
    session.project ? `- Project: ${session.project}` : "",
    session.aiInterviewer
      ? `- Interviewer: ${session.interviewerName || "AI interviewer"} (AI agent)`
      : session.interviewerName
        ? `- Interviewer: ${session.interviewerName}`
        : "",
    ""
  ]
    .filter((l, i, all) => l !== "" || all[i - 1] !== "")
    .join("\n")
}

/** Correct spellings for the summary, since speech-to-text guesses at names. */
const names = (session: Session) => {
  const known = [
    session.company ? `the company is "${session.company}"` : "",
    session.role ? `the role is "${session.role}"` : "",
    session.interviewerName ? `the interviewer is "${session.interviewerName}"` : ""
  ].filter(Boolean)
  return known.length
    ? `Correct spellings: ${known.join(", ")}. The transcript may have misheard these; use the correct spelling.`
    : ""
}

const interviewer = (session: Session) =>
  session.interviewerName
    ? `${session.interviewerName}${session.aiInterviewer ? " (AI)" : ""}`
    : session.aiInterviewer
      ? "AI interviewer"
      : "Interviewer"

function transcriptText(session: Session): string {
  if (!session.transcript.length) return "_Nothing was transcribed in this session._\n"
  return (
    session.transcript
      .map(
        (l) =>
          `**[${offset(l.t - session.startedAt)}] ${l.speaker === "me" ? "Me" : interviewer(session)}:** ${l.text}`
      )
      .join("\n\n") + "\n"
  )
}

function answersText(session: Session): string {
  if (!session.chat.length) return "_Cluely gave no answers in this session._\n"
  const out: string[] = []
  for (const m of session.chat) {
    if (m.role === "user") out.push(`## ${m.text.replace(/^\((.*)\)$/, "$1")}`, "")
    else out.push(m.text.trim(), "")
  }
  return out.join("\n")
}

/**
 * Writes everything that needs no model: the transcript and the answers that
 * were suggested. Safe to call again; files are replaced.
 */
export function writeRecords(cfg: Config, session: Session): string {
  const dir = recordDir(cfg, session)
  fs.mkdirSync(dir, { recursive: true })
  session.recordDir = dir
  fs.writeFileSync(
    path.join(dir, fileName(session, "transcript")),
    `${heading(session, "Transcript")}\n${transcriptText(session)}`
  )
  fs.writeFileSync(
    path.join(dir, fileName(session, "suggested-answers")),
    `${heading(session, "Answers Cluely suggested")}\n${answersText(session)}`
  )
  return dir
}

export function writeNotesRecord(session: Session): void {
  if (!session.recordDir || !session.notes) return
  fs.writeFileSync(
    path.join(session.recordDir, fileName(session, "notes")),
    `${heading(session, "Notes")}\n${session.notes.trim()}\n`
  )
}

export const questionsFile = (session: Session): string | null =>
  session.recordDir ? path.join(session.recordDir, fileName(session, "questions-summary")) : null

/** The questions asked in the interview, aloud and on screen, with how each went. */
export async function writeQuestionsSummary(cfg: Config, session: Session): Promise<void> {
  const file = questionsFile(session)
  if (!file) return
  const onScreen = (session.screenQuestions || [])
    .map((q) => `- [${offset(q.t - session.startedAt)}] ${q.question}`)
    .join("\n")
  const spoken = session.transcript
    .map((l) => `[${offset(l.t - session.startedAt)}] ${l.speaker === "me" ? "Me" : "Interviewer"}: ${l.text}`)
    .join("\n")

  if (!session.transcript.length && !onScreen) {
    fs.writeFileSync(file, `${heading(session, "Questions asked")}\n_No questions were recorded in this session._\n`)
    return
  }
  try {
    const body = await streamChat(
      cfg,
      "You write an accurate record of the questions asked in a job interview, for the " +
        "candidate to review afterwards. \"Me\" is the candidate. Report only what the record " +
        "supports; never invent a question or an answer." +
        (session.aiInterviewer
          ? " The interviewer was an AI agent: leave out its introduction, platform " +
            "instructions and acknowledgements, and count a question it repeated or " +
            "rephrased, or showed on screen as well as speaking, as one question."
          : ""),
      [
        {
          role: "user",
          text: `Write the record in Markdown, in exactly this shape${cfg.outputLanguage ? `, in ${cfg.outputLanguage}` : ""}:

## Overview
<two or three sentences on what the interview covered and how it went>

## Questions asked
<a numbered list. For each question:
1. **<the question, tidied up but faithful>**
   - Asked: <"aloud by the interviewer" or "shown on screen">, at <mm:ss>
   - My answer: <one or two sentences on what I actually said, or "No answer in the transcript">
>

## Topics covered
<short bullets>

## To follow up or prepare
<bullets: every question above with no answer in the transcript, plus anything I answered weakly, promised to send, or should revise; "Nothing noted" only if there is truly nothing>

Include every question put to the candidate, both spoken and on screen, in the order they came up. Leave out small talk and the candidate's own questions to the interviewer, except list those in one closing line under "Questions asked" as "Questions I asked: ...".
Rules for what counts as a question:
- Not a question: checks before the interview starts or between questions, such as "Are you ready to begin?", "Can you hear me?", consent and microphone or camera checks.
- A question that was repeated or rephrased, or shown on screen as well as spoken, is listed once, at the time it was first asked. If it was repeated, add "(repeated)" after "Asked:".
- An answer I gave after a repeat belongs to that one question.
${names(session)}

Spoken conversation:
${spoken || "(nothing was transcribed)"}

Questions and problems that appeared on the candidate's screen:
${onScreen || "(none recorded)"}`
        }
      ],
      () => {},
      AbortSignal.timeout(120000)
    )
    fs.writeFileSync(file, `${heading(session, "Questions asked")}\n${body.trim()}\n`)
  } catch (err: any) {
    // Leave a clear marker rather than nothing; it is rewritten on the next
    // launch or from the dashboard.
    fs.writeFileSync(
      file,
      `${heading(session, "Questions asked")}\n_The summary could not be written yet (${err?.message || err}). ` +
        `It will be retried the next time Cluely starts, or use "Rewrite summary" on this meeting in the dashboard._\n${PENDING}\n`
    )
    throw err
  }
}

const PENDING = "<!-- cluely: summary pending -->"

/** True when the questions summary still has to be (re)written. */
export function summaryPending(session: Session): boolean {
  const file = questionsFile(session)
  if (!file) return false
  try {
    return fs.readFileSync(file, "utf8").includes(PENDING)
  } catch {
    return true
  }
}
