import { net } from "electron"
import { Config } from "./config"
import { INTERVIEW_PLAYBOOK, SPOKEN_STYLE } from "./prompts"

// Requests go through Chromium's network stack rather than Node's fetch. Node
// drops an idle connection after 4 s, so nearly every answer paid for a new
// TCP and TLS handshake (measured: ~550 ms a request after a pause, against
// ~210 ms on a kept HTTP/2 connection).
const fetch = (input: string, init?: RequestInit): Promise<Response> =>
  net.fetch(input, init as Parameters<typeof net.fetch>[1]) as unknown as Promise<Response>

export interface ChatTurn {
  role: "user" | "assistant"
  text: string
  imageJpegBase64?: string
  /** Earlier screens, oldest first, sent ahead of the current one. */
  earlierImages?: string[]
  /** Any other document the model can read directly, such as a PDF. */
  attachment?: { mimeType: string; data: string }
}

const geminiBase = () =>
  (process.env.GEMINI_BASE_URL || "https://generativelanguage.googleapis.com").replace(/\/$/, "")

/** The provider turned the request away for having used up its allowance. */
class QuotaError extends Error {
  /** How soon the provider said to come back, when it said. */
  retryMs?: number
}

async function failure(res: Response, provider: string): Promise<Error> {
  let detail = `${res.status} ${res.statusText}`
  try {
    const body = await res.json()
    detail = body?.error?.message || body?.error || detail
  } catch {
    // keep the status line
  }
  if (res.status !== 429) return new Error(`${provider}: ${detail}`)
  const quota = new QuotaError(`${provider}: ${detail}`)
  const wait = Number(res.headers.get("retry-after"))
  // Gemini gives the wait in its message instead ("Please retry in 10h48m39.6s").
  const told = String(detail).match(/retry in (?:(\d+)h)?(?:(\d+)m(?!s))?(?:([\d.]+)s)?/i)
  if (wait > 0) quota.retryMs = wait * 1000
  else if (told?.[0].match(/\d/)) {
    quota.retryMs = (Number(told[1] || 0) * 3600 + Number(told[2] || 0) * 60 + Number(told[3] || 0)) * 1000
  }
  return quota
}

// Tried in order when a model is overloaded, rate limited or not responding.
// A slightly weaker answer now beats a perfect one after the moment has passed.
// Each model has its own free daily quota, so a spare also adds allowance.
const FALLBACK_MODELS = ["gemini-3.5-flash-lite", "gemini-3.1-flash-lite", "gemini-3.8-flash"]
const BUSY = new Set([429, 500, 503])
// First pass is impatient so a stuck model costs little; if every model is
// slow, the second pass waits properly rather than giving up.
const FIRST_BYTE_MS = [8000, 30000]
const STALL_MS = 20000
const BENCH_MS = 60000

// Models that just failed are skipped for a while, so one struggling model
// does not add a delay to every request.
const benched = new Map<string, number>()
// A model that keeps failing is rested for longer each time (1, 4, 16 min...),
// so a stalled model is not retried, and waited on, every minute.
const strikes = new Map<string, number>()
const MAX_BENCH_MS = 30 * 60000

function bench(model: string) {
  const n = (strikes.get(model) || 0) + 1
  strikes.set(model, n)
  benched.set(model, Date.now() + Math.min(MAX_BENCH_MS, BENCH_MS * 4 ** (n - 1)))
}

let usageReport: ((model: string, prompt: number, cached: number) => void) | null = null
/** Lets the app record how large each prompt was and how much of it was served from cache. */
export function onUsage(report: (model: string, prompt: number, cached: number) => void): void {
  usageReport = report
}

/** The Gemini model that served the most recent request, for diagnostics. */
export let lastGeminiModel = ""
// When only the patient pass got through, the whole service is slow: skip the
// impatient pass for a while instead of paying for it on every request.
let slowUntil = 0

interface Attempt {
  res: Response
  model: string
  /** Cancels this attempt only, leaving the caller's own signal alone. */
  cancel: AbortController
}

// A model that has not started answering by now is probably overloaded (it
// can take 30 s or more when Gemini is busy): the next model is asked as well,
// and whichever answers first is used. Healthy first words take 0.5-2 s.
const HEDGE_MS = 2500

