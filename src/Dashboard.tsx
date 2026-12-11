import {
  Check,
  ClipboardList,
  Copy,
  Download,
  FileText,
  FolderOpen,
  Link as LinkIcon,
  Loader2,
  StickyNote,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Search,
  Settings as SettingsIcon,
  SlidersHorizontal,
  Trash2,
  Users,
  X
} from "lucide-react"
import { useCallback, useEffect, useRef, useState } from "react"
import {
  canListen,
  clock,
  Config,
  errorText,
  invoke,
  keyCaps,
  MirrorInfo,
  Mode,
  on,
  Session,
  SessionHit,
  SessionState,
  SessionSummary,
  Shortcuts
} from "./api"
import { ACCEPTED_FILES, readable } from "./files"
import Markdown from "./Markdown"
import Prepare from "./Prepare"

const routeFromHash = () => window.location.hash.replace(/^#/, "") || "/dashboard"

const day = (ms: number) =>
  new Date(ms).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit"
  })

export default function Dashboard() {
  const [route, setRoute] = useState(routeFromHash)
  const [sessions, setSessions] = useState<SessionSummary[]>([])
  const [active, setActive] = useState(false)
  const [error, setError] = useState("")
  const [query, setQuery] = useState("")
  const [hits, setHits] = useState<SessionHit[]>([])

  const refresh = useCallback(
    () => invoke<SessionSummary[]>("sessions:list").then(setSessions),
    []
  )

  useEffect(() => {
    refresh()
    invoke<SessionState>("session:state").then((s) => setActive(s.active))
    const off = [
      on("sessions:changed", refresh),
      on("dashboard:navigate", setRoute),
      on("session:state", (s: SessionState) => setActive(s.active))
    ]
    return () => off.forEach((f) => f())
  }, [refresh])

  useEffect(() => {
    if (!query.trim()) {
      setHits([])
      return
    }
    let current = true
    const timer = setTimeout(() => {
      invoke<SessionHit[]>("sessions:search", query).then((found) => current && setHits(found))
    }, 180)
    return () => {
      current = false
      clearTimeout(timer)
    }
  }, [query, sessions])

  const searching = !!query.trim()
  const shown: (SessionSummary & { snippet?: string })[] = searching ? hits : sessions

  const sessionId = route.match(/^\/dashboard\/session\/(.+)$/)?.[1]
  const page =
    route === "/dashboard/settings"
      ? "settings"
      : route === "/dashboard/modes"
        ? "modes"
        : route === "/dashboard/prepare"
          ? "prepare"
          : "activity"
  const selected = sessionId || (page === "activity" ? sessions[0]?.id : undefined)

  const start = async () => {
    setError("")
    try {
      await invoke(active ? "session:stop" : "session:start")
    } catch (err) {
      setError(errorText(err))
    }
  }

  return (
    <div className="flex h-full text-[14px]">
      <aside className="flex w-[270px] shrink-0 flex-col border-r border-white/10 bg-white/[0.02]">
        <div className="px-5 pb-3 pt-5 text-[15px] font-semibold tracking-tight">Cluely</div>
        <div className="px-3 pb-3">
          <button
            onClick={start}
            className="flex h-9 w-full items-center justify-center gap-2 rounded-lg bg-blue-600 text-[13.5px] font-medium hover:bg-blue-500"
          >
            {active ? "End session" : "Start Cluely"}
          </button>
          {error && <div className="mt-2 text-[12px] leading-4 text-red-300">{error}</div>}
          <button
            onClick={() => setRoute("/dashboard/prepare")}
            className={`mt-2 flex h-9 w-full items-center justify-center gap-2 rounded-lg border text-[13.5px] ${
              page === "prepare" ? "border-white/40 bg-white/10" : "border-white/15 hover:bg-white/5"
            }`}
          >
            <ClipboardList size={15} />
            Prepare interview
          </button>
        </div>

        <div className="px-5 pb-2 text-[11px] font-medium uppercase tracking-wider text-white/40">
          Activity
        </div>
        <div className="px-3 pb-2">
          <label className="flex h-8 items-center gap-2 rounded-lg border border-white/10 bg-white/5 px-2.5 focus-within:border-white/30">
            <Search size={13} className="shrink-0 text-white/40" />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search meetings"
              aria-label="Search meetings"
              className="min-w-0 flex-1 bg-transparent text-[13px] outline-none placeholder:text-white/35"
            />
            {query && (
              <button onClick={() => setQuery("")} title="Clear search" className="text-white/40 hover:text-white">
                <X size={13} />
              </button>
            )}
          </label>
        </div>
        <div className="thin-scroll flex-1 space-y-0.5 overflow-y-auto px-2">
          {searching && hits.length === 0 && (
            <div className="px-3 py-2 text-[13px] text-white/45">No meetings match.</div>
          )}
          {!searching && sessions.length === 0 && (
            <div className="px-3 py-2 text-[13px] leading-5 text-white/45">
              No meetings yet. Start Cluely during a call and it will show up here with notes.
            </div>
          )}
          {shown.map((s) => (
            <button
              key={s.id}
              onClick={() => setRoute(`/dashboard/session/${s.id}`)}
              className={`block w-full rounded-lg px-3 py-2 text-left ${
                page === "activity" && selected === s.id ? "bg-white/10" : "hover:bg-white/5"
              }`}
            >
              <div className="truncate text-[13.5px]">{s.title}</div>
              <div className="mt-0.5 text-[12px] text-white/45">
                {day(s.startedAt)}
                {s.endedAt ? ` · ${clock(s.endedAt - s.startedAt)}` : ""}
              </div>
              {s.snippet && <div className="mt-0.5 truncate text-[12px] text-white/60">{s.snippet}</div>}
            </button>
          ))}
        </div>

        <div className="space-y-0.5 p-2">
          <NavButton active={page === "modes"} onClick={() => setRoute("/dashboard/modes")}>
            <SlidersHorizontal size={15} />
            Customize Cluely
          </NavButton>
          <NavButton active={page === "settings"} onClick={() => setRoute("/dashboard/settings")}>
            <SettingsIcon size={15} />
            Settings
          </NavButton>
        </div>
      </aside>

      <main className="thin-scroll min-w-0 flex-1 overflow-y-auto">
        {page === "prepare" ? (
          <Prepare />
        ) : page === "settings" ? (
          <Settings />
        ) : page === "modes" ? (
          <Modes />
        ) : selected ? (
          <SessionView key={selected} id={selected} onDeleted={() => setRoute("/dashboard")} />
        ) : (
          <div className="flex h-full items-center justify-center text-white/40">
            Your meeting notes will appear here.
          </div>
        )}
      </main>
    </div>
  )
}

