export interface Rect {
  x: number
  y: number
  width: number
  height: number
}

/** A small BGRA capture of the screen, used only to notice that it changed. */
export interface Frame {
  data: Buffer
  width: number
  height: number
  /** Where the overlay sits in this frame, so its own redraws are not counted. */
  mask: Rect | null
}

// Text on a page is only a few shades off its background once shrunk, so
// both the per-pixel and the whole-frame thresholds have to be low.
const PIXEL_DELTA = 10

// The frame is judged in a grid of cells so that a part of the screen that
// never stops moving (a webcam preview, the interviewer's video, a spinner)
// can be set aside instead of making the whole screen look permanently busy.
const GRID_X = 16
const GRID_Y = 10
const CELLS = GRID_X * GRID_Y

const inside = (r: Rect | null | undefined, x: number, y: number) =>
  !!r && x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height

/** Per grid cell: how many pixels differ noticeably, and how many were compared. */
function cellChanges(a: Frame, b: Frame): { changed: Uint32Array; counted: Uint32Array } | null {
  if (a.width !== b.width || a.height !== b.height) return null
  const changed = new Uint32Array(CELLS)
  const counted = new Uint32Array(CELLS)
  for (let y = 0; y < a.height; y++) {
    const row = Math.min(GRID_Y - 1, Math.floor((y * GRID_Y) / a.height)) * GRID_X
    for (let x = 0; x < a.width; x++) {
      if (inside(a.mask, x, y) || inside(b.mask, x, y)) continue
      const cell = row + Math.min(GRID_X - 1, Math.floor((x * GRID_X) / a.width))
      const i = (y * a.width + x) * 4
      const la = a.data[i] + a.data[i + 1] * 2 + a.data[i + 2]
      const lb = b.data[i] + b.data[i + 1] * 2 + b.data[i + 2]
      counted[cell]++
      if (Math.abs(la - lb) > PIXEL_DELTA * 4) changed[cell]++
    }
  }
  return { changed, counted }
}

/**
 * Fraction of pixels whose brightness differs noticeably between two frames,
 * leaving out any grid cells flagged in `ignore`.
 */
export function changedFraction(a: Frame, b: Frame, ignore?: Uint8Array): number {
  const cells = cellChanges(a, b)
  if (!cells) return 1
  let changed = 0
  let counted = 0
  for (let c = 0; c < CELLS; c++) {
    if (ignore?.[c]) continue
    changed += cells.changed[c]
    counted += cells.counted[c]
  }
  return counted ? changed / counted : 0
}

const SETTLED_BELOW = 0.0004 // two samples this alike means nothing is moving
const NEW_ABOVE = 0.001 // this different from the last analysed screen is worth a look
const MIN_GAP_MS = 1500
// A change smaller than this, while people are talking, is caption-sized.
const CAPTION_BELOW = 0.03
// A cell with this share of its pixels changing between samples is "active"...
const CELL_ACTIVE = 0.005
// ...and one active in this many of the last few samples is continuous motion.
const HISTORY = 8
const MOTION_AFTER = 5

/**
 * Decides when the screen deserves another look: it must differ from the last
 * screen that was analysed, and have been still for `settleMs`, so a page gets
 * time to finish loading and rendering before it is read. Areas in continuous
 * motion, such as video, are ignored for both tests.
 */
export class ChangeDetector {
  private previous: Frame | null = null
  private analysed: Frame | null = null
  private lastRun = 0
  private stableSince = 0
  private recent: Uint8Array[] = []

  /** `newAbove` is how much of the screen must differ for it to count as new. */
  constructor(
    public settleMs = 2000,
    private newAbove = NEW_ABOVE
  ) {}

  /**
   * Grid cells that have kept changing lately, plus the cells around them: a
   * video's edge rarely lines up with the grid, and the sliver that spills into
   * a neighbouring cell is too small to flag that cell by itself.
   */
  private moving(): Uint8Array {
    const core = new Uint8Array(CELLS)
    for (let c = 0; c < CELLS; c++) {
      let n = 0
      for (const flags of this.recent) n += flags[c]
      if (n >= MOTION_AFTER) core[c] = 1
    }
    const out = new Uint8Array(CELLS)
    for (let c = 0; c < CELLS; c++) {
      if (!core[c]) continue
      const cx = c % GRID_X
      const cy = Math.floor(c / GRID_X)
      for (let y = Math.max(0, cy - 1); y <= Math.min(GRID_Y - 1, cy + 1); y++) {
        for (let x = Math.max(0, cx - 1); x <= Math.min(GRID_X - 1, cx + 1); x++) out[y * GRID_X + x] = 1
      }
    }
    return out
  }