/**
 * POSTs to the first model that starts answering in time. A slow model gets a
 * second model raced against it; busy or silent models are skipped; if every
 * one fails, the list is tried once more.
 */
async function geminiPostOneKey(
  cfg: Config,
  model: string,
  method: string,
  body: unknown,
  signal?: AbortSignal,
  skip: string[] = [],
  quick = false,
  // With several keys: a model at its limit on this key is reported here, not
  // benched (it is still fine on the other keys), and when another key can
  // still serve it the request is handed over instead of dropping to a lesser model.
  keyed?: { spent: (m: string, err: QuotaError) => void; elsewhere: (m: string) => boolean }
): Promise<Attempt> {
  const all = [...new Set([model, ...FALLBACK_MODELS])].filter((m) => !skip.includes(m))
  const rested = all.filter((m) => (benched.get(m) || 0) < Date.now())
  const models = rested.length ? rested : all
  const payload = JSON.stringify(body)
  let problem: Error = new Error("Gemini: no model available.")
  // A quota error explains the failure better than a later timeout does.
  let quota: Error | null = null
  // Models found at their limit on this key: not asked again in a later round.
  const outOfQuota = new Set<string>()

  type Outcome = { m: string; cancel: AbortController; res?: Response; err?: any; timedOut: boolean }
  const launch = (m: string, patience: number): { cancel: AbortController; done: Promise<Outcome> } => {
    const cancel = new AbortController()
    const onAbort = () => cancel.abort()
    signal?.addEventListener("abort", onAbort, { once: true })
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      cancel.abort()
    }, patience)
    const done = fetch(`${geminiBase()}/v1beta/models/${m}:${method}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": cfg.geminiApiKey },
      body: payload,
      signal: cancel.signal
    }).then(
      (res): Outcome => ({ m, cancel, res, timedOut }),
      (err): Outcome => ({ m, cancel, err, timedOut })
    ).finally(() => {
      clearTimeout(timer)
      signal?.removeEventListener("abort", onAbort)
    })
    return { cancel, done }
  }

  // `quick`: another provider is standing by, so one impatient pass is enough.
  const rounds = quick ? 1 : FIRST_BYTE_MS.length
  for (let round = !quick && slowUntil > Date.now() ? 1 : 0; round < rounds; round++) {
    const queue = models.filter((m) => !outOfQuota.has(m))
    const running = new Map<string, { cancel: AbortController; done: Promise<Outcome> }>()
    // A dropped connection is retried once on the same model straight away.
    const retried = new Set<string>()
    const next = () => {
      const m = queue.shift()
      if (m) running.set(m, launch(m, FIRST_BYTE_MS[round]))
    }
    next()
    while (running.size) {
      signal?.throwIfAborted()
      let hedge: NodeJS.Timeout | undefined
      const hedged = new Promise<"hedge">((resolve) => {
        // Never more than two at once.
        if (queue.length && running.size < 2) hedge = setTimeout(() => resolve("hedge"), HEDGE_MS)
      })
      const first = await Promise.race([hedged, ...[...running.values()].map((r) => r.done)])
      clearTimeout(hedge)
      if (first === "hedge") {
        next()
        continue
      }
      const { m, res, err, timedOut } = first
      running.delete(m)
      if (res?.ok) {
        for (const other of running.values()) other.cancel.abort()
        if (round) slowUntil = Date.now() + 2 * BENCH_MS
        strikes.delete(m)
        lastGeminiModel = m
        return { res, model: m, cancel: first.cancel }
      }
      if (res) {
        problem = await failure(res, "Gemini")
        if (!BUSY.has(res.status)) {
          for (const other of running.values()) other.cancel.abort()
          throw problem
        }
        if (res.status === 429 && keyed && problem instanceof QuotaError) {
          quota = problem
          outOfQuota.add(m)
          keyed.spent(m, problem)
          if (keyed.elsewhere(m)) {
            for (const other of running.values()) other.cancel.abort()
            throw problem
          }
          next()
          continue
        }
        if (res.status === 429) quota = problem
        bench(m)
      } else if (signal?.aborted) {
        for (const other of running.values()) other.cancel.abort()
        throw err
      } else if (timedOut) {
        problem = new Error(`Gemini: ${m} gave no answer within ${FIRST_BYTE_MS[round] / 1000} seconds.`)
        bench(m)
      } else if (!retried.has(m)) {
        retried.add(m)
        const cause = err?.cause?.code || err?.cause?.message || err?.message || "network error"
        problem = new Error(`Gemini: couldn't reach ${m} (${cause}). Check your connection.`)
        running.set(m, launch(m, FIRST_BYTE_MS[round]))
        continue
      } else {
        bench(m)
      }
      // That one is out: its place goes to the next model straight away.
      next()
    }
  }
  throw quota || problem
}

