import {
  ArrowUp,
  AudioLines,
  ClipboardList,
  Ear,
  Radar,
  RefreshCw,
  Eye,
  EyeOff,
  GripVertical,
  HelpCircle,
  Lightbulb,
  MessageSquareText,
  Paperclip,
  Power,
  Mic,
  ScanSearch,
  Sparkles,
  Square,
  Tag,
  TextCursorInput,
  X,
  Zap
} from "lucide-react"
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react"
import {
  canListen,
  Action,
  clock,
  Config,
  errorText,
  Insight,
  invoke,
  keyCaps,
  on,
  SessionState,
  TranscriptLine
} from "./api"
import { ACCEPTED_FILES, readable } from "./files"
import { insertable } from "./insertable"
import Markdown from "./Markdown"

interface Message {
  id: string
  role: "user" | "assistant"
  text: string
  pending?: boolean
  error?: boolean
  /** Written unprompted, from the screen watcher or from something said. */
  auto?: boolean
  source?: "screen" | "call"
}

const DEFAULT_ACTIONS: { id: Action; label: string }[] = [
  { id: "say", label: "What should I say next?" },
  { id: "followup", label: "Follow up questions" },
  { id: "factcheck", label: "Fact check" },
  { id: "who", label: "Who am I talking to?" },
  { id: "recap", label: "Recap" }
]
const ACTION_LABELS: Record<string, string> = {
  ...Object.fromEntries(DEFAULT_ACTIONS.map((a) => [a.id, a.label])),
  assist: "Get answer"
}

const INSIGHT_ICONS = { command: Mic, question: HelpCircle, keyword: Tag, suggestion: Lightbulb }

function Keys({ accelerator }: { accelerator?: string }) {
  if (!accelerator) return null
  return (
    <span className="flex gap-0.5">
      {keyCaps(accelerator).map((k) => (
        <kbd key={k}>{k}</kbd>
      ))}
    </span>
  )
}