  /** Whether two frames differ in content, disregarding areas of continuous motion. */
  differs(a: Frame, b: Frame): boolean {
    return changedFraction(a, b, this.moving()) > this.newAbove
  }

  /**
   * Feed a fresh sample; returns true when an analysis should start now.
   * `speechRecent` says someone has just been talking: a small change then is
   * almost always captions or a transcript catching up with what was said,
   * which the call check already covers, so it is taken as seen without a look.
   */
  sample(frame: Frame, now: number, busy: boolean, speechRecent = false): boolean {
    const step = this.previous ? cellChanges(this.previous, frame) : null
    this.previous = frame
    if (!step) {
      // First sample, or the screen changed size: start timing from here.
      this.stableSince = now
      this.recent = []
      return false
    }
    const flags = new Uint8Array(CELLS)
    for (let c = 0; c < CELLS; c++) {
      if (step.counted[c] && step.changed[c] / step.counted[c] > CELL_ACTIVE) flags[c] = 1
    }
    this.recent.push(flags)
    if (this.recent.length > HISTORY) this.recent.shift()

    const moving = this.moving()
    let changed = 0
    let counted = 0
    for (let c = 0; c < CELLS; c++) {
      if (moving[c]) continue
      changed += step.changed[c]
      counted += step.counted[c]
    }
    // Anything outside the moving areas changed: the settle clock starts again.
    if (counted && changed / counted >= SETTLED_BELOW) this.stableSince = now
    const settled = now - this.stableSince >= this.settleMs

    const change = this.analysed ? changedFraction(this.analysed, frame, moving) : 1
    const fresh = change > this.newAbove
    if (settled && fresh && speechRecent && change < CAPTION_BELOW) {
      this.analysed = frame
      return false
    }
    if (!settled || !fresh || busy || now - this.lastRun < MIN_GAP_MS) return false
    this.analysed = frame
    this.lastRun = now
    return true
  }

  /** The screen as last sampled was looked at by other means, so it is not new. */
  seen(now: number): void {
    this.analysed = this.previous
    this.lastRun = now
  }

  /** The last analysis failed, so the current screen still needs looking at. */
  retry(now: number, backoffMs: number): void {
    this.analysed = null
    this.lastRun = now + backoffMs - MIN_GAP_MS
  }
}

// Words that mark a line as asking something of the reader. Broad on purpose:
// passing over a real question costs far more than one needless look.
const ASKS =
  /\?|\b(what|why|how|which|who|whom|whose|when|where|explain|describe|select|choose|pick|rate|rank|write|rewrite|implement|solve|given|compare|define|identify|list|tell|evaluate|assess|calculate|compute|find|provide|discuss|justify|summari[sz]e|classify|label|review|question|task|prompt|instructions?|problem|exercise|should|would|could|can you|do you|did you|have you|is the|are the|true or false)\b/i
const MIN_LINE_WORDS = 3
// A screen with fewer words read off it than this was probably not readable
// (a picture, a video, unusual colours), so it cannot be judged from its text.
const MIN_SCREEN_WORDS = 15
const MAX_KNOWN_LINES = 2500

const lineWords = (line: string): string[] =>
  line.toLowerCase().match(/[a-z0-9]+/g)?.filter((w) => w.length > 1) || []

/**
 * Remembers the text of screens already dealt with, so that a screen read
 * locally can be told apart from one that only shows the same text again:
 * scrolled, reflowed, or with the pointer somewhere else.
 */
export class ScreenText {
  private known = new Map<string, Set<string>>()

  private has(words: string[]): boolean {
    const key = words.join(" ")
    if (this.known.has(key)) return true
    // The reader does not spell a line the same way twice, so near enough counts.
    const set = new Set(words)
    for (const other of this.known.values()) {
      if (Math.abs(other.size - set.size) > set.size * 0.3) continue
      let shared = 0
      for (const w of set) if (other.has(w)) shared++
      if (shared / (set.size + other.size - shared) >= 0.8) return true
    }
    return false
  }