// Reads a streamed body line by line; both providers frame their chunks as lines.
async function eachLine(res: Response, onLine: (line: string) => void) {
  const reader = res.body!.getReader()
  const decoder = new TextDecoder()
  let buf = ""
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    buf += decoder.decode(value, { stream: true })
    let nl: number
    while ((nl = buf.indexOf("\n")) >= 0) {
      onLine(buf.slice(0, nl).trimEnd())
      buf = buf.slice(nl + 1)
    }
  }
  if (buf.trim()) onLine(buf.trim())
}

function geminiBody(system: string, turns: ChatTurn[]) {
  return {
    systemInstruction: { parts: [{ text: system }] },
    contents: turns.map((t) => ({
      role: t.role === "assistant" ? "model" : "user",
      parts: [
        ...[...(t.earlierImages || []), ...(t.imageJpegBase64 ? [t.imageJpegBase64] : [])].map((data) => ({
          inlineData: { mimeType: "image/jpeg", data }
        })),
        ...(t.attachment ? [{ inlineData: t.attachment }] : []),
        { text: t.text }
      ]
    }))
  }
}

const partsText = (chunk: any): string =>
  (chunk?.candidates?.[0]?.content?.parts || [])
    .filter((p: any) => !p.thought)
    .map((p: any) => p.text || "")
    .join("")

// --- Several Gemini keys ---
//
// Each key is its own allowance. A key that runs out, or is refused (invalid,
// disabled, billing), is passed over and the next one is used, until it is
// due back.

// A key refused outright (invalid, disabled, billing), and until when.
const keySpentUntil = new Map<string, number>()
// A model at its limit on one key ("key|model"), and until when. Limits are
// per model and per Google project, so the same model on another key is fine.
const modelSpentUntil = new Map<string, number>()
// How long a key that was refused outright is passed over.
const KEY_REFUSED_MS = 10 * 60000
// What Google says about a key that will not work, as opposed to a bad request.
const KEY_REFUSED = /api key|api_key|permission|denied|unauthori[sz]ed|forbidden|billing|disabled|suspended|consumer/i

/** The Gemini keys in the order they are tried: the main one, then the backups. */
export function geminiKeys(cfg: Config): string[] {
  return [...new Set([cfg.geminiApiKey, ...(cfg.geminiBackupKeys || [])].map((k) => k?.trim()).filter(Boolean))]
}

/** Lets the app note when one Gemini key failed and the next was tried. */
let keySwitched: ((from: number, to: number, why: string) => void) | null = null
export function onKeySwitch(report: (from: number, to: number, why: string) => void): void {
  keySwitched = report
}

/**
 * With several keys, a request moves to the next key the moment one is out,
 * keeping the same model: every key's allowance for the chosen model is used
 * before any key drops to a lesser one. The user sees no error and no pause,
 * only an answer: a refusal comes back in a fraction of a second.
 */