function NavButton({
  active,
  onClick,
  children
}: {
  active: boolean
  onClick: () => void
  children: React.ReactNode
}) {
  return (
    <button
      onClick={onClick}
      className={`flex w-full items-center gap-2 rounded-lg px-3 py-2 text-[13.5px] ${
        active ? "bg-white/10" : "hover:bg-white/5"
      }`}
    >
      {children}
    </button>
  )
}

// ---------------------------------------------------------------------------
// A past meeting

function SessionView({ id, onDeleted }: { id: string; onDeleted: () => void }) {
  const [session, setSession] = useState<Session | null>(null)
  const [tab, setTab] = useState<"notes" | "transcript" | "chat">("notes")
  const [copied, setCopied] = useState(false)
  const [draft, setDraft] = useState<string | null>(null)
  const [error, setError] = useState("")
  const [status, setStatus] = useState("")
  const [identifying, setIdentifying] = useState(false)

  useEffect(() => {
    const load = () => invoke<Session | null>("sessions:get", id).then(setSession)
    load()
    return on("sessions:changed", (e: { id: string }) => e.id === id && load())
  }, [id])

  if (!session) return null

  const transcriptText = session.transcript
    .map((l) => `${l.speaker === "me" ? "Me" : l.who || "Them"}: ${l.text}`)
    .join("\n")
  const chatText = session.chat
    .map((m) => `${m.role === "user" ? "Me" : "Cluely"}: ${m.text}`)
    .join("\n\n")
  const copy = () => {
    const text = tab === "notes" ? session.notes : tab === "transcript" ? transcriptText : chatText
    navigator.clipboard.writeText(text)
    setCopied(true)
    setTimeout(() => setCopied(false), 1500)
  }
  const exportMeeting = async () => {
    setError("")
    setStatus("")
    try {
      const file = await invoke<string>("sessions:export", id)
      if (file) setStatus(`Exported to ${file}`)
    } catch (err) {
      setError(errorText(err))
    }
  }
  const identify = async () => {
    setError("")
    setStatus("")
    setIdentifying(true)
    try {
      await invoke("sessions:speakers", id)
    } catch (err) {
      setError(errorText(err))
    } finally {
      setIdentifying(false)
    }
  }
  const resume = async () => {
    setError("")
    try {
      await invoke("session:resume", id)
    } catch (err) {
      setError(errorText(err))
    }
  }

  return (
    <div className="mx-auto max-w-[760px] px-8 py-8">
      <input
        key={session.title}
        defaultValue={session.title}
        onBlur={(e) => e.target.value.trim() !== session.title && invoke("sessions:update", id, { title: e.target.value })}
        onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
        className="w-full bg-transparent text-[22px] font-semibold tracking-tight outline-none"
      />
      <div className="mt-1 flex items-center gap-3 text-[13px] text-white/45">
        <span>
          {day(session.startedAt)}
          {session.endedAt ? ` · ${clock(session.endedAt - session.startedAt)}` : ""}
          {` · ${session.transcript.length} lines`}
        </span>
        <button
          onClick={resume}
          className="flex items-center gap-1.5 rounded-md border border-white/15 px-2 py-0.5 text-[12px] text-white/80 hover:bg-white/10"
          title="Continue this meeting with its transcript and chat as context"
        >
          <Play size={11} />
          Resume session
        </button>
        {session.recordDir && (
          <button
            onClick={() => invoke("sessions:reveal", id)}
            className="flex items-center gap-1.5 rounded-md border border-white/15 px-2 py-0.5 text-[12px] text-white/80 hover:bg-white/10"
            title={session.recordDir}
          >
            <FolderOpen size={11} />
            Open files
          </button>
        )}
      </div>
      {error && <div className="mt-2 text-[13px] text-red-300">{error}</div>}
      {status && <div className="mt-2 break-all text-[13px] text-white/60">{status}</div>}

      <div className="mt-5 flex items-center gap-1 border-b border-white/10 pb-2">
        {(["notes", "transcript", "chat"] as const).map((t) => (
          <button
            key={t}
            onClick={() => setTab(t)}
            className={`rounded-md px-3 py-1.5 text-[13px] ${
              tab === t ? "bg-white/10 text-white" : "text-white/55 hover:text-white"
            }`}
          >
            {t === "notes" ? "Summary" : t === "transcript" ? "Transcript" : "AI chat"}
          </button>
        ))}
        <div className="flex-1" />
        {tab === "notes" && draft === null && session.notesStatus !== "pending" && (
          <IconButton onClick={() => setDraft(session.notes)} title="Edit summary">
            <Pencil size={15} />
          </IconButton>
        )}
        {tab === "transcript" && session.transcript.some((l) => l.speaker === "them") && (
          <IconButton onClick={identify} title="Identify speakers with AI (an estimate from what was said)">
            {identifying ? <Loader2 size={15} className="animate-spin" /> : <Users size={15} />}
          </IconButton>
        )}
        <IconButton onClick={copy} title="Copy">
          {copied ? <Check size={15} /> : <Copy size={15} />}
        </IconButton>
        <IconButton onClick={exportMeeting} title="Export meeting">
          <Download size={15} />
        </IconButton>
        {session.transcript.length > 0 && (
          <IconButton onClick={() => invoke("sessions:notes", id)} title="Rewrite summary with AI">
            <RefreshCw size={15} />
          </IconButton>
        )}
        <IconButton
          onClick={async () => {
            if (!window.confirm("Delete this meeting and its notes?")) return
            await invoke("sessions:delete", id)
            onDeleted()
          }}
          title="Delete meeting"
        >
          <Trash2 size={15} />
        </IconButton>
      </div>

      <div className="pt-5">
        {tab === "notes" &&
          (draft !== null ? (
            <div>
              <textarea
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                rows={22}
                className="w-full resize-y rounded-lg border border-white/15 bg-white/5 p-3 font-mono text-[13px] leading-6 outline-none focus:border-white/30"
              />
              <div className="mt-2 flex gap-2">
                <button
                  onClick={async () => {
                    await invoke("sessions:update", id, { notes: draft })
                    setDraft(null)
                  }}
                  className="rounded-lg bg-white px-3 py-1.5 text-[13px] font-medium text-black hover:bg-white/85"
                >
                  Save
                </button>
                <button
                  onClick={() => setDraft(null)}
                  className="rounded-lg border border-white/15 px-3 py-1.5 text-[13px] hover:bg-white/10"
                >
                  Cancel
                </button>
              </div>
            </div>
          ) : session.notesStatus === "pending" ? (
            <div className="text-white/50">Writing notes…</div>
          ) : session.notesStatus === "error" ? (
            <div className="text-red-300">Couldn't write notes: {session.notes}</div>
          ) : session.notes ? (
            <Markdown>{session.notes}</Markdown>
          ) : (
            <div className="text-white/45">
              Nothing was transcribed in this session, so there are no notes.
            </div>
          ))}

        {tab === "transcript" &&
          (session.transcript.length ? (
            <div className="space-y-2.5">
              {session.transcript.map((line, i) => (
                <div key={i} className="flex gap-3">
                  <span
                    title={line.who}
                    className={`w-20 shrink-0 truncate pt-0.5 text-[11px] font-medium uppercase ${
                      line.speaker === "me" ? "text-sky-300" : "text-emerald-300"
                    }`}
                  >
                    {line.speaker === "me" ? "Me" : line.who || "Them"}
                  </span>
                  <span className="min-w-0 leading-6 text-white/90">
                    {line.text}
                    {line.translation && <span className="block text-white/55">{line.translation}</span>}
                  </span>
                </div>
              ))}
            </div>
          ) : (
            <div className="text-white/45">No speech was transcribed.</div>
          ))}

        {tab === "chat" &&
          (session.chat.length ? (
            <div className="space-y-4">
              {session.chat.map((m, i) =>
                m.role === "user" ? (
                  <div key={i} className="font-medium text-white">
                    {m.text}
                  </div>
                ) : (
                  <div key={i} className="border-l-2 border-white/15 pl-4">
                    <Markdown>{m.text}</Markdown>
                  </div>
                )
              )}
            </div>
          ) : (
            <div className="text-white/45">You didn't ask anything during this session.</div>
          ))}
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Customize Cluely: modes


function Modes() {
  const [config, setConfig] = useState<Config | null>(null)
  const [selectedId, setSelectedId] = useState("")
  const [fileError, setFileError] = useState("")
  const [adding, setAdding] = useState<string[]>([])
  const [linkDraft, setLinkDraft] = useState<string | null>(null)
  const [noteDraft, setNoteDraft] = useState<string | null>(null)
  const fileInput = useRef<HTMLInputElement>(null)

  useEffect(() => {
    invoke<Config>("config:get").then((c) => {
      setConfig(c)
      setSelectedId(c.activeModeId)
    })
    return on("config:changed", setConfig)
  }, [])

  // Ctrl+V anywhere on this page adds what is on the clipboard: a screenshot
  // or copied files. Text pasted into a field is left to that field.
  const [dragging, setDragging] = useState(false)
  const addFilesRef = useRef<(list: File[]) => void>(() => {})
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const files = Array.from(e.clipboardData?.files || [])
      if (files.length) {
        e.preventDefault()
        addFilesRef.current(files)
        return
      }
      const target = e.target as HTMLElement | null
      const typing = target && /^(INPUT|TEXTAREA)$/.test(target.tagName)
      const text = e.clipboardData?.getData("text/plain") || ""
      if (!typing && text.trim().length > 40) {
        e.preventDefault()
        setNoteDraft(text)
      }
    }
    window.addEventListener("paste", onPaste)
    return () => window.removeEventListener("paste", onPaste)
  }, [])

  if (!config) return null
  const mode = config.modes.find((m) => m.id === selectedId) || config.modes[0]

  const saveModes = (modes: Mode[], extra: Partial<Config> = {}) =>
    invoke<Config>("config:set", { modes, ...extra }).then(setConfig)
  const update = (patch: Partial<Mode>) =>
    saveModes(config.modes.map((m) => (m.id === mode.id ? { ...m, ...patch } : m)))

  const addMode = () => {
    const id = crypto.randomUUID()
    saveModes([...config.modes, { id, name: "New mode", prompt: "", files: [] }])
    setSelectedId(id)
  }
  const removeMode = () => {
    if (config.modes.length <= 1 || !window.confirm(`Delete the mode "${mode.name}"?`)) return
    const rest = config.modes.filter((m) => m.id !== mode.id)
    saveModes(rest, config.activeModeId === mode.id ? { activeModeId: rest[0].id } : {})
    setSelectedId(rest[0].id)
  }
  // Reading and condensing happens in the main process and can take a while
  // for long or scanned documents, so each item shows as "preparing" meanwhile.
  const addMaterial = async (label: string, item: Record<string, unknown>) => {
    setAdding((list) => [...list, label])
    try {
      setConfig(await invoke<Config>("materials:add", mode.id, item))
    } catch (err) {
      setFileError((prev) => `${prev ? `${prev} ` : ""}${label}: ${errorText(err)}`)
    } finally {
      setAdding((list) => {
        const i = list.indexOf(label)
        return i < 0 ? list : [...list.slice(0, i), ...list.slice(i + 1)]
      })
    }
  }
  const addFiles = (list: FileList | File[] | null) => {
    setFileError("")
    for (const file of Array.from(list || [])) {
      void readable(file).then(
        ({ name, data }) => addMaterial(name, { name, data }),
        () => setFileError((prev) => `${prev ? `${prev} ` : ""}${file.name}: couldn't open this image.`)
      )
    }
    if (fileInput.current) fileInput.current.value = ""
  }

  addFilesRef.current = addFiles
  const addLink = () => {
    const link = (linkDraft || "").trim()
    setLinkDraft(null)
    setFileError("")
    if (link) void addMaterial(link, { link })
  }
  const addNote = () => {
    const text = (noteDraft || "").trim()
    setNoteDraft(null)
    setFileError("")
    if (text) void addMaterial("Pasted notes", { name: "Pasted notes", text })
  }

  return (
    <div className="mx-auto max-w-[760px] px-8 py-8">
      <h1 className="text-[22px] font-semibold tracking-tight">Customize Cluely</h1>
      <p className="mt-1 text-[13px] leading-5 text-white/50">
        A mode tells Cluely who you are and what kind of call you're on. Switch modes from the
        dropdown on the Live Insights card.
      </p>

      <div className="mt-5 flex flex-wrap gap-1.5">
        {config.modes.map((m) => (
          <button
            key={m.id}
            onClick={() => setSelectedId(m.id)}
            className={`rounded-full border px-3 py-1.5 text-[13px] ${
              m.id === mode.id ? "border-white/40 bg-white/10" : "border-white/10 hover:bg-white/5"
            }`}
          >
            {m.name}
            {m.vigilant && <span className="ml-2 text-[11px] text-amber-200">Vigilant</span>}
            {m.id === config.activeModeId && <span className="ml-2 text-[11px] text-emerald-300">Active</span>}
          </button>
        ))}
        <button
          onClick={addMode}
          className="flex items-center gap-1 rounded-full border border-dashed border-white/20 px-3 py-1.5 text-[13px] text-white/70 hover:bg-white/5"
        >
          <Plus size={13} />
          New mode
        </button>
      </div>

      <div key={mode.id} className="mt-5 space-y-4 rounded-xl border border-white/10 bg-white/[0.03] p-4">
        <div className="flex items-end gap-2">
          <div className="flex-1">
            <Field label="Name">
              <Text value={mode.name} onCommit={(v) => v && update({ name: v })} />
            </Field>
          </div>
          {mode.id !== config.activeModeId && (
            <button
              onClick={() => invoke<Config>("config:set", { activeModeId: mode.id }).then(setConfig)}
              className="h-9 rounded-lg bg-white px-3 text-[13px] font-medium text-black hover:bg-white/85"
            >
              Make active
            </button>
          )}
          {config.modes.length > 1 && (
            <button
              onClick={removeMode}
              className="flex h-9 w-9 items-center justify-center rounded-lg border border-white/15 text-white/60 hover:bg-white/10 hover:text-white"
              title="Delete mode"
            >
              <Trash2 size={15} />
            </button>
          )}
        </div>

        <Field
          label="System prompt"
          hint="Your role, your product and pricing, the job you're interviewing for, how you like answers phrased. Sent with every request in this mode."
        >
          <textarea
            defaultValue={mode.prompt}
            onBlur={(e) => e.target.value !== mode.prompt && update({ prompt: e.target.value })}
            rows={9}
            className="w-full resize-y rounded-lg border border-white/10 bg-white/5 px-3 py-2 text-[13.5px] leading-6 outline-none focus:border-white/30"
          />
        </Field>

        <Toggle
          label="Stay vigilant"
          hint="During a session in this mode, Cluely follows your screen and the conversation continuously and answers by itself the moment a question appears, a task is set, or something relevant is said. It uses more requests."
          value={!!mode.vigilant}
          onChange={(v) => update({ vigilant: v })}
        />

        <div
          onDragOver={(e) => {
            e.preventDefault()
            setDragging(true)
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={(e) => {
            e.preventDefault()
            setDragging(false)
            addFiles(e.dataTransfer.files)
          }}
          className={`-m-2 rounded-xl border border-dashed p-2 transition-colors ${
            dragging ? "border-blue-400 bg-blue-500/10" : "border-transparent"
          }`}
        >
          <div className="mb-1.5 text-[13.5px]">Materials</div>
          <div className="mb-2 text-[12px] leading-5 text-white/45">
            Add what Cluely should know before the call: your CV, the job description, notes on
            the company, a pitch deck, a price list. Take a screenshot and press{" "}
            <kbd>Ctrl</kbd> <kbd>V</kbd> here to add it, drop files onto this box, or use the
            buttons. PDFs, Word, slides, spreadsheets, text files, screenshots and photos, links
            and pasted text all work.
          </div>
          <div className="space-y-1.5">
            {mode.files.map((f, i) => (
              <div key={i} className="flex items-center gap-2 rounded-lg bg-white/5 px-3 py-2 text-[13px]">
                {f.kind === "link" ? (
                  <LinkIcon size={14} className="shrink-0 text-white/50" />
                ) : f.kind === "note" ? (
                  <StickyNote size={14} className="shrink-0 text-white/50" />
                ) : (
                  <FileText size={14} className="shrink-0 text-white/50" />
                )}
                <span className="min-w-0 flex-1 truncate" title={f.name}>
                  {f.name}
                </span>
                <span className="shrink-0 text-[12px] text-white/40">
                  {f.text.length.toLocaleString()} characters
                  {f.brief ? `, condensed to ${f.brief.length.toLocaleString()}` : ""}
                </span>
                <button
                  onClick={() => update({ files: mode.files.filter((_, j) => j !== i) })}
                  className="text-white/45 hover:text-white"
                  title="Remove"
                >
                  <X size={14} />
                </button>
              </div>
            ))}
            {adding.map((label, i) => (
              <div key={`adding-${i}`} className="flex items-center gap-2 rounded-lg bg-white/5 px-3 py-2 text-[13px] text-white/60">
                <Loader2 size={14} className="shrink-0 animate-spin" />
                <span className="min-w-0 flex-1 truncate">{label}</span>
                <span className="shrink-0 text-[12px] text-white/40">Reading and preparing…</span>
              </div>
            ))}
          </div>

          <input
            ref={fileInput}
            type="file"
            multiple
            hidden
            accept={ACCEPTED_FILES}
            onChange={(e) => addFiles(e.target.files)}
          />
          <div className="mt-2 flex flex-wrap gap-2">
            <button
              onClick={() => fileInput.current?.click()}
              className="flex items-center gap-1.5 rounded-lg border border-white/15 px-3 py-1.5 text-[13px] hover:bg-white/10"
            >
              <Plus size={13} />
              Add files
            </button>
            <button
              onClick={() => setLinkDraft(linkDraft === null ? "" : null)}
              className="flex items-center gap-1.5 rounded-lg border border-white/15 px-3 py-1.5 text-[13px] hover:bg-white/10"
            >
              <LinkIcon size={13} />
              Add a link
            </button>
            <button
              onClick={() => setNoteDraft(noteDraft === null ? "" : null)}
              className="flex items-center gap-1.5 rounded-lg border border-white/15 px-3 py-1.5 text-[13px] hover:bg-white/10"
            >
              <StickyNote size={13} />
              Paste text
            </button>
          </div>

          {linkDraft !== null && (
            <div className="mt-2 flex gap-2">
              <input
                autoFocus
                value={linkDraft}
                onChange={(e) => setLinkDraft(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && addLink()}
                placeholder="https://company.com/careers/the-job-posting"
                className="h-9 flex-1 rounded-lg border border-white/10 bg-white/5 px-3 text-[13.5px] outline-none placeholder:text-white/30 focus:border-white/30"
              />
              <button onClick={addLink} className="rounded-lg bg-white px-3 text-[13px] font-medium text-black hover:bg-white/85">
                Add
              </button>
            </div>
          )}
          {noteDraft !== null && (
            <div className="mt-2">
              <textarea
                autoFocus
                value={noteDraft}
                onChange={(e) => setNoteDraft(e.target.value)}
                rows={6}
                placeholder="Paste a job description, an email from the recruiter, your own notes…"
                className="w-full resize-y rounded-lg border border-white/10 bg-white/5 px-3 py-2 text-[13.5px] leading-6 outline-none placeholder:text-white/30 focus:border-white/30"
              />
              <button onClick={addNote} className="mt-1.5 rounded-lg bg-white px-3 py-1.5 text-[13px] font-medium text-black hover:bg-white/85">
                Add
              </button>
            </div>
          )}

          {fileError && <div className="mt-2 text-[12.5px] leading-5 text-amber-300">{fileError}</div>}
          <div className="mt-2 text-[12px] leading-5 text-white/45">
            Long material is condensed once into a fact sheet, so it doesn't slow down live
            answers. Scans and images are read by Gemini when you add them. Up to about 60,000
            characters of prepared material per mode is sent with each request.
          </div>
        </div>
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Settings

const SHORTCUT_LABELS: [keyof Shortcuts, string][] = [
  ["ask", "Ask AI about your screen, audio or chat"],
  ["answer", "Get answer (no typing)"],
  ["insert", "Insert the latest answer into the focused field"],
  ["session", "Start or end a session"],
  ["clear", "Clear session context"],
  ["toggle", "Hide and show Cluely"],
  ["left", "Move Cluely left"],
  ["right", "Move Cluely right"],
  ["up", "Scroll the answer up"],
  ["down", "Scroll the answer down"],
  ["revive", "Read the screen again now (after a rate limit resets)"]
]

function Settings() {
  const [config, setConfig] = useState<Config | null>(null)
  const [test, setTest] = useState<{ state: "idle" | "running" | "ok" | "error"; text?: string }>({
    state: "idle"
  })

  useEffect(() => {
    invoke<Config>("config:get").then(setConfig)
    return on("config:changed", setConfig)
  }, [])

  if (!config) return null

  const save = async (patch: Partial<Config>) => {
    setConfig({ ...config, ...patch })
    setConfig(await invoke<Config>("config:set", patch))
    setTest({ state: "idle" })
  }
  const runTest = async () => {
    setTest({ state: "running" })
    try {
      await invoke("config:test")
      setTest({ state: "ok", text: "Connected." })
    } catch (err) {
      setTest({ state: "error", text: errorText(err) })
    }
  }
  const linux = config.platform === "linux"

  return (
    <div className="mx-auto max-w-[640px] px-8 py-8">
      <h1 className="text-[22px] font-semibold tracking-tight">Settings</h1>

      <Section title="Keyboard shortcuts">
        <div className="space-y-2">
          {SHORTCUT_LABELS.map(([name, label]) => (
            <div key={name} className="flex items-center gap-3 text-[13.5px]">
              <span className="flex-1 text-white/80">{label}</span>
              <span className="flex w-[92px] justify-end gap-1">
                {keyCaps(config.shortcuts[name]).map((k) => (
                  <kbd key={k}>{k}</kbd>
                ))}
                {!config.shortcuts[name] && <span className="text-[12px] text-white/35">Off</span>}
              </span>
              <div className="w-[230px]">
                <Text
                  key={config.shortcuts[name]}
                  value={config.shortcuts[name]}
                  placeholder="Disabled"
                  onCommit={(v) => save({ shortcuts: { ...config.shortcuts, [name]: v } })}
                />
              </div>
            </div>
          ))}
        </div>
        <p className="text-[12px] leading-5 text-white/45">
          Type a combination such as CommandOrControl+Shift+K, or clear the box to disable a
          shortcut. A combination that isn't valid is ignored and the previous one kept. Only hide/show stays claimed while Cluely is hidden; press Tab in the overlay
          to answer the top dynamic insight.
        </p>
      </Section>

      <Section title="Invisibility">
        {linux ? (
          <>
            <Toggle
              label="Show Cluely on my phone"
              hint="Linux can't hide a window from a full-screen share, so invisibility here means moving everything to your phone. The eye on the nav bar then hides Cluely on this screen."
              value={config.mirrorEnabled}
              onChange={(v) => save({ mirrorEnabled: v })}
            />
            {config.mirrorEnabled && <MirrorPanel />}
          </>
        ) : (
          <>
            <Toggle
              label="Make invisible"
              hint="Keeps Cluely out of screen shares and recordings."
              value={config.invisible}
              onChange={(v) => save({ invisible: v })}
            />
            <InvisibilityTest />
          </>
        )}
      </Section>

      <Section title="Language">
        <Field label="Output language" hint="Used for answers, summaries and action items. Empty follows the conversation.">
          <Text value={config.outputLanguage} onCommit={(v) => save({ outputLanguage: v })} placeholder="English" />
        </Field>
        <Field label="Meeting audio language" hint="The language spoken in your meetings. Empty detects it automatically.">
          <Text value={config.audioLanguage} onCommit={(v) => save({ audioLanguage: v })} placeholder="English" />
        </Field>
      </Section>

      <Section title="Meetings">
        <Field
          label="Answer style"
          hint="For answers you ask for in ordinary meetings. Standard is structured and detailed when the question needs it, and brief when it doesn't. Interview mode and automatic answers keep their own format."
        >
          <select
            value={config.answerStyle}
            onChange={(e) => save({ answerStyle: e.target.value as Config["answerStyle"] })}
            className="h-9 w-full rounded-lg border border-white/15 bg-white/5 px-3 text-[13.5px] outline-none focus:border-white/30"
          >
            <option value="standard" className="bg-neutral-900">Standard</option>
            <option value="concise" className="bg-neutral-900">Concise</option>
            <option value="detailed" className="bg-neutral-900">Detailed</option>
            <option value="natural" className="bg-neutral-900">Natural (plain, conversational)</option>
          </select>
        </Field>
        <Field
          label="Translate live transcript into"
          hint="Adds a translation under each line, using one AI request per line. Empty is off. It stays off in vigilant sessions such as interview mode."
        >
          <Text value={config.translateTo} onCommit={(v) => save({ translateTo: v.trim() })} placeholder="Off" />
        </Field>
      </Section>

      <Section title="Live insights">
        <Toggle
          label="Answer automatically"
          hint="Answers start without you pressing anything, both when the other side asks you something and when you say something to Cluely out loud. Off shows these as dynamic insights to click or Tab."
          value={config.autoAnswer}
          onChange={(v) => save({ autoAnswer: v })}
        />
        <Toggle
          label="Read my screen when I ask"
          hint="Attaches a capture of the display Cluely is on."
          value={config.includeScreen}
          onChange={(v) => save({ includeScreen: v })}
        />
        <Toggle
          label="Read the screen here first"
          hint="Reads the text of a changed screen on this computer and only contacts the AI provider when it shows a question that has not been sent before. Uses far fewer requests; adds a few seconds before an answer to something new on screen."
          value={config.readLocally}
          onChange={(v) => save({ readLocally: v })}
        />
        <Toggle
          label="Keep out of the way"
          hint="Moves Cluely to a clear part of the screen when a page change leaves it over buttons, inputs or other content. It stays put while you are using it, and for a while after you place it yourself."
          value={config.avoidContent}
          onChange={(v) => save({ avoidContent: v })}
        />
        <Toggle
          label="Learn from earlier meetings"
          hint="Remembers the questions asked in each interview and the answers Cluely gave, and keeps notes on how each platform (Mercor, micro1, Outlier…) runs its interviews and assessments, so it recognises the format next time. A question that comes up again gets the answer it got before."
          value={config.learn}
          onChange={(v) => save({ learn: v })}
        />
        <Field
          label="Wait for the screen to settle (seconds)"
          hint="How long the screen must be still before Cluely reads it when watching, so pages have time to load and render. Higher is safer on slow pages; lower answers sooner. Video and other constantly moving areas are ignored."
        >
          <Text
            key={config.screenSettleMs}
            value={String(config.screenSettleMs / 1000)}
            onCommit={(v) => {
              const seconds = Number(v)
              if (Number.isFinite(seconds)) save({ screenSettleMs: Math.round(Math.min(15, Math.max(0.5, seconds)) * 1000) })
            }}
          />
        </Field>
        {canListen && (
          <Toggle
            label="Transcribe my microphone"
            hint="Off transcribes the other side of the call only."
            value={config.captureMic}
            onChange={(v) => save({ captureMic: v })}
          />
        )}
      </Section>

      {canListen && (
      <Section title="Transcription">
        <div className="flex gap-2">
          {(["local", "gemini"] as const).map((t) => (
            <button
              key={t}
              onClick={() => save({ transcriber: t })}
              className={`flex-1 rounded-lg border px-3 py-2 text-left text-[13.5px] ${
                config.transcriber === t ? "border-white/40 bg-white/10" : "border-white/10 hover:bg-white/5"
              }`}
            >
              <div className="font-medium">{t === "local" ? "On this computer" : "Google Gemini"}</div>
              <div className="mt-0.5 text-[12px] text-white/50">
                {t === "local"
                  ? "Whisper. Private, free, no quota, works offline."
                  : "Cloud. Uses your API key and its quota."}
              </div>
            </button>
          ))}
        </div>
        {config.transcriber === "local" ? (
          <div key="local" className="space-y-4">
            {!config.whisperInstalled && (
              <div className="text-[13px] leading-5 text-amber-300">
                Local transcription isn't set up yet. Run <code>npm run setup:whisper</code> in the
                app folder once, then restart Cluely.
              </div>
            )}
            <Field
              label="Whisper model"
              hint="base is the default and keeps up with live speech. small is more accurate but about three times slower; tiny is faster and rougher. A new model downloads on first use."
            >
              <Text value={config.whisperModel} onCommit={(v) => v && save({ whisperModel: v })} />
            </Field>
          </div>
        ) : (
          <div key="gemini">
            <Field label="Transcription model">
              <Text value={config.transcribeModel} onCommit={(v) => save({ transcribeModel: v })} />
            </Field>
          </div>
        )}
        <p className="text-[12px] leading-5 text-white/45">
          Setting the meeting audio language above makes local transcription quicker and more
          accurate than leaving it to detect.
        </p>
      </Section>
      )}

      <Section title="AI provider">
        <div className="flex gap-2">
          {(["gemini", "groq", "openrouter", "ollama"] as const).map((p) => (
            <button
              key={p}
              onClick={() => save({ provider: p })}
              className={`flex-1 rounded-lg border px-3 py-2 text-left text-[13.5px] ${
                config.provider === p ? "border-white/40 bg-white/10" : "border-white/10 hover:bg-white/5"
              }`}
            >
              <div className="font-medium">
                {p === "gemini" ? "Google Gemini" : p === "groq" ? "Groq" : p === "openrouter" ? "OpenRouter" : "Ollama"}
              </div>
              <div className="mt-0.5 text-[12px] text-white/50">
                {p === "gemini"
                  ? "Cloud. Fast, reads your screen."
                  : p === "groq"
                    ? "Cloud. Very fast, reads your screen."
                    : p === "openrouter"
                      ? "Cloud. Many models, some free."
                      : "Local models on this computer."}
              </div>
            </button>
          ))}
        </div>

        {config.provider === "gemini" ? (
          <div key="gemini" className="space-y-4">
            <Field label="Gemini API key" hint="Create one at aistudio.google.com/apikey. Stored on this computer only. Pasting several keys here keeps the first and adds the rest as backups.">
              <Text
                type="password"
                value={config.geminiApiKey}
                onCommit={(v) => {
                  const [main = "", ...more] = pastedKeys(v)
                  const backups = [...more, ...(config.geminiBackupKeys || [])].filter((k) => k !== main)
                  save(more.length ? { geminiApiKey: main, geminiBackupKeys: [...new Set(backups)] } : { geminiApiKey: v })
                }}
                placeholder="AIza…"
              />
            </Field>
            <BackupKeys keys={config.geminiBackupKeys || []} onChange={(keys) => save({ geminiBackupKeys: keys })} />
            <Field label="Everyday model" hint="Fast answers and live insights.">
              <Text value={config.chatModel} onCommit={(v) => save({ chatModel: v })} />
            </Field>
            <Field label="Smart Mode model" hint="Used when the lightning icon is on.">
              <Text value={config.smartModel} onCommit={(v) => save({ smartModel: v })} />
            </Field>
          </div>
        ) : config.provider === "groq" ? (
          <div key="groq" className="space-y-4">
            <Field label="Groq API key" hint="Create one at console.groq.com/keys. Stored on this computer only.">
              <Text type="password" value={config.groqApiKey} onCommit={(v) => save({ groqApiKey: v })} placeholder="gsk_…" />
            </Field>
            <Field label="Model" hint="Use one that reads images, so it can see your screen.">
              <Text value={config.groqModel} onCommit={(v) => save({ groqModel: v })} />
            </Field>
            <p className="text-[12px] text-white/50">
              Any other provider with a key saved stands in when this one fails or runs out of allowance.
            </p>
          </div>
        ) : config.provider === "openrouter" ? (
          <div key="openrouter" className="space-y-4">
            <Field label="OpenRouter API key" hint="Create one at openrouter.ai/keys. Stored on this computer only.">
              <Text type="password" value={config.openrouterApiKey} onCommit={(v) => save({ openrouterApiKey: v })} placeholder="sk-or-…" />
            </Field>
            <Field label="Model" hint="Use one that reads images, so it can see your screen. Models ending in :free cost nothing but have low daily limits.">
              <Text value={config.openrouterModel} onCommit={(v) => save({ openrouterModel: v })} />
            </Field>
          </div>
        ) : (
          <div key="ollama" className="space-y-4">
            <Field label="Ollama URL">
              <Text value={config.ollamaUrl} onCommit={(v) => save({ ollamaUrl: v })} />
            </Field>
            <Field label="Model" hint="Use a vision model (for example llava) if you want it to read your screen.">
              <Text value={config.ollamaModel} onCommit={(v) => save({ ollamaModel: v })} />
            </Field>
          </div>
        )}

        <div className="flex items-center gap-3 pt-1">
          <button
            onClick={runTest}
            disabled={test.state === "running"}
            className="rounded-lg bg-white px-3 py-1.5 text-[13px] font-medium text-black hover:bg-white/85 disabled:opacity-50"
          >
            {test.state === "running" ? "Testing…" : "Test connection"}
          </button>
          {test.text && (
            <span className={`text-[13px] ${test.state === "ok" ? "text-emerald-300" : "text-red-300"}`}>
              {test.text}
            </span>
          )}
        </div>
      </Section>

      <Section title="Interview records">
        <p className="text-[12.5px] leading-5 text-white/55">
          Every interview is saved to its own folder, named by date, company and role, holding
          the transcript, a summary of the questions asked, the notes and the answers Cluely
          suggested.
        </p>
        <Field label="Folder" hint={`Currently saving to ${config.recordsPath}. Leave empty for the default.`}>
          <Text value={config.recordsDir} placeholder={config.recordsPath} onCommit={(v) => save({ recordsDir: v })} />
        </Field>
        <button
          onClick={() => invoke("sessions:reveal")}
          className="flex items-center gap-1.5 rounded-lg border border-white/15 px-3 py-1.5 text-[13px] hover:bg-white/10"
        >
          <FolderOpen size={13} />
          Open interviews folder
        </button>
      </Section>

      {canListen && (
      <Section title="Audio sources">
        <Field label="Call audio source" hint="PulseAudio/PipeWire source name. The default follows your current output device.">
          <Text value={config.systemAudioSource} onCommit={(v) => save({ systemAudioSource: v })} />
        </Field>
        <Field label="Microphone source">
          <Text value={config.micSource} onCommit={(v) => save({ micSource: v })} />
        </Field>
      </Section>
      )}

      <div className="mt-8 flex justify-end">
        <button
          onClick={() => invoke("app:quit")}
          className="rounded-lg border border-white/15 px-3 py-1.5 text-[13px] hover:bg-white/10"
        >
          Quit Cluely
        </button>
      </div>
    </div>
  )
}

function MirrorPanel() {
  const [info, setInfo] = useState<MirrorInfo | null>(null)

  useEffect(() => {
    const load = () => invoke<MirrorInfo>("mirror:info").then(setInfo)
    load()
    return on("mirror:changed", load)
  }, [])

  if (!info) return null
  if (info.error) return <div className="text-[13px] text-red-300">Couldn't start: {info.error}</div>
  if (!info.running) return null

  return (
    <div className="flex gap-5">
      <img src={info.qr} alt="QR code for the phone page" className="h-[150px] w-[150px] rounded-lg" />
      <div className="min-w-0 flex-1 space-y-2 text-[13px] leading-5 text-white/70">
        <ol className="list-decimal space-y-1 pl-4">
          <li>Put your phone on the same Wi-Fi and scan the code.</li>
          <li>Click the eye on the nav bar (or press the hide shortcut). Nothing is drawn on this screen, and the tray icon goes too.</li>
          <li>Keep using the shortcuts, or the buttons on your phone. Answers appear there.</li>
        </ol>
        <div className="select-all break-all rounded-md bg-white/5 px-2 py-1.5 font-mono text-[11.5px] text-white/60">
          {info.url}
        </div>
        <div className="flex items-center gap-3">
          <span className={info.clients ? "text-emerald-300" : "text-white/45"}>
            {info.clients ? `${info.clients} phone connected` : "No phone connected"}
          </span>
          <button
            onClick={() => invoke("mirror:rotate")}
            className="rounded-md border border-white/15 px-2 py-0.5 text-[12px] hover:bg-white/10"
            title="Replaces the link, disconnecting any phone using the old one"
          >
            New link
          </button>
        </div>
        <p className="text-[12px] text-white/45">
          Anyone on your network with this link can read your transcript and answers, and the
          connection is not encrypted. Use it on a network you trust.
        </p>
      </div>
    </div>
  )
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="mt-8">
      <h2 className="mb-3 text-[11px] font-medium uppercase tracking-wider text-white/40">{title}</h2>
      <div className="space-y-4 rounded-xl border border-white/10 bg-white/[0.03] p-4">{children}</div>
    </section>
  )
}

function Field({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <label className="block">
      <div className="mb-1.5 text-[13.5px]">{label}</div>
      {children}
      {hint && <div className="mt-1.5 text-[12px] leading-5 text-white/45">{hint}</div>}
    </label>
  )
}

/** A text input that saves when focus leaves it or Enter is pressed. */
function Text({
  value,
  onCommit,
  type = "text",
  placeholder
}: {
  value: string
  onCommit: (value: string) => void
  type?: string
  placeholder?: string
}) {
  return (
    <input
      type={type}
      defaultValue={value}
      placeholder={placeholder}
      spellCheck={false}
      onBlur={(e) => e.target.value.trim() !== value && onCommit(e.target.value.trim())}
      onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
      className="h-9 w-full rounded-lg border border-white/10 bg-white/5 px-3 text-[13.5px] outline-none placeholder:text-white/30 focus:border-white/30"
    />
  )
}

/**
 * Every Gemini key in pasted text. Keys have a fixed shape, so they are found
 * even when pasted run together; anything else is split on spaces and commas.
 */
function pastedKeys(text: string): string[] {
  const found = text.match(/AIza[0-9A-Za-z_-]{35}/g)
  const keys = found?.length ? found : text.split(/[\s,;]+/)
  return [...new Set(keys.map((k) => k.trim()).filter(Boolean))]
}

/**
 * Extra Gemini keys, used in order when the main key hits its limit or is
 * refused. Each key from a different Google project has its own allowance.
 */
function BackupKeys({ keys, onChange }: { keys: string[]; onChange: (keys: string[]) => void }) {
  // Remounts the fields after a change, so each shows what was saved.
  const version = keys.join("|")
  return (
    <Field
      label="Backup Gemini keys"
      hint="Used in order when the key above runs out or stops working, so answers keep coming. Keys from different Google projects each have their own limit; keys from the same project share one."
    >
      <div key={version} className="space-y-2">
        {keys.map((key, i) => (
          <div key={i} className="flex items-center gap-2">
            <span className="w-14 shrink-0 text-[12px] text-white/45">Key {i + 2}</span>
            <Text
              type="password"
              value={key}
              onCommit={(v) => onChange(v ? keys.map((k, j) => (j === i ? v : k)) : keys.filter((_, j) => j !== i))}
            />
            <button
              onClick={() => onChange(keys.filter((_, j) => j !== i))}
              className="h-9 shrink-0 rounded-lg px-2.5 text-[12.5px] text-white/50 hover:bg-white/10 hover:text-white"
              title="Remove this key"
            >
              Remove
            </button>
          </div>
        ))}
        <textarea
          rows={2}
          spellCheck={false}
          placeholder="Paste one or more keys (AIza…), one per line or separated by spaces or commas"
          onBlur={(e) => {
            const added = pastedKeys(e.target.value).filter((k) => !keys.includes(k))
            if (added.length) onChange([...keys, ...added])
            e.target.value = ""
          }}
          onPaste={(e) => {
            // Saved straight away, so a paste is never lost by clicking elsewhere first.
            const added = pastedKeys(e.clipboardData.getData("text")).filter((k) => !keys.includes(k))
            if (!added.length) return
            e.preventDefault()
            onChange([...keys, ...added])
          }}
          className="w-full resize-none rounded-lg border border-white/10 bg-white/5 px-3 py-2 font-mono text-[12.5px] outline-none placeholder:font-sans placeholder:text-white/30 focus:border-white/30"
        />
      </div>
    </Field>
  )
}

/**
 * Captures the screen the way a meeting app would, with the overlay shown and
 * hidden, and says whether it showed up.
 */
function InvisibilityTest() {
  const [state, setState] = useState<{ testing: boolean; result?: { hidden: boolean; detail: string } }>({
    testing: false
  })
  const run = async () => {
    setState({ testing: true })
    try {
      const result = await invoke<{ hidden: boolean; detail: string }>("overlay:checkhidden")
      setState({ testing: false, result })
    } catch (err: any) {
      setState({ testing: false, result: { hidden: false, detail: err?.message || String(err) } })
    }
  }
  return (
    <div className="flex items-start gap-4">
      <div className="flex-1">
        <div className="text-[13.5px] text-white/90">Test invisibility</div>
        <div className="mt-0.5 text-[12px] leading-relaxed text-white/45">
          Takes a capture of your screen the way Zoom, Teams or Meet would and checks that the overlay isn't in it.
          The overlay blinks once while it tests.
        </div>
        {state.result && (
          <div className={`mt-2 text-[12.5px] ${state.result.hidden ? "text-emerald-300" : "text-red-300"}`}>
            {state.result.hidden ? "✓ " : "✗ "}
            {state.result.detail}
          </div>
        )}
      </div>
      <button
        onClick={run}
        disabled={state.testing}
        className="h-8 shrink-0 rounded-lg bg-white/10 px-3 text-[12.5px] text-white hover:bg-white/15 disabled:opacity-50"
      >
        {state.testing ? "Testing…" : "Test"}
      </button>
    </div>
  )
}

function Toggle({
  label,
  hint,
  value,
  onChange
}: {
  label: string
  hint?: string
  value: boolean
  onChange: (value: boolean) => void
}) {
  return (
    <div className="flex items-center gap-4">
      <div className="flex-1">
        <div className="text-[13.5px]">{label}</div>
        {hint && <div className="mt-0.5 text-[12px] leading-5 text-white/45">{hint}</div>}
      </div>
      <button
        role="switch"
        aria-checked={value}
        onClick={() => onChange(!value)}
        className={`relative h-6 w-10 shrink-0 rounded-full transition-colors ${
          value ? "bg-emerald-500" : "bg-white/15"
        }`}
      >
        <span
          className={`absolute top-0.5 h-5 w-5 rounded-full bg-white transition-all ${
            value ? "left-[18px]" : "left-0.5"
          }`}
        />
      </button>
    </div>
  )
}

function IconButton({
  onClick,
  title,
  children
}: {
  onClick: () => void
  title: string
  children: React.ReactNode
}) {
  return (
    <button
      onClick={onClick}
      title={title}
      className="flex h-8 w-8 items-center justify-center rounded-md text-white/55 hover:bg-white/10 hover:text-white"
    >
      {children}
    </button>
  )
}