  /**
   * What on this screen is worth a request: the lines not seen before that ask
   * for something. `unreadable` when too little text came off the screen to say.
   */
  judge(lines: string[]): { asks: string[]; unreadable: boolean } {
    const all = lines.map((line) => ({ line, words: lineWords(line) }))
    if (all.reduce((n, l) => n + l.words.length, 0) < MIN_SCREEN_WORDS) return { asks: [], unreadable: true }
    const asks = all
      .filter((l) => l.words.length >= MIN_LINE_WORDS && ASKS.test(l.line) && !this.has(l.words))
      .map((l) => l.line)
    return { asks, unreadable: false }
  }

  /**
   * After an answer: the lines it dealt with. A line that asks something is only
   * taken as dealt with when it matches a question that has now been answered,
   * so questions the answer left out are still sent on the next look.
   */
  noteAnswered(lines: string[], answered: string[]): void {
    const done = answered.map((q) => keyWords(q))
    this.note(
      lines.filter((line) => {
        if (!ASKS.test(line)) return true
        const words = keyWords(line)
        if (words.size < MIN_LINE_WORDS) return true
        return done.some((q) => {
          let shared = 0
          for (const w of words) if (q.has(w)) shared++
          return shared / Math.min(words.size, q.size || 1) >= 0.6
        })
      })
    )
  }

  /** These lines have been dealt with: sent for an answer, or found to ask nothing. */
  note(lines: string[]): void {
    for (const line of lines) {
      const words = lineWords(line)
      if (words.length < MIN_LINE_WORDS) continue
      this.known.set(words.join(" "), new Set(words))
    }
    // Oldest first out; a long session scrolls through a lot of text.
    for (const key of this.known.keys()) {
      if (this.known.size <= MAX_KNOWN_LINES) break
      this.known.delete(key)
    }
  }
}

/** Whether a watch or vigil reply says the interview is over. */
export const saysEnded = (reply: string) => /^\s*ENDED\s*$/i.test(reply)

export function watchPrompt(answered: string[]): string {
  const done = answered.length
    ? `\nAlready answered, do not answer these again:\n${answered.map((q) => `- ${q}`).join("\n")}\n`
    : ""
  return (
    "Read my whole screen first, top to bottom and every panel, before deciding anything. " +
    "Then look for questions or problems posed to me that are visible right now: " +
    "quiz, exam, assessment or form questions, coding problems, and questions put to me in a " +
    "chat, document or call. Ignore interface text, navigation, adverts and anything that is " +
    "not asking me for an answer. Live captions or a running transcript of what has been " +
    "said are not new questions: if a question shown there has already been answered " +
    "below, or was just asked aloud in the conversation, do not answer it again. A question " +
    "gets one answer: it stays answered when the page scrolls, reloads, shows it again or " +
    "words it slightly differently, and is only new again if it now comes with details " +
    "that were not there before." +
    done +
    "\nIf the screen clearly shows the interview or assessment is over (a page saying it " +
    "is complete, submitted or finished, thanking me for taking part, or that the call has " +
    "ended), reply with exactly ENDED and nothing else. A page between sections, or one " +
    "asking me to start or continue, is not the end." +
    "\nIf there is nothing new to answer, reply with exactly NONE and nothing else. " +
    "Otherwise answer every new question visible on screen, not only the first one: for " +
    "each, in on-screen order, write a line starting with " +
    "\"### \" followed by the question itself shortened to at most twelve words (keep its " +
    "number if it has one; never use a page or section title in its place). On the next " +
    "line write \"> \" followed by the question as it is worded on screen, in full up to " +
    "about fifty words. Then the answer underneath, following your usual rules. Each answer " +
    "has to fit everything on the screen that the question depends on, such as the task " +
    "instructions and the text, response or code it asks about."
  )
}

/**
 * Asked after each thing said in a vigilant session: respond if the moment
 * calls for it, stay silent otherwise.
 */