async function geminiPost(
  cfg: Config,
  model: string,
  method: string,
  body: unknown,
  signal?: AbortSignal,
  skip: string[] = [],
  quick = false
): Promise<Attempt> {
  const keys = geminiKeys(cfg)
  if (keys.length <= 1) return geminiPostOneKey(cfg, model, method, body, signal, skip, quick)
  const models = [...new Set([model, ...FALLBACK_MODELS])].filter((m) => !skip.includes(m))
  const pair = (k: string, m: string) => `${k}|${m}`
  const usable = (k: string, m: string) =>
    (keySpentUntil.get(k) || 0) <= Date.now() && (modelSpentUntil.get(pair(k, m)) || 0) <= Date.now()
  let last: unknown = null
  let previous: string | null = null
  // Each pass rules out at least one key or one key's model, so this ends.
  for (let pass = 0; pass <= keys.length * models.length; pass++) {
    // The key that can serve the most preferred model, earliest in the list.
    let pick: string | undefined
    for (const m of models) {
      pick = keys.find((k) => usable(k, m))
      if (pick) break
    }
    if (!pick) break
    const key = pick
    if (previous && previous !== key) {
      keySwitched?.(keys.indexOf(previous) + 1, keys.indexOf(key) + 1, (last as any)?.message || "")
    }
    previous = key
    try {
      return await geminiPostOneKey(
        { ...cfg, geminiApiKey: key },
        model,
        method,
        body,
        signal,
        [...skip, ...models.filter((m) => !usable(key, m))],
        quick,
        {
          spent: (m, err) => modelSpentUntil.set(pair(key, m), Date.now() + (err.retryMs || SPENT_MS)),
          elsewhere: (m) => keys.some((k) => k !== key && usable(k, m))
        }
      )
    } catch (err: any) {
      if (signal?.aborted) throw err
      last = err
      if (err instanceof QuotaError) continue // recorded per model as it came in
      if (KEY_REFUSED.test(err?.message || "")) {
        keySpentUntil.set(key, Date.now() + KEY_REFUSED_MS)
        continue
      }
      // Busy, slow or unreachable: not about the key, so another key will not help.
      throw err
    }
  }
  // Every key is out for every model: say when the first one is back.
  const backAt = Math.min(
    ...keys.flatMap((k) =>
      models.map((m) => Math.max(keySpentUntil.get(k) || 0, modelSpentUntil.get(pair(k, m)) || 0))
    )
  )
  const quota = new QuotaError((last as any)?.message || "Gemini: every key is at its limit.")
  quota.retryMs = Math.max(1000, backAt - Date.now())
  throw last instanceof QuotaError || !last ? quota : last
}

async function streamGemini(
  cfg: Config,
  system: string,
  turns: ChatTurn[],
  onDelta: (delta: string) => void,
  signal?: AbortSignal,
  model?: string,
  quick = false
): Promise<string> {
  if (!geminiKeys(cfg).length) throw new Error("No Gemini API key set. Add one in Settings.")
  const tried: string[] = []
  for (;;) {
    const { res, model: used, cancel } = await geminiPost(
      cfg,
      model || cfg.chatModel,
      "streamGenerateContent?alt=sse",
      geminiBody(system, turns),
      signal,
      tried,
      quick
    )
    tried.push(used)
    let full = ""
    let usage: { promptTokenCount?: number; cachedContentTokenCount?: number } | null = null
    let stall = setTimeout(() => cancel.abort(), STALL_MS)
    try {
      await eachLine(res, (line) => {
        clearTimeout(stall)
        stall = setTimeout(() => cancel.abort(), STALL_MS)
        if (!line.startsWith("data:")) return
        try {
          const chunk = JSON.parse(line.slice(5))
          if (chunk?.usageMetadata) usage = chunk.usageMetadata
          const delta = partsText(chunk)
          if (delta) {
            full += delta
            onDelta(delta)
          }
        } catch {
          // ignore keep-alives and partial frames
        }
      })
    } catch (err) {
      if (signal?.aborted) throw err
      // The stream died or stalled; keep what arrived, or move to the next model.
    } finally {
      clearTimeout(stall)
    }
    if (full) {
      if (usage) usageReport?.(used, usage.promptTokenCount || 0, usage.cachedContentTokenCount || 0)
      return full
    }
    bench(used)
    if (tried.length > FALLBACK_MODELS.length) {
      throw new Error("Gemini returned an empty reply. Try again.")
    }
  }
}

