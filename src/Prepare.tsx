import {
  Bot,
  Briefcase,
  Check,
  EyeOff,
  FileText,
  Link as LinkIcon,
  Loader2,
  NotebookPen,
  Play,
  StickyNote,
  Upload,
  UserRound,
  X
} from "lucide-react"
import { useEffect, useRef, useState } from "react"
import { canListen, Config, errorText, invoke, Mode, ModeFile, on, SessionState } from "./api"
import { ACCEPTED_FILES, readable } from "./files"

type Slot = "cv" | "job" | "notes"

const SLOTS: {
  id: Slot
  title: string
  hint: string
  icon: typeof UserRound
  optional?: boolean
  pastePlaceholder: string
}[] = [
  {
    id: "cv",
    title: "Your CV",
    hint: "So answers use your real experience, employers and results.",
    icon: UserRound,
    pastePlaceholder: "Paste the text of your CV…"
  },
  {
    id: "job",
    title: "The job description",
    hint: "A screenshot of the posting, the PDF, a link, or the text.",
    icon: Briefcase,
    pastePlaceholder: "Paste the job description…"
  },
  {
    id: "notes",
    title: "Company and interviewer notes",
    hint: "Recruiter emails, who you're meeting, anything you've researched.",
    icon: NotebookPen,
    optional: true,
    pastePlaceholder: "Paste your notes, an email from the recruiter…"
  }
]

const INTERVIEW = "interview"