export function vigilPrompt(answered: string[]): string {
  const done = answered.length
    ? `\nAlready answered:\n${answered.map((q) => `- ${q}`).join("\n")}\n` +
      "Do not answer the same question a second time, even if it is repeated, rephrased or " +
      "still showing on screen; only new details about it make it worth another response. A new question is still new when it " +
      "is about one of these topics: a follow-up, a request for more detail, or a question " +
      "about an answer already given always gets its own specific response.\n"
    : ""
  return (
    "Stay on watch for me. Look at the last few lines of the conversation, with my screen " +
    "for context. Respond now if any of these has just happened: the other side asked me a " +
    "question; they set me a task or problem; they said something I need to react to, such " +
    "as a correction, a hint, an objection or a new requirement; or I said something " +
    "addressed to you rather than to them. Do not respond to small talk, to my own answers " +
    "to them, or to a sentence that is clearly still unfinished. A question that is also " +
    "shown on my screen as text or a caption is the same question, not a second one. " +
    "When in doubt about " +
    "whether a direct question from the other side needs a response, respond. When the " +
    "new question follows up on an earlier answer, respond as a continuation of that " +
    "answer: same example, same details, only the part they asked about." +
    done +
    "\nIf the interviewer has just clearly closed the whole interview (said it is over, " +
    "thanked me and said goodbye, or said there are no more questions and the call is " +
    "ending), reply with exactly ENDED and nothing else. Moving on to another section or " +
    "asking if I have questions for them is not the end." +
    "\nIf nothing needs a response, reply with exactly NONE and nothing else. Otherwise " +
    "write a line starting with \"### \" followed by the question or point in at most " +
    "twelve words, then the response underneath, following your usual rules."
  )
}

/**
 * Each question in a watch reply as it was worded on screen (the "> " line
 * under its heading), falling back to the heading. Kept for the record.
 */