async function streamOllama(
  cfg: Config,
  system: string,
  turns: ChatTurn[],
  onDelta: (delta: string) => void,
  signal?: AbortSignal
): Promise<string> {
  let res: Response
  try {
    res = await fetch(`${cfg.ollamaUrl.replace(/\/$/, "")}/api/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: cfg.ollamaModel,
        stream: true,
        messages: [
          { role: "system", content: system },
          ...turns.map((t) => ({
            role: t.role,
            content: t.text,
            ...(t.imageJpegBase64 ? { images: [...(t.earlierImages || []), t.imageJpegBase64] } : {})
          }))
        ]
      }),
      signal
    })
  } catch (e: any) {
    if (e?.name === "AbortError") throw e
    throw new Error(`Can't reach Ollama at ${cfg.ollamaUrl}. Is it running?`)
  }
  if (!res.ok) throw await failure(res, "Ollama")
  let full = ""
  await eachLine(res, (line) => {
    if (!line) return
    try {
      const delta = JSON.parse(line)?.message?.content || ""
      if (delta) {
        full += delta
        onDelta(delta)
      }
    } catch {
      // ignore malformed lines
    }
  })
  return full
}

const groqBase = () => (process.env.GROQ_BASE_URL || "https://api.groq.com/openai/v1").replace(/\/$/, "")
// The free tier allows 1000 answer tokens a minute and turns away a request
// that could go over on its own.
const GROQ_ANSWER_TOKENS = 800

/** Providers that take OpenAI-style requests. */
type Compatible = "groq" | "openrouter"

const COMPATIBLE: Record<
  Compatible,
  {
    name: string
    base: () => string
    key: (c: Config) => string
    model: (c: Config) => string
    extra: object
    earlier: boolean
    /** Most input tokens one request may use, when the provider caps them per minute. */
    budget?: number
  }
> = {
  groq: {
    name: "Groq",
    base: groqBase,
    key: (c) => c.groqApiKey,
    model: (c) => c.groqModel,
    extra: { max_completion_tokens: GROQ_ANSWER_TOKENS },
    // Earlier screens are left out: with them a request outgrew the free
    // tier's whole per-minute allowance and was refused outright.
    earlier: false,
    // The free tier allows 6,000-7,000 input tokens a minute, and a request
    // bigger than that is refused outright ("Request too large"), however
    // long it waits. A screen read is kept to about 6,000, with room to spare.
    budget: 6000
  },
  openrouter: {
    name: "OpenRouter",
    base: () => (process.env.OPENROUTER_BASE_URL || "https://openrouter.ai/api/v1").replace(/\/$/, ""),
    key: (c) => c.openrouterApiKey,
    model: (c) => c.openrouterModel,
    extra: {},
    earlier: true
  }
}

// Rough token counts, on the high side so a request stays under a hard cap.
// Measured against Groq's own count: about 4.4 characters a token.
const CHARS_PER_TOKEN = 4
const textTokens = (text: string) => Math.ceil(text.length / CHARS_PER_TOKEN)
// Groq counts an image as about 2,000 tokens whatever its size, so shrinking
// the screenshot saves nothing and only makes it harder to read.
const IMAGE_TOKENS = 2000
// Even a small budget keeps the latest few messages: a follow-up needs them.
const MIN_HISTORY = 2

/**
 * Parts of the instructions that can go when a request has to be small, least
 * needed first: the interview playbook, then the speaking style, then notes
 * learned from earlier sessions. The core rules and the user's own material
 * (CV, job description) always stay.
 */
const OPTIONAL_PARTS: { name: string; cut: (system: string) => string }[] = [
  { name: "interview playbook", cut: (s) => s.replace(INTERVIEW_PLAYBOOK, "") },
  { name: "speaking style", cut: (s) => s.replace(SPOKEN_STYLE, "") },
  { name: "learned platform notes", cut: (s) => s.replace(/\n\nWhat earlier sessions on [\s\S]*?now always comes first\./, "") }
]

/**
 * Cuts a request down to `budget` input tokens: first the optional parts of
 * the instructions, then the oldest messages. The screen and the latest
 * question are what matter most, so they are always sent whole.
 */
function fitBudget(
  system: string,
  turns: ChatTurn[],
  budget: number
): { system: string; turns: ChatTurn[]; note: string } {
  const last = turns[turns.length - 1]
  let history = turns.slice(0, -1)
  const cost = () =>
    textTokens(system) +
    turns.slice(-1).concat(history).reduce((n, t) => n + textTokens(t.text) + 4, 0) +
    (last?.imageJpegBase64 ? IMAGE_TOKENS : 0)
  const before = cost()
  const dropped: string[] = []
  for (const part of OPTIONAL_PARTS) {
    if (cost() <= budget) break
    const cut = part.cut(system)
    if (cut !== system) {
      system = cut
      dropped.push(part.name)
    }
  }
  const startCount = history.length
  while (history.length > MIN_HISTORY && cost() > budget) history = history.slice(1)
  // The conversation has to open with the user's side.
  while (history.length && history[0].role !== "user") history = history.slice(1)
  if (history.length < startCount) dropped.push(`${startCount - history.length} older message(s)`)
  const note = dropped.length
    ? `~${before} -> ~${cost()} input tokens (budget ${budget}), left out: ${dropped.join(", ")}`
    : ""
  return { system, turns: [...history, last], note }
}

/** Lets the app note how a request was cut down to fit. */
let fitted: ((provider: string, note: string) => void) | null = null
export function onFitted(report: (provider: string, note: string) => void): void {
  fitted = report
}

async function streamCompatible(
  which: Compatible,
  cfg: Config,
  system: string,
  turns: ChatTurn[],
  onDelta: (delta: string) => void,
  signal?: AbortSignal
): Promise<string> {
  const { name, base, key, model, extra, earlier, budget } = COMPATIBLE[which]
  if (!key(cfg)) throw new Error(`No ${name} API key set. Add one in Settings.`)
  if (turns.some((t) => t.attachment)) throw new Error(`${name} can't read this kind of file.`)
  if (budget && turns.length) {
    const fit = fitBudget(system, turns, budget)
    system = fit.system
    turns = fit.turns
    if (fit.note) fitted?.(name, fit.note)
  }
  const body = JSON.stringify({
    model: model(cfg),
    stream: true,
    ...extra,
    messages: [
      { role: "system", content: system },
      ...turns.map((t) => ({
        role: t.role,
        content: t.imageJpegBase64
          ? [
              { type: "text", text: t.text },
              ...[...(earlier ? t.earlierImages || [] : []), t.imageJpegBase64].map((data) => ({
                type: "image_url",
                image_url: { url: `data:image/jpeg;base64,${data}` }
              }))
            ]
          : t.text
      }))
    ]
  })
  const cancel = new AbortController()
  const onAbort = () => cancel.abort()
  signal?.addEventListener("abort", onAbort, { once: true })
  // Impatient until the first words arrive, as with Gemini.
  let stall = setTimeout(() => cancel.abort(), FIRST_BYTE_MS[0])
  let full = ""
  try {
    signal?.throwIfAborted()
    const res = await fetch(`${base()}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key(cfg)}`, "x-title": "Cluely" },
      body,
      signal: cancel.signal
    })
    if (!res.ok) throw await failure(res, name)
    await eachLine(res, (line) => {
      clearTimeout(stall)
      stall = setTimeout(() => cancel.abort(), STALL_MS)
      if (!line.startsWith("data:")) return
      try {
        const delta = JSON.parse(line.slice(5))?.choices?.[0]?.delta?.content || ""
        if (delta) {
          full += delta
          onDelta(delta)
        }
      } catch {
        // ignore the closing [DONE] and partial frames
      }
    })
    if (!full) throw new Error(`${name} returned an empty reply. Try again.`)
    return full
  } catch (err: any) {
    if (signal?.aborted || (err instanceof Error && err.message.startsWith(name))) throw err
    // The stream stalled; keep what arrived.
    if (full) return full
    if (cancel.signal.aborted) throw new Error(`${name}: the answer stalled.`)
    const cause = err?.cause?.code || err?.cause?.message || err?.message || "network error"
    throw new Error(`${name}: couldn't reach it (${cause}). Check your connection.`)
  } finally {
    clearTimeout(stall)
    signal?.removeEventListener("abort", onAbort)
  }
}