export default function Prepare() {
  const [config, setConfig] = useState<Config | null>(null)
  const [active, setActive] = useState(false)
  // Where Ctrl+V lands: the box the pointer was last over.
  const [target, setTarget] = useState<Slot>("cv")
  const [adding, setAdding] = useState<{ slot: Slot; label: string }[]>([])
  const [errors, setErrors] = useState<Partial<Record<Slot, string>>>({})
  const [editor, setEditor] = useState<{ slot: Slot; kind: "text" | "link"; value: string } | null>(null)
  const [invisible, setInvisible] = useState(false)
  const [startError, setStartError] = useState("")

  useEffect(() => {
    invoke<Config>("config:get").then(setConfig)
    invoke<SessionState>("session:state").then((s) => setActive(s.active))
    const off = [
      on("config:changed", setConfig),
      on("session:state", (s: SessionState) => setActive(s.active))
    ]
    return () => off.forEach((f) => f())
  }, [])

  const mode = config?.modes.find((m) => m.id === INTERVIEW)

  const add = async (slot: Slot, label: string, item: Record<string, unknown>) => {
    const entry = { slot, label }
    setAdding((list) => [...list, entry])
    setErrors((e) => ({ ...e, [slot]: "" }))
    try {
      setConfig(await invoke<Config>("materials:add", INTERVIEW, { ...item, slot }))
    } catch (err) {
      setErrors((e) => ({ ...e, [slot]: `${label}: ${errorText(err)}` }))
    } finally {
      setAdding((list) => list.filter((x) => x !== entry))
    }
  }
  const addFiles = (slot: Slot, files: FileList | File[] | null) => {
    for (const file of Array.from(files || [])) {
      void readable(file).then(
        ({ name, data }) => add(slot, name, { name, data }),
        () => setErrors((e) => ({ ...e, [slot]: `${file.name}: couldn't open this image.` }))
      )
    }
  }
  const submitEditor = () => {
    if (!editor) return
    const value = editor.value.trim()
    setEditor(null)
    if (!value) return
    if (editor.kind === "link") void add(editor.slot, value, { link: value })
    else void add(editor.slot, "Pasted text", { name: "Pasted text", text: value })
  }

  // Ctrl+V anywhere on the page: a screenshot or copied file goes to the
  // highlighted box; copied text opens that box's text editor to confirm.
  const pasteRef = useRef<(e: ClipboardEvent) => void>(() => {})
  pasteRef.current = (e) => {
    const files = Array.from(e.clipboardData?.files || [])
    if (files.length) {
      e.preventDefault()
      addFiles(target, files)
      return
    }
    const el = e.target as HTMLElement | null
    if (el && /^(INPUT|TEXTAREA)$/.test(el.tagName)) return
    const text = e.clipboardData?.getData("text/plain") || ""
    if (!text.trim()) return
    e.preventDefault()
    setEditor({ slot: target, kind: /^https?:\/\/\S+$/.test(text.trim()) ? "link" : "text", value: text })
  }
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => pasteRef.current(e)
    window.addEventListener("paste", onPaste)
    return () => window.removeEventListener("paste", onPaste)
  }, [])

  if (!config || !mode) return null

  const saveMode = (patch: Partial<Mode>) =>
    invoke<Config>("config:set", {
      modes: config.modes.map((m) => (m.id === INTERVIEW ? { ...m, ...patch } : m))
    }).then(setConfig)
  const remove = (file: ModeFile) => saveMode({ files: mode.files.filter((f) => f !== file) })
  const clearAll = () => {
    if (!window.confirm("Remove the role, company and all materials to prepare for a different interview?")) return
    saveMode({
      files: mode.files.filter((f) => !f.slot),
      details: { role: "", company: "", interviewer: "human", interviewerName: "" }
    })
  }
  const details: NonNullable<Mode["details"]> = mode.details || { role: "", company: "" }
  const ai = details.interviewer === "ai"
  const has = (slot: Slot) => mode.files.some((f) => f.slot === slot)
  const busy = adding.length > 0
  const anything = mode.files.some((f) => f.slot) || details.role || details.company

  const start = async () => {
    setStartError("")
    try {
      await invoke("interview:start", invisible)
    } catch (err) {
      setStartError(errorText(err))
    }
  }

  return (
    <div className="mx-auto max-w-[860px] px-8 py-8">
      <div className="flex items-start gap-4">
        <div className="flex-1">
          <h1 className="text-[22px] font-semibold tracking-tight">Prepare for your interview</h1>
          <p className="mt-1 text-[13px] leading-5 text-white/50">
            Add what Cluely should know before you start. Drop a file onto a box, press{" "}
            <kbd>Ctrl</kbd> <kbd>V</kbd> to paste a screenshot into the highlighted one, or use
            its buttons.
          </p>
        </div>
        {anything && (
          <button
            onClick={clearAll}
            className="shrink-0 rounded-lg border border-white/15 px-3 py-1.5 text-[12.5px] text-white/70 hover:bg-white/10"
          >
            New interview
          </button>
        )}
      </div>

      <div className="mt-5 grid grid-cols-2 gap-3">
        <Detail
          label="Role"
          placeholder="Senior Backend Engineer"
          value={details.role}
          onCommit={(role) => saveMode({ details: { ...details, role } })}
        />
        <Detail
          label="Company"
          placeholder="Zentra Payments"
          value={details.company}
          onCommit={(company) => saveMode({ details: { ...details, company } })}
        />
        <Detail
          label="Platform hosting the interview"
          placeholder="Outlier, Handshake, Mindrift"
          value={details.platform || ""}
          onCommit={(platform) => saveMode({ details: { ...details, platform } })}
        />
        <Detail
          label="Project on that platform"
          placeholder="Left blank, Cluely reads both from the screen"
          value={details.project || ""}
          onCommit={(project) => saveMode({ details: { ...details, project } })}
        />
      </div>

      <div className="mt-3 rounded-xl border border-white/10 bg-white/[0.03] p-4">
        <div className="flex items-center gap-3">
          <div className="min-w-0 flex-1">
            <div className="text-[14.5px] font-medium">Who is interviewing you?</div>
            <div className="text-[12.5px] text-white/45">
              {ai
                ? "Answers are written to be spoken aloud in about a minute, its instructions and repeats are ignored, and a question it both speaks and shows is answered once."
                : "Choose AI interviewer for automated interviews such as Zara."}
            </div>
          </div>
          <div className="flex shrink-0 rounded-lg border border-white/15 p-0.5 text-[13px]">
            {(["human", "ai"] as const).map((kind) => (
              <button
                key={kind}
                onClick={() => saveMode({ details: { ...details, interviewer: kind } })}
                className={`flex h-8 items-center gap-1.5 rounded-md px-3 ${
                  (ai ? "ai" : "human") === kind ? "bg-white text-black" : "text-white/70 hover:bg-white/10"
                }`}
              >
                {kind === "human" ? <UserRound size={13} /> : <Bot size={13} />}
                {kind === "human" ? "A person" : "An AI interviewer"}
              </button>
            ))}
          </div>
        </div>
        {ai && (
          <div className="mt-3 max-w-[320px]">
            <Detail
              label="Its name, if you know it"
              placeholder="Zara"
              value={details.interviewerName || ""}
              onCommit={(interviewerName) => saveMode({ details: { ...details, interviewerName } })}
            />
          </div>
        )}
      </div>

      <div className="mt-3 space-y-3">
        {SLOTS.map((slot) => {
          const files = mode.files.filter((f) => f.slot === slot.id)
          const pending = adding.filter((a) => a.slot === slot.id)
          const Icon = slot.icon
          return (
            <SlotCard
              key={slot.id}
              highlighted={target === slot.id}
              onPoint={() => setTarget(slot.id)}
              onFiles={(list) => addFiles(slot.id, list)}
            >
              <div className="flex items-center gap-3">
                <span
                  className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-full ${
                    files.length ? "bg-emerald-500/20 text-emerald-300" : "bg-white/10 text-white/60"
                  }`}
                >
                  {files.length ? <Check size={17} /> : <Icon size={17} />}
                </span>
                <div className="min-w-0 flex-1">
                  <div className="text-[14.5px] font-medium">
                    {slot.title}
                    {slot.optional && <span className="ml-2 text-[12px] font-normal text-white/40">Optional</span>}
                  </div>
                  <div className="text-[12.5px] text-white/45">{slot.hint}</div>
                </div>
                <div className="flex shrink-0 gap-1.5">
                  <FilePicker onFiles={(list) => addFiles(slot.id, list)} />
                  <SmallButton onClick={() => setEditor({ slot: slot.id, kind: "text", value: "" })}>
                    <StickyNote size={13} />
                    Paste text
                  </SmallButton>
                  <SmallButton onClick={() => setEditor({ slot: slot.id, kind: "link", value: "" })}>
                    <LinkIcon size={13} />
                    Link
                  </SmallButton>
                </div>
              </div>

              {(files.length > 0 || pending.length > 0) && (
                <div className="mt-3 space-y-1.5">
                  {files.map((f, i) => (
                    <div key={i} className="flex items-center gap-2 rounded-lg bg-white/5 px-3 py-2 text-[13px]">
                      {f.kind === "link" ? (
                        <LinkIcon size={14} className="shrink-0 text-white/50" />
                      ) : f.kind === "note" ? (
                        <StickyNote size={14} className="shrink-0 text-white/50" />
                      ) : (
                        <FileText size={14} className="shrink-0 text-white/50" />
                      )}
                      <span className="min-w-0 flex-1 truncate" title={f.text.slice(0, 600)}>
                        {f.name}
                      </span>
                      <span className="shrink-0 text-[12px] text-emerald-300/80">
                        Ready · {f.text.split(/\s+/).length.toLocaleString()} words read
                      </span>
                      <button onClick={() => remove(f)} className="text-white/45 hover:text-white" title="Remove">
                        <X size={14} />
                      </button>
                    </div>
                  ))}
                  {pending.map((p, i) => (
                    <div key={`p${i}`} className="flex items-center gap-2 rounded-lg bg-white/5 px-3 py-2 text-[13px] text-white/60">
                      <Loader2 size={14} className="shrink-0 animate-spin" />
                      <span className="min-w-0 flex-1 truncate">{p.label}</span>
                      <span className="shrink-0 text-[12px] text-white/40">Reading…</span>
                    </div>
                  ))}
                </div>
              )}

              {editor?.slot === slot.id && (
                <div className="mt-3">
                  {editor.kind === "link" ? (
                    <input
                      autoFocus
                      value={editor.value}
                      onChange={(e) => setEditor({ ...editor, value: e.target.value })}
                      onKeyDown={(e) => e.key === "Enter" && submitEditor()}
                      placeholder="https://company.com/careers/the-job-posting"
                      className="h-9 w-full rounded-lg border border-white/10 bg-white/5 px-3 text-[13.5px] outline-none placeholder:text-white/30 focus:border-white/30"
                    />
                  ) : (
                    <textarea
                      autoFocus
                      value={editor.value}
                      onChange={(e) => setEditor({ ...editor, value: e.target.value })}
                      rows={6}
                      placeholder={slot.pastePlaceholder}
                      className="w-full resize-y rounded-lg border border-white/10 bg-white/5 px-3 py-2 text-[13.5px] leading-6 outline-none placeholder:text-white/30 focus:border-white/30"
                    />
                  )}
                  <div className="mt-1.5 flex gap-2">
                    <button onClick={submitEditor} className="rounded-lg bg-white px-3 py-1.5 text-[13px] font-medium text-black hover:bg-white/85">
                      Add
                    </button>
                    <button onClick={() => setEditor(null)} className="rounded-lg border border-white/15 px-3 py-1.5 text-[13px] hover:bg-white/10">
                      Cancel
                    </button>
                  </div>
                </div>
              )}

              {errors[slot.id] && (
                <div className="mt-2 text-[12.5px] leading-5 text-amber-300">{errors[slot.id]}</div>
              )}
            </SlotCard>
          )
        })}
      </div>

      <div className="mt-5 flex items-center gap-4 rounded-xl border border-white/10 bg-white/[0.03] p-4">
        <div className="min-w-0 flex-1 text-[13px] leading-5">
          <div className={has("cv") && has("job") ? "text-emerald-300" : "text-white/70"}>
            {has("cv") && has("job")
              ? "Ready. Your CV and the job description are loaded."
              : !has("cv") && !has("job")
                ? "Add your CV and the job description for answers that fit you and the role."
                : has("cv")
                  ? "CV loaded. Add the job description so answers fit the role."
                  : "Job description loaded. Add your CV so answers use your real experience."}
          </div>
          <div className="text-[12px] text-white/45">
            {canListen
              ? "Starting begins listening and watching your screen, and answers appear on their own."
              : "Starting watches your screen, and answers to questions on it appear on their own."}
          </div>
          {config.mirrorEnabled && (
            <label className="mt-2 flex cursor-pointer items-center gap-2 text-[12.5px] text-white/75">
              <input type="checkbox" checked={invisible} onChange={(e) => setInvisible(e.target.checked)} />
              <EyeOff size={13} />
              Start invisible: nothing on this screen, answers on my phone
            </label>
          )}
          {startError && <div className="mt-2 text-[12.5px] text-red-300">{startError}</div>}
        </div>
        <button
          onClick={start}
          disabled={busy || active}
          className="flex h-11 shrink-0 items-center gap-2 rounded-xl bg-blue-600 px-5 text-[14px] font-medium hover:bg-blue-500 disabled:opacity-50"
        >
          <Play size={15} fill="currentColor" />
          {active ? "Interview running" : busy ? "Reading materials…" : "Start interview"}
        </button>
      </div>
    </div>
  )
}

function SlotCard({
  highlighted,
  onPoint,
  onFiles,
  children
}: {
  highlighted: boolean
  onPoint: () => void
  onFiles: (files: FileList) => void
  children: React.ReactNode
}) {
  const [dragging, setDragging] = useState(false)
  return (
    <div
      onMouseEnter={onPoint}
      onClick={onPoint}
      onDragOver={(e) => {
        e.preventDefault()
        setDragging(true)
        onPoint()
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={(e) => {
        e.preventDefault()
        setDragging(false)
        onFiles(e.dataTransfer.files)
      }}
      className={`rounded-xl border p-4 transition-colors ${
        dragging
          ? "border-blue-400 bg-blue-500/10"
          : highlighted
            ? "border-white/30 bg-white/[0.05]"
            : "border-white/10 bg-white/[0.03]"
      }`}
    >
      {children}
    </div>
  )
}

function FilePicker({ onFiles }: { onFiles: (files: FileList | null) => void }) {
  const input = useRef<HTMLInputElement>(null)
  return (
    <>
      <input
        ref={input}
        type="file"
        multiple
        hidden
        accept={ACCEPTED_FILES}
        onChange={(e) => {
          onFiles(e.target.files)
          if (input.current) input.current.value = ""
        }}
      />
      <SmallButton onClick={() => input.current?.click()}>
        <Upload size={13} />
        Upload
      </SmallButton>
    </>
  )
}

function SmallButton({ onClick, children }: { onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      onClick={(e) => {
        e.stopPropagation()
        onClick()
      }}
      className="flex h-8 items-center gap-1.5 rounded-lg border border-white/15 px-2.5 text-[12.5px] hover:bg-white/10"
    >
      {children}
    </button>
  )
}

function Detail({
  label,
  placeholder,
  value,
  onCommit
}: {
  label: string
  placeholder: string
  value: string
  onCommit: (value: string) => void
}) {
  return (
    <label className="block">
      <div className="mb-1.5 text-[13px] text-white/70">{label}</div>
      <input
        key={value}
        defaultValue={value}
        placeholder={placeholder}
        onBlur={(e) => e.target.value.trim() !== value && onCommit(e.target.value.trim())}
        onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
        className="h-9 w-full rounded-lg border border-white/10 bg-white/5 px-3 text-[13.5px] outline-none placeholder:text-white/30 focus:border-white/30"
      />
    </label>
  )
}