export function quotedQuestions(reply: string): string[] {
  const out: string[] = []
  const lines = reply.split("\n")
  for (let i = 0; i < lines.length; i++) {
    const heading = lines[i].match(/^###\s+(.+)$/)
    if (!heading) continue
    let quote = ""
    for (let j = i + 1; j < lines.length && j <= i + 3; j++) {
      const q = lines[j].match(/^>\s*(.+)$/)
      if (q) {
        quote = q[1].trim()
        break
      }
      if (lines[j].trim()) break
    }
    out.push(quote || heading[1].trim())
  }
  return out
}

const FILLER = new Set(
  ("the a an of to in on at for and or is are was were be do does did you your yours me my i we our it its " +
    "this that these those with from by as can could would will should what which who how why when where " +
    "question please tell about").split(" ")
)

/** The words that carry a question's meaning. Numbers are kept: they are often all that differs. */
export const keyWords = (question: string): Set<string> =>
  new Set(
    question
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .filter((w) => w && (/\d/.test(w) || (w.length > 1 && !FILLER.has(w))))
  )

/**
 * Whether two wordings are the same question. Deliberately strict: a
 * follow-up or a request for more detail shares a topic with the original but
 * adds words of its own, and must still count as new.
 */
export function sameQuestion(a: string, b: string): boolean {
  const x = keyWords(a)
  const y = keyWords(b)
  if (!x.size || !y.size) return a.trim().toLowerCase() === b.trim().toLowerCase()
  let shared = 0
  for (const w of x) {
    if (y.has(w)) shared++
    // "Question 3" and "Question 4", or the same sum with other figures.
    else if (/\d/.test(w)) return false
  }
  for (const w of y) if (/\d/.test(w) && !x.has(w)) return false
  return shared / (x.size + y.size - shared) >= 0.75
}

/**
 * An unprompted reply without the parts that answer something already
 * answered, since asking the model not to repeat itself is not enough. With
 * `partial`, the reply is still arriving: a part is held back until enough of
 * it is in to tell which question it is for.
 */
export function withoutRepeats(reply: string, known: string[], partial: boolean): string {
  const parts = reply.split(/^(?=###\s)/m)
  return parts
    .filter((part, n) => {
      const lines = part.split("\n")
      const heading = lines[0].match(/^###\s+(.+)$/)
      if (!heading) return !(partial && n === parts.length - 1 && /^#{1,3}\s*$/.test(part.trim()))
      const body = lines.slice(1).filter((l) => l.trim())
      if (partial && n === parts.length - 1) {
        // The heading is needed in full, and so is the line under it when
        // that quotes the question; an answer can start showing straight away.
        const last = lines[lines.length - 1]
        if (lines.length < 2 || !body.length || (body.length === 1 && body[0] === last && last.startsWith(">"))) {
          return false
        }
      }
      const quote = body[0]?.match(/^>\s*(.+)$/)?.[1]
      return !known.some((k) => sameQuestion(k, heading[1]) || (!!quote && sameQuestion(k, quote)))
    })
    .join("")
}

/**
 * Each question answered in a reply written under "### question" headings:
 * the question in its fullest wording, and the answer given beneath it.
 */
export function answerSections(reply: string): { question: string; answer: string }[] {
  return reply
    .split(/^(?=###\s)/m)
    .map((part) => {
      const lines = part.split("\n")
      const heading = lines[0].match(/^###\s+(.+)$/)
      if (!heading) return null
      const body = lines.slice(1)
      const first = body.findIndex((l) => l.trim())
      const quote = first >= 0 ? body[first].match(/^>\s*(.+)$/) : null
      return {
        question: (quote ? quote[1] : heading[1]).trim(),
        answer: body.slice(quote ? first + 1 : 0).join("\n").trim()
      }
    })
    .filter((s): s is { question: string; answer: string } => !!s && !!s.answer)
}

/** The "### question" headings from a watch reply, used to avoid repeats. */
export const answeredIn = (reply: string): string[] =>
  [...reply.matchAll(/^###\s+(.+)$/gm)].map((m) => m[1].trim())

// --- Has the user answered yet? ---

export const DONE_SYSTEM =
  "You keep track of which questions a person has finished answering during a live " +
  "interview or call, from a transcript and sometimes an image of their screen. \"Me\" is " +
  "that person and \"Them\" is everyone else. You are careful: you only say a question is " +
  "answered when there is direct evidence. You reply with JSON only."

/**
 * `evidence` is the conversation since the first of these questions came up,
 * with a marker line where each answer was put on display.
 */
export function doneCheckPrompt(
  questions: { question: string; source: "screen" | "call" }[],
  evidence: string,
  hasScreen: boolean
): string {
  return `I have suggested answers on display for these questions:
${questions
  .map((q, i) => `${i + 1}. ${q.question} (${q.source === "screen" ? "was on my screen" : "asked in the call"})`)
  .join("\n")}

What has happened since (most recent last):
${evidence || "(nothing has been said since)"}

For each question, decide whether I am finished with it.

A question that was on my screen is finished when ${
    hasScreen
      ? "the attached image of my screen, as it is now, shows that I have moved on from it: a different question or page has taken its place, or my answer to it is shown as submitted, or a complete answer is entered and I have clearly gone on to something else. It is NOT finished while I may still be typing: an answer that is partly entered, cut off mid-sentence, or shorter than the question calls for means I am still working on it. A question that has only scrolled out of view while the same page or form is still open is not finished either. First work out whether that question's wording is still visible in the image."
      : "I have said my whole answer to it aloud (there is no screen image this time, so if I have not, it is not finished)."
  }
A question asked in the call is finished only when, after its answer was put on display, my lines ("Me") give a complete answer to it that has come to a natural end. It is NOT finished if I have only begun: a first sentence, a filler like "sure" or "let me think", a line that trails off or ends mid-thought, or an answer that has so far covered only part of what was asked all mean I am still answering.

These never make a question finished: the other side asking or saying something else, time passing, or a question still being visible on screen with nothing entered. When unsure whether I am finished, say I am not.

Reply with a JSON array only, one object per question in order, for example [{"n":1,"still_visible_on_screen":true,"answered":false,"why":"the question is still shown and nothing is entered"}]. Use null for still_visible_on_screen when there is no image or the question was asked in the call.`
}

/** Indexes (zero-based) of the questions reported as answered. */
export function parseDone(raw: string, count: number): number[] {
  const json = raw.match(/\[[\s\S]*\]/)
  if (!json) return []
  try {
    return (JSON.parse(json[0]) as any[])
      .filter((r) => r?.answered === true && Number.isInteger(r.n) && r.n >= 1 && r.n <= count)
      .map((r) => r.n - 1)
  } catch {
    return []
  }
}