// How long a cloud provider that ran out of allowance is passed over, unless
// it said when to come back. Short: most limits are per minute, and a long
// guess left the screen unread well after the limit had cleared.
const SPENT_MS = 60000
// A per-minute limit clears in seconds; with nobody to stand in, waiting this
// long beats failing.
const QUOTA_WAIT_MS = 20000
// How long a live request waits for a provider's first words before another
// provider is asked instead.
const LIVE_FIRST_WORDS_MS = 6000
type Cloud = "gemini" | Compatible
const spentUntil: Record<Cloud, number> = { gemini: 0, groq: 0, openrouter: 0 }
const NAMES: Record<Cloud, string> = { gemini: "Gemini", groq: "Groq", openrouter: "OpenRouter" }
const keyOf = (cfg: Config, p: Cloud) => (p === "gemini" ? geminiKeys(cfg)[0] || "" : COMPATIBLE[p].key(cfg))

/** Records that a provider ran out of allowance, and says so once per spell. */
function markSpent(p: Cloud, err: QuotaError) {
  const fresh = spentUntil[p] <= Date.now()
  spentUntil[p] = Date.now() + (err.retryMs || SPENT_MS)
  if (fresh) {
    failedOver?.(p, `out of allowance for ${Math.ceil((spentUntil[p] - Date.now()) / 1000)}s: ${err.message}`)
  }
}