export default function Overlay() {
  const [config, setConfig] = useState<Config | null>(null)
  const [open, setOpen] = useState(false)
  const [showTranscript, setShowTranscript] = useState(false)
  const [messages, setMessages] = useState<Message[]>([])
  const [input, setInput] = useState("")
  const [session, setSession] = useState<SessionState>({
    active: false,
    audio: false,
    timerStart: null,
    transcript: [],
    insights: []
  })
  const [now, setNow] = useState(Date.now())
  const [speaking, setSpeaking] = useState({ them: false, me: false })
  const [watching, setWatching] = useState(false)
  const [vigilant, setVigilant] = useState(false)
  const [notice, setNotice] = useState<{ text: string; sessionId?: string } | null>(null)
  // Documents being read and condensed for the active mode.
  const [adding, setAdding] = useState<string[]>([])
  const [dragging, setDragging] = useState(false)

  const rootRef = useRef<HTMLDivElement>(null)
  const fileInput = useRef<HTMLInputElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const busy = messages.some((m) => m.pending && !m.auto)
  const { transcript, insights } = session

  // The window is exactly as tall as what is drawn in it.
  useLayoutEffect(() => {
    const el = rootRef.current
    if (!el) return
    const report = () => invoke("overlay:resize", el.offsetHeight)
    const observer = new ResizeObserver(report)
    observer.observe(el)
    report()
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    invoke<Config>("config:get").then(setConfig)
    invoke<SessionState>("session:state").then((s) => {
      setSession(s)
      if (s.active) setOpen(true)
    })
    invoke<boolean>("watch:state").then(setWatching)
    invoke<boolean>("vigilance:state").then(setVigilant)

    const upsert = (id: string, patch: Partial<Message>, create: () => Message[]) =>
      setMessages((ms) =>
        ms.some((m) => m.id === id)
          ? ms.map((m) => (m.id === id ? { ...m, ...patch } : m))
          : [...ms, ...create()]
      )

    const off = [
      on("config:changed", setConfig),
      on("watch:state", setWatching),
      on("vigilance:state", setVigilant),
      on("watch:revived", () => setNotice({ text: "Reading the screen again now." })),
      on("watch:error", (text: string) => {
        setNotice({ text: `Stopped watching the screen. ${text}` })
        setOpen(true)
      }),
      on("session:state", (s: Omit<SessionState, "insights">) =>
        setSession((prev) => {
          if (s.active && !prev.active) {
            setNotice({
              text: "Recording this call. Make sure everyone has agreed to it where the law or your workplace requires consent."
            })
            setOpen(true)
          }
          if (!s.audio) setSpeaking({ them: false, me: false })
          return { ...prev, ...s }
        })
      ),
      on("session:error", (text: string) => {
        setNotice({ text })
        setOpen(true)
      }),
      on("session:saved", ({ id }: { id: string }) =>
        setNotice({ text: "Session saved. Notes are being written.", sessionId: id })
      ),
      on("transcript:line", (line: TranscriptLine) =>
        setSession((s) => ({
          ...s,
          transcript: [...s.transcript, line].sort((a, b) => a.t - b.t)
        }))
      ),
      on(
        "transcript:translation",
        (e: { t: number; speaker: string; text: string; translation: string }) =>
          setSession((s) => ({
            ...s,
            transcript: s.transcript.map((l) =>
              l.t === e.t && l.speaker === e.speaker && l.text === e.text
                ? { ...l, translation: e.translation }
                : l
            )
          }))
      ),
      on("insights:update", (items: Insight[]) => setSession((s) => ({ ...s, insights: items }))),
      on("audio:speaking", ({ source, speaking }: { source: "them" | "me"; speaking: boolean }) =>
        setSpeaking((s) => ({ ...s, [source]: speaking }))
      ),
      on("chat:delta", ({ id, text }: { id: string; text: string }) =>
        setMessages((ms) => ms.map((m) => (m.id === id ? { ...m, text } : m)))
      ),
      // Requests that did not start in this input: a shortcut, the phone, or
      // an answer to a question detected in the call.
      on(
        "chat:external",
        (e: { id: string; question: string; text: string; done: boolean; error: boolean }) => {
          setOpen(true)
          setShowTranscript(false)
          upsert(e.id, { text: e.text, pending: !e.done, error: e.error }, () => [
            { id: `${e.id}-q`, role: "user", text: e.question },
            { id: e.id, role: "assistant", text: e.text, pending: !e.done, error: e.error }
          ])
        }
      ),
      on(
        "chat:auto",
        (e: { id: string; text: string; done: boolean; source?: "screen" | "call" }) => {
          setOpen(true)
          setShowTranscript(false)
          upsert(e.id, { text: e.text, pending: !e.done }, () => [
            { id: e.id, role: "assistant", text: e.text, auto: true, source: e.source, pending: !e.done }
          ])
        }
      ),
      // The user has answered these; make room for the next question.
      on("chat:clear", (ids: string[]) =>
        setMessages((ms) => ms.filter((m) => !ids.includes(m.id) && !ids.includes(m.id.replace(/-q$/, ""))))
      ),
      on("chat:reset", () => {
        setMessages([])
        setInput("")
      })
    ]
    return () => off.forEach((f) => f())
  }, [])

  useEffect(() => {
    if (!session.active) return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    setNow(Date.now())
    return () => clearInterval(timer)
  }, [session.active])

  useEffect(() => {
    const el = scrollRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [messages, transcript, showTranscript, open])

  const send = useCallback(
    async (request: { text?: string; action?: Action; insight?: Insight }) => {
      const label = request.action
        ? ACTION_LABELS[request.action]
        : request.insight
          ? request.insight.text
          : (request.text || "").trim()
      if (!label) return
      const id = crypto.randomUUID()
      setOpen(true)
      setShowTranscript(false)
      setInput("")
      setMessages((ms) => [
        ...ms.filter((m) => !m.pending || m.auto),
        { id: `${id}-q`, role: "user", text: label },
        { id, role: "assistant", text: "", pending: true }
      ])
      try {
        const text = await invoke<string>("chat:send", {
          id,
          text: request.text,
          action: request.action,
          insightId: request.insight?.id
        })
        setMessages((ms) => ms.map((m) => (m.id === id ? { ...m, text, pending: false } : m)))
      } catch (err) {
        setMessages((ms) =>
          ms.map((m) =>
            m.id === id ? { ...m, text: errorText(err), pending: false, error: true } : m
          )
        )
      }
    },
    []
  )

  // Global shortcuts arrive from the main process.
  const shortcutRef = useRef<(name: string) => void>(() => {})
  shortcutRef.current = (name) => {
    if (name === "ask") {
      if (!open) setOpen(true)
      else if (input.trim()) send({ text: input })
      else send({ action: "assist" })
      setTimeout(() => inputRef.current?.focus(), 30)
    } else if (name === "insert") {
      const last = [...messages].reverse().find((m) => m.role === "assistant" && !m.error && m.text)
      const parts = last && !last.pending ? insertable(last.text) : []
      if (parts.length === 1) insert(parts[0].text)
      else {
        setNotice({
          text: !last
            ? "There is no answer to insert yet."
            : last.pending
              ? "The answer is still being written."
              : "The latest answer has several parts. Use the Insert button on the one you want."
        })
        setOpen(true)
      }
    } else if (name === "scroll-up" || name === "scroll-down") {
      scrollRef.current?.scrollBy({ top: name === "scroll-up" ? -160 : 160, behavior: "smooth" })
    }
  }
  useEffect(() => on("shortcut", (name: string) => shortcutRef.current(name)), [])

  // Tab answers the top dynamic insight while the overlay has focus.
  const topInsight = insights[0]
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Tab" && topInsight) {
        e.preventDefault()
        send({ insight: topInsight })
      }
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [topInsight, send])

  const guard = async (fn: () => Promise<unknown>) => {
    setNotice(null)
    try {
      await fn()
    } catch (err) {
      setNotice({ text: errorText(err) })
      setOpen(true)
    }
  }

  const insert = (text: string) => guard(() => invoke("overlay:insert", text))

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault()
      send(input.trim() ? { text: input } : { action: "assist" })
    } else if (e.key === "Escape") {
      if (busy) invoke("chat:cancel")
      else setOpen(false)
    }
  }

  // Adds documents to the active mode in mid-session. Every request builds its
  // context from the mode's materials, so the next answer already uses them.
  const addFiles = (list: FileList | File[] | null) => {
    const modeId = config?.activeModeId
    const files = Array.from(list || [])
    if (fileInput.current) fileInput.current.value = ""
    if (!modeId || !files.length) return
    const modeName = config?.modes.find((m) => m.id === modeId)?.name || "this mode"
    setOpen(true)
    setNotice(null)
    for (const file of files) {
      setAdding((a) => [...a, file.name])
      void readable(file)
        .then(({ name, data }) => invoke<Config>("materials:add", modeId, { name, data }))
        .then(
          (next) => {
            setConfig(next)
            setNotice({ text: `Added ${file.name} to ${modeName}. Answers will use it from now on.` })
          },
          (err) => setNotice({ text: `${file.name}: ${errorText(err)}` })
        )
        .finally(() =>
          setAdding((a) => {
            const i = a.indexOf(file.name)
            return i < 0 ? a : [...a.slice(0, i), ...a.slice(i + 1)]
          })
        )
    }
  }

  const save = (patch: Partial<Config>) => invoke<Config>("config:set", patch).then(setConfig)
  const shortcuts = config?.shortcuts
  const invisible = config ? (config.platform === "linux" ? config.mirrorEnabled : config.invisible) : false

  return (
    <div
      ref={rootRef}
      className={`flex flex-col items-center gap-2 rounded-3xl p-1.5 text-white ${
        dragging ? "outline-dashed outline-2 outline-blue-400/70" : ""
      }`}
      onDragOver={(e) => {
        if (!e.dataTransfer.types.includes("Files")) return
        e.preventDefault()
        setDragging(true)
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false)
      }}
      onDrop={(e) => {
        if (!e.dataTransfer.files.length) return
        e.preventDefault()
        setDragging(false)
        addFiles(e.dataTransfer.files)
      }}
    >
      {/* Nav bar: move, dashboard, audio, session, invisibility, hide */}
      <div className="glass flex h-11 items-center gap-1 rounded-full px-1.5 text-[13px]">
        <div className="drag flex h-8 w-6 cursor-grab items-center justify-center text-white/40" title="Drag to move">
          <GripVertical size={15} />
        </div>

        <button
          onClick={() => invoke("dashboard:toggle")}
          className="flex h-8 w-8 items-center justify-center rounded-full hover:bg-white/10"
          title="Open the dashboard"
        >
          <span className="flex h-5 w-5 items-center justify-center rounded-md bg-white text-[11px] font-bold text-black">
            C
          </span>
        </button>

        {session.active && session.audio && (
          <span
            className="flex h-8 items-center gap-1.5 px-1.5 text-[11px] font-semibold text-red-300"
            title="Cluely is recording and transcribing this call"
            role="status"
          >
            <span className="h-2 w-2 animate-pulse rounded-full bg-red-500" />
            REC
          </span>
        )}

        {session.active && canListen && (
          <button
            onClick={() => guard(() => invoke("session:audio", !session.audio))}
            className={`flex h-8 items-center gap-1.5 rounded-full px-2.5 ${
              session.audio ? "text-white hover:bg-white/10" : "text-white/40 hover:bg-white/10"
            }`}
            title={session.audio ? "Listening. Click to pause audio." : "Audio paused. Click to listen."}
          >
            <AudioLines size={15} className={speaking.them || speaking.me ? "text-emerald-400" : ""} />
            <span
              className={`relative h-4 w-7 rounded-full transition-colors ${
                session.audio ? "bg-emerald-500" : "bg-white/20"
              }`}
            >
              <span
                className={`absolute top-0.5 h-3 w-3 rounded-full bg-white transition-all ${
                  session.audio ? "left-[14px]" : "left-0.5"
                }`}
              />
            </span>
          </button>
        )}

        {!session.active && (
          <button
            onClick={() => invoke("dashboard:open", "/dashboard/prepare")}
            className="flex h-8 items-center gap-1.5 rounded-full px-3 hover:bg-white/10"
            title="Add your CV, the job description and notes before the interview"
          >
            <ClipboardList size={14} />
            Prepare
          </button>
        )}

        <button
          onClick={() => guard(() => invoke(session.active || watching ? "session:stop" : "session:start"))}
          className={`flex h-8 items-center gap-2 rounded-full px-3.5 font-medium ${
            session.active || watching ? "bg-red-600 hover:bg-red-500" : "bg-blue-600 hover:bg-blue-500"
          }`}
          title={session.active || watching ? "Stop Cluely: end the session and stop reading the screen" : "Start a session"}
        >
          {session.active ? (
            <>
              <span className="tabular-nums">{clock(now - (session.timerStart || now))}</span>
              <Square size={10} fill="currentColor" />
            </>
          ) : watching ? (
            <>
              Stop
              <Square size={10} fill="currentColor" />
            </>
          ) : (
            "Start Cluely"
          )}
        </button>

        <button
          onClick={() => guard(() => invoke("overlay:eye"))}
          className={`flex h-8 w-8 items-center justify-center rounded-full hover:bg-white/10 ${
            invisible ? "text-white" : "text-white/45"
          }`}
          title={
            config?.platform === "linux"
              ? config.mirrorEnabled
                ? "Go invisible: hide here and continue on your phone"
                : "Invisibility on Linux uses the phone mirror. Click to set it up."
              : invisible
                ? "Invisible to screen sharing. Click to make visible."
                : "Visible to screen sharing. Click to make invisible."
          }
        >
          {invisible ? <EyeOff size={15} /> : <Eye size={15} />}
        </button>

        <button
          onClick={() => invoke("app:quit")}
          className="flex h-8 w-8 items-center justify-center rounded-full text-white/60 hover:bg-red-500/20 hover:text-red-300"
          title="Quit Cluely: stop everything and close the app"
        >
          <Power size={14} />
        </button>

        <button
          onClick={() => invoke("overlay:hide")}
          className="flex h-8 w-8 items-center justify-center rounded-full text-white/60 hover:bg-white/10 hover:text-white"
          title={`Hide (${keyCaps(shortcuts?.toggle || "").join(" ")})`}
        >
          <X size={15} />
        </button>
      </div>

      {/* Live Insights card */}
      {open && (
        <div className="glass w-full overflow-hidden rounded-2xl">
          <div className="flex flex-wrap items-center gap-1.5 px-2.5 pt-2.5">
            <select
              value={config?.activeModeId || ""}
              onChange={(e) => save({ activeModeId: e.target.value })}
              className="h-7 max-w-[190px] cursor-pointer rounded-full border border-white/10 bg-white/5 px-2.5 text-[12.5px] outline-none hover:bg-white/10"
              title="Customize Cluely: the active mode"
            >
              {config?.modes.map((m) => (
                <option key={m.id} value={m.id} className="bg-neutral-900">
                  {m.name}
                </option>
              ))}
            </select>

            <button
              onClick={() => setShowTranscript((v) => !v)}
              className={`flex h-7 items-center gap-1.5 rounded-full px-2.5 text-[12.5px] ${
                showTranscript ? "bg-white/15 text-white" : "text-white/60 hover:bg-white/10 hover:text-white"
              }`}
            >
              <MessageSquareText size={13} />
              {showTranscript ? "Show insights" : "Show transcript"}
              {!showTranscript && transcript.length > 0 && (
                <span className="text-white/40">{transcript.length}</span>
              )}
            </button>

            <button
              onClick={() => guard(() => invoke("watch:set", !watching))}
              className={`flex h-7 items-center gap-1.5 rounded-full px-2.5 text-[12.5px] ${
                watching ? "bg-emerald-500/20 text-white" : "text-white/60 hover:bg-white/10 hover:text-white"
              }`}
              title="Answer questions automatically as they appear on screen or scroll into view"
            >
              {watching ? (
                <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-400" />
              ) : (
                <ScanSearch size={13} />
              )}
              {watching ? "Watching screen" : "Watch screen"}
            </button>

            <button
              onClick={() => guard(() => invoke("watch:revive"))}
              className="flex h-7 items-center gap-1.5 rounded-full px-2.5 text-[12.5px] text-white/60 hover:bg-white/10 hover:text-white"
              title="Read the screen again now. Use it when the AI's rate limit has reset but answers have not resumed: it clears the wait, turns watching back on and looks straight away."
            >
              <RefreshCw size={13} />
              Read now
            </button>

            {vigilant && (
              <span
                className="flex h-7 items-center gap-1.5 rounded-full bg-amber-400/15 px-2.5 text-[12.5px] text-amber-200"
                title="This mode stays on watch: it follows your screen and the call and answers on its own"
              >
                <Radar size={13} className="animate-pulse" />
                Vigilant
              </span>
            )}
            <div className="flex-1" />
            {session.active && session.audio && (
              <div className="flex items-center gap-2 pr-1 text-[11px] text-white/45">
                <Level label="Them" active={speaking.them} />
                <Level label="Me" active={speaking.me} />
              </div>
            )}
          </div>

          {config && !config.configured && (
            <Banner
              text="Add an API key to start getting answers."
              action="Open settings"
              onClick={() => invoke("dashboard:open", "/dashboard/settings")}
            />
          )}
          {notice && (
            <Banner
              text={notice.text}
              action={notice.sessionId ? "View notes" : undefined}
              onClick={() => invoke("dashboard:open", `/dashboard/session/${notice.sessionId}`)}
              onDismiss={() => setNotice(null)}
            />
          )}

          {adding.length > 0 && (
            <div className="mx-3 mt-2 flex items-center gap-2 text-[12px] text-white/60">
              <Paperclip size={12} className="shrink-0 animate-pulse" />
              <span className="truncate">Reading {adding.join(", ")}…</span>
            </div>
          )}

          {/* Live caption: the latest thing heard, so it is obvious listening works */}
          {session.active && !showTranscript && (
            <div className="mx-3 mt-2.5 flex min-h-[20px] items-baseline gap-2 text-[12.5px]">
              {transcript.length ? (
                (() => {
                  const last = transcript[transcript.length - 1]
                  return (
                    <>
                      <span
                        className={`shrink-0 text-[10.5px] font-medium uppercase ${
                          last.speaker === "me" ? "text-sky-300" : "text-emerald-300"
                        }`}
                      >
                        {last.speaker === "me" ? "Me" : "Them"}
                      </span>
                      <span className="line-clamp-2 select-text text-white/70">
                        {last.translation || last.text}
                      </span>
                    </>
                  )
                })()
              ) : (
                <span className="text-white/40">
                  {!session.audio
                    ? "Audio is paused."
                    : speaking.them || speaking.me
                      ? "Hearing speech…"
                      : "Listening. Nothing heard yet."}
                </span>
              )}
            </div>
          )}

          {showTranscript ? (
            <div ref={scrollRef} className="thin-scroll max-h-[420px] space-y-2 overflow-y-auto p-3.5 text-[13px]">
              {transcript.length === 0 && (
                <div className="py-4 text-center text-white/45">
                  {session.active
                    ? "Listening. Speech from the call and your microphone will appear here."
                    : "Start a session to transcribe a call."}
                </div>
              )}
              {transcript.map((line, i) => (
                <div key={i} className="flex select-text gap-2.5">
                  <span
                    className={`w-10 shrink-0 text-[11px] font-medium uppercase leading-5 ${
                      line.speaker === "me" ? "text-sky-300" : "text-emerald-300"
                    }`}
                  >
                    {line.speaker === "me" ? "Me" : "Them"}
                  </span>
                  <span className="min-w-0 leading-5 text-white/90">
                    {line.text}
                    {line.translation && <span className="block text-white/55">{line.translation}</span>}
                  </span>
                </div>
              ))}
            </div>
          ) : (
            <>
              <div className="flex flex-wrap gap-1.5 px-3 pt-2.5">
                {DEFAULT_ACTIONS.map((a) => (
                  <button
                    key={a.id}
                    onClick={() => send({ action: a.id })}
                    className="flex items-center gap-1.5 rounded-full border border-white/10 bg-white/5 px-2.5 py-1 text-[12px] text-white/85 hover:bg-white/15"
                  >
                    {a.id === "say" && <Sparkles size={11} />}
                    {a.label}
                  </button>
                ))}
              </div>

              {vigilant && messages.length === 0 && (
                <div className="px-3.5 pt-3 text-[12.5px] text-white/45">
                  On watch. An answer appears here as soon as a question comes up, and clears once
                  you've answered it.
                </div>
              )}

              {messages.length > 0 && (
                <div ref={scrollRef} className="thin-scroll mt-2.5 max-h-[400px] space-y-3 overflow-y-auto px-3.5">
                  {messages.map((m) =>
                    m.role === "user" ? (
                      <div key={m.id} className="flex justify-end">
                        <div className="max-w-[85%] select-text rounded-2xl rounded-br-md bg-white/10 px-3 py-1.5 text-[13px]">
                          {m.text}
                        </div>
                      </div>
                    ) : (
                      <div key={m.id} className={m.error ? "select-text text-[13px] text-red-300" : ""}>
                        {m.auto && (
                          <div className="mb-1 flex items-center gap-1.5 text-[11px] font-medium uppercase tracking-wide text-emerald-300/90">
                            {m.source === "call" ? <Ear size={11} /> : <ScanSearch size={11} />}
                            {m.source === "call" ? "From the call" : "On your screen"}
                          </div>
                        )}
                        {m.error ? (
                          m.text
                        ) : m.text ? (
                          <>
                            <Markdown>{m.text}</Markdown>
                            {!m.pending && (
                              <div className="mt-1.5 flex flex-wrap gap-1.5">
                                {insertable(m.text).map((part, i, all) => (
                                  <button
                                    key={i}
                                    onClick={() => insert(part.text)}
                                    className="flex max-w-full items-center gap-1.5 rounded-full border border-white/10 bg-white/5 px-2.5 py-1 text-[11.5px] text-white/70 hover:bg-white/15 hover:text-white"
                                    title="Put this into the field you were last in"
                                  >
                                    <TextCursorInput size={11} className="shrink-0" />
                                    <span className="truncate">
                                      {all.length > 1 ? `Insert ${i + 1}: ${part.label || "answer"}` : "Insert"}
                                    </span>
                                  </button>
                                ))}
                              </div>
                            )}
                          </>
                        ) : (
                          <div className="thinking py-1.5">
                            <span />
                            <span />
                            <span />
                          </div>
                        )}
                      </div>
                    )
                  )}
                </div>
              )}
            </>
          )}

          {/* Ask AI chat bar */}
          <div className="flex items-center gap-1.5 p-2.5">
            <div className="flex h-9 flex-1 items-center gap-1 rounded-full border border-white/10 bg-white/5 pl-3.5 pr-1 focus-within:border-white/25">
              <input
                ref={inputRef}
                value={input}
                onChange={(e) => setInput(e.target.value)}
                onKeyDown={onKeyDown}
                onPaste={(e) => {
                  const files = Array.from(e.clipboardData?.files || [])
                  if (files.length) {
                    e.preventDefault()
                    addFiles(files)
                  }
                }}
                placeholder="Ask AI about your screen, audio or anything"
                className="h-full min-w-0 flex-1 select-text bg-transparent text-[13px] outline-none placeholder:text-white/40"
              />
              {!input && <Keys accelerator={shortcuts?.ask} />}
              <button
                onClick={() => fileInput.current?.click()}
                className="ml-1 flex h-7 w-7 items-center justify-center rounded-full text-white/50 hover:bg-white/10 hover:text-white"
                title="Add a document as context for this mode (or drop / paste it here)"
              >
                <Paperclip size={14} />
              </button>
              <input
                ref={fileInput}
                type="file"
                multiple
                hidden
                accept={ACCEPTED_FILES}
                onChange={(e) => addFiles(e.target.files)}
              />
              <button
                onClick={() => save({ smartMode: !config?.smartMode })}
                className={`ml-1 flex h-7 w-7 items-center justify-center rounded-full ${
                  config?.smartMode ? "bg-amber-400 text-black" : "text-white/50 hover:bg-white/10 hover:text-white"
                }`}
                title={
                  config?.smartMode
                    ? "Smart Mode is on: slower, more careful answers for coding and hard problems"
                    : "Smart Mode: turn on for coding and hard problems"
                }
              >
                <Zap size={14} fill={config?.smartMode ? "currentColor" : "none"} />
              </button>
            </div>
            <button
              onClick={() => send({ action: "assist" })}
              className="flex h-9 items-center gap-2 rounded-full border border-white/10 bg-white/5 px-3 text-[12.5px] hover:bg-white/15"
              title="Answer from your screen and the call, no typing"
            >
              Get answer
              <Keys accelerator={shortcuts?.answer} />
            </button>
            <button
              onClick={() => (busy ? invoke("chat:cancel") : send(input.trim() ? { text: input } : { action: "assist" }))}
              className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-white text-black hover:bg-white/85"
              title={busy ? "Stop (Esc)" : "Submit"}
            >
              {busy ? <Square size={12} fill="currentColor" /> : <ArrowUp size={16} />}
            </button>
          </div>
        </div>
      )}

      {/* Dynamic insights detected from the call */}
      {open && insights.length > 0 && (
        <div className="flex w-full flex-col gap-1.5">
          {insights.map((insight, i) => {
            const Icon = INSIGHT_ICONS[insight.type]
            return (
              <button
                key={insight.id}
                onClick={() => send({ insight })}
                className="glass flex items-center gap-2.5 rounded-xl px-3 py-2 text-left text-[13px] hover:bg-white/10"
              >
                <Icon size={14} className="shrink-0 text-blue-300" />
                <span className="min-w-0 flex-1 truncate">{insight.text}</span>
                {i === 0 && <kbd>Tab</kbd>}
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
}

function Level({ label, active }: { label: string; active: boolean }) {
  return (
    <span className={`flex items-center gap-1 transition-colors ${active ? "text-white" : ""}`}>
      <span className={`h-1.5 w-1.5 rounded-full ${active ? "bg-emerald-400" : "bg-white/25"}`} />
      {label}
    </span>
  )
}

function Banner({
  text,
  action,
  onClick,
  onDismiss
}: {
  text: string
  action?: string
  onClick?: () => void
  onDismiss?: () => void
}) {
  return (
    <div className="mx-2.5 mt-2 flex items-center gap-2 rounded-xl bg-white/[0.07] px-3 py-2 text-[12.5px] text-white/85">
      <span className="flex-1 select-text">{text}</span>
      {action && (
        <button onClick={onClick} className="rounded-full bg-white px-2.5 py-1 text-[12px] font-medium text-black hover:bg-white/85">
          {action}
        </button>
      )}
      {onDismiss && (
        <button onClick={onDismiss} className="text-white/45 hover:text-white" title="Dismiss">
          <X size={13} />
        </button>
      )}
    </div>
  )
}