/**
 * Forgets every provider's recorded wait. A limit often clears before the time
 * the provider gave (or the 10 minutes assumed when it gave none), so this lets
 * the user say "try again now" instead of waiting it out.
 */
export function resetAllowance(): void {
  for (const p of Object.keys(spentUntil) as Cloud[]) spentUntil[p] = 0
  keySpentUntil.clear()
  modelSpentUntil.clear()
  benched.clear()
}

/** The provider that served the most recent request, for diagnostics. */
export let lastProvider = ""

let failedOver: ((provider: string, why: string) => void) | null = null
/** Lets the app record when one provider failed and the other was tried. */
export function onFailover(report: (provider: string, why: string) => void): void {
  failedOver = report
}

/**
 * How long until a provider has allowance again; zero when one has it now.
 * Lets work that can wait hold off instead of spending a request on a refusal.
 */
export function allowanceWaitMs(cfg: Config): number {
  if (cfg.provider === "ollama") return 0
  const waits = [
    ...(["gemini", "groq", "openrouter"] as Cloud[]).filter((p) => keyOf(cfg, p)).map((p) => spentUntil[p])
  ].map((until) => Math.max(0, until - Date.now()))
  return waits.length ? Math.min(...waits) : 0
}

/**
 * `model` picks a Gemini model other than the everyday one (Smart Mode).
 * With keys for more than one of Gemini, Groq and OpenRouter, the others stand
 * in, in that order, when the chosen one fails or has used up its allowance, so a long session does not go silent. The stand-in
 * gets the same instructions and conversation, so nothing of the context is lost.
 */
export async function streamChat(
  cfg: Config,
  system: string,
  turns: ChatTurn[],
  onDelta: (delta: string) => void,
  signal?: AbortSignal,
  model?: string,
  live = false
): Promise<string> {
  if (cfg.provider === "ollama") return streamOllama(cfg, system, turns, onDelta, signal)
  // Once words have reached the user, a different provider cannot take over.
  let emitted = false
  const out = (delta: string) => {
    emitted = true
    onDelta(delta)
  }
  const run = (p: Cloud, standIn = false, limitMs = 0) => {
    lastProvider = p
    let sig = signal
    let timer: NodeJS.Timeout | undefined
    if (limitMs) {
      const limit = new AbortController()
      timer = setTimeout(() => {
        if (!emitted) limit.abort(new Error(`${NAMES[p]} gave no answer within ${limitMs / 1000} s.`))
      }, limitMs)
      sig = signal ? AbortSignal.any([signal, limit.signal]) : limit.signal
    }
    return (
      p === "gemini"
        ? streamGemini(cfg, system, turns, out, sig, model, standIn)
        : streamCompatible(p, cfg, system, turns, out, sig)
    )
      .catch((err) => {
        // Say why, rather than the bare "aborted" the cut-off request reports.
        throw sig?.aborted && !signal?.aborted && sig.reason instanceof Error ? sig.reason : err
      })
      .finally(() => clearTimeout(timer))
  }
  // Only Gemini reads documents such as PDFs.
  const usable = (p: Cloud) => !!keyOf(cfg, p) && (p === "gemini" || !turns.some((t) => t.attachment))
  // The chosen one first, then the others as stand-ins.
  const order = [...new Set<Cloud>([cfg.provider as Cloud, "gemini", "groq", "openrouter"])].filter(usable)
  if (!order.length) return run(cfg.provider)
  let problem: unknown
  for (const p of order) {
    if (spentUntil[p] > Date.now()) continue
    // The chosen provider gets its full patience; only a stand-in is cut short.
    const standIn = p !== cfg.provider && order.some((o) => o !== p && spentUntil[o] <= Date.now())
    // Someone is waiting for a live answer: when a provider is overloaded and
    // another could answer, waiting out its full patience (up to ~40 s) is
    // worse than a different model's answer now.
    const later = order.slice(order.indexOf(p) + 1).some((o) => spentUntil[o] <= Date.now())
    const limitMs = live && later ? LIVE_FIRST_WORDS_MS : 0
    try {
      return await run(p, standIn, limitMs)
    } catch (err) {
      if (signal?.aborted || emitted) throw err
      // The chosen provider only needs a moment (a per-minute limit): wait for
      // it rather than hand the request to the other one.
      if (
        p === cfg.provider &&
        !limitMs &&
        err instanceof QuotaError &&
        err.retryMs &&
        err.retryMs <= QUOTA_WAIT_MS
      ) {
        await new Promise((done) => setTimeout(done, err.retryMs! + 200))
        signal?.throwIfAborted()
        try {
          return await run(p, standIn)
        } catch (again) {
          if (signal?.aborted || emitted) throw again
          err = again
        }
      }
      if (err instanceof QuotaError) markSpent(p, err)
      else if (order.length > 1) failedOver?.(p, err instanceof Error ? err.message : String(err))
      problem ??= err
    }
  }
  // They failed for some other reason than allowance: waiting will not help.
  if (!order.some((p) => spentUntil[p] > Date.now())) throw problem
  // Everyone is out of allowance: wait for whoever is back soonest, if that is soon.
  const soonest = order.reduce((a, b) => (spentUntil[b] < spentUntil[a] ? b : a))
  const wait = spentUntil[soonest] - Date.now()
  if (wait > QUOTA_WAIT_MS) {
    // Say plainly that every provider is out, and until when.
    const until = (p: Cloud) =>
      new Date(spentUntil[p]).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
    throw new Error(
      order
        .map((p) => `${NAMES[p]} is at its usage limit until ${until(p)}`)
        .join("; ") + ". Nothing can be answered until one of them is back."
    )
  }
  if (wait > 0) await new Promise((done) => setTimeout(done, wait + 200))
  signal?.throwIfAborted()
  try {
    return await run(soonest)
  } catch (err) {
    if (err instanceof QuotaError) markSpent(soonest, err)
    throw err
  }
}

/**
 * Opens the connection to the provider before it is needed, so the first answer of a
 * session does not also pay for the TLS handshake.
 */
export function warmUp(cfg: Config): void {
  if (cfg.provider === "groq" && cfg.groqApiKey) {
    fetch(`${groqBase()}/models`, {
      headers: { authorization: `Bearer ${cfg.groqApiKey}` },
      signal: AbortSignal.timeout(8000)
    })
      .then((res) => res.arrayBuffer())
      .catch(() => {})
  }
  if (cfg.provider === "ollama" || !cfg.geminiApiKey) return
  fetch(`${geminiBase()}/v1beta/models?pageSize=1`, {
    headers: { "x-goog-api-key": cfg.geminiApiKey },
    signal: AbortSignal.timeout(8000)
  })
    .then((res) => res.arrayBuffer())
    .catch(() => {})
}

const SILENCE = "<silence>"

export async function transcribe(
  cfg: Config,
  wav: Buffer,
  signal?: AbortSignal
): Promise<string> {
  if (!cfg.geminiApiKey) throw new Error("Live transcription needs a Gemini API key.")
  const language = cfg.audioLanguage ? ` The speech is in ${cfg.audioLanguage}.` : ""
  const res = await geminiPost(
    cfg,
    cfg.transcribeModel,
    "generateContent",
    {
      contents: [
        {
          role: "user",
          parts: [
            { inlineData: { mimeType: "audio/wav", data: wav.toString("base64") } },
            {
              text:
                `Transcribe the speech in this audio verbatim.${language} ` +
                `Output only the spoken words, with punctuation and no commentary, ` +
                `speaker labels or timestamps. If there is no intelligible speech, ` +
                `output exactly ${SILENCE}.`
            }
          ]
        }
      ],
      generationConfig: { temperature: 0 }
    },
    signal
  )
  const text = partsText(await res.res.json()).trim()
  return text.includes(SILENCE) ? "" : text
}

export async function testConnection(cfg: Config): Promise<void> {
  const reply = await streamChat(
    cfg,
    "Reply with the single word: ok",
    [{ role: "user", text: "ping" }],
    () => {},
    AbortSignal.timeout(20000)
  )
  if (!reply.trim()) throw new Error("The model returned an empty reply.")
}
