import { nativeImage } from "electron"
import mammoth from "mammoth"
import { execFile } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Config, ModeFile } from "./config"
import { streamChat } from "./llm"

// pdf-parse's package entry runs a self-test when loaded outside a test
// runner, so the library file is required directly.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const pdfParse: (data: Buffer) => Promise<{ text: string }> = require("pdf-parse/lib/pdf-parse.js")

const MAX_BYTES = 20 * 1024 * 1024
const MAX_TEXT_CHARS = 200000
// Longer material is boiled down once, so every live request stays small and fast.
const CONDENSE_ABOVE_CHARS = 6000
// A PDF with this little text per page is a scan and needs reading as an image.
const SCANNED_BELOW_CHARS = 200

const TEXT_LIKE = /\.(txt|md|markdown|csv|tsv|json|ya?ml|html?|xml|log|rtf|tex|py|js|ts|tsx|java|go|rb|sql|c|cpp|h|cs|rs|kt|swift)$/i
// Image formats the model reads as they are.
const IMAGE_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".heic": "image/heic",
  ".heif": "image/heif"
}
// Image formats that are re-encoded as PNG first.
const CONVERTED_IMAGES = /^\.(gif|bmp|tiff?|ico)$/
// Office formats, turned into a PDF by LibreOffice and then read like any PDF.
const OFFICE = /^\.(doc|rtf|odt|ppt|pptx|pps|ppsx|odp|xls|xlsx|ods|pages|key|numbers)$/

/** Converts an office document to PDF with LibreOffice, if it is installed. */
function officeToPdf(name: string, data: Buffer): Promise<Buffer> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cluely-doc-"))
  const input = path.join(dir, `input${path.extname(name).toLowerCase()}`)
  fs.writeFileSync(input, data)
  return new Promise<Buffer>((resolve, reject) => {
    execFile(
      "soffice",
      ["--headless", "--convert-to", "pdf", "--outdir", dir, input],
      { timeout: 90000 },
      (err) => {
        try {
          const output = path.join(dir, "input.pdf")
          if (fs.existsSync(output)) return resolve(fs.readFileSync(output))
          const missing = (err as NodeJS.ErrnoException | null)?.code === "ENOENT"
          reject(
            new Error(
              missing
                ? `Reading ${path.extname(name)} files needs LibreOffice. Install it, or save the document as PDF and add that.`
                : `Couldn't convert ${name}. Save it as PDF and add that instead.`
            )
          )
        } finally {
          fs.rmSync(dir, { recursive: true, force: true })
        }
      }
    )
  })
}

const NOTHING = "<no text>"

const tidy = (text: string) =>
  text
    .replace(/\r/g, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
    .slice(0, MAX_TEXT_CHARS)

/** Has the model read a document it can see but the libraries could not parse. */
async function readWithModel(cfg: Config, mimeType: string, data: Buffer): Promise<string> {
  if (cfg.provider !== "gemini" || !cfg.geminiApiKey) {
    throw new Error("Reading scans and images needs a Gemini API key.")
  }
  const reading = streamChat(
    cfg,
    "You transcribe documents exactly. Output only the document's text, in reading order, " +
      "keeping headings, lists and tables as plain text. Do not summarise or comment.",
    [
      {
        role: "user",
        text:
          "Transcribe all the text in this document. If it is a screenshot, transcribe only " +
          "the main content it shows (a job posting, an email, a document). Leave out " +
          "everything around it: browser tabs and toolbars, site navigation and sign-in " +
          "links, sidebars of unrelated items such as similar jobs, cookie notices and " +
          `adverts. If there is no readable text at all, reply with exactly ${NOTHING}.`,
        attachment: { mimeType, data: data.toString("base64") }
      }
    ],
    () => {},
    AbortSignal.timeout(120000)
  )
  const text = await reading
  return text.includes(NOTHING) ? "" : text
}

async function extract(cfg: Config, name: string, data: Buffer): Promise<string> {
  if (data.length > MAX_BYTES) throw new Error("That file is larger than 20 MB.")
  let ext = path.extname(name).toLowerCase()

  if (OFFICE.test(ext)) {
    data = await officeToPdf(name, data)
    ext = ".pdf"
  }
  if (CONVERTED_IMAGES.test(ext)) {
    const image = nativeImage.createFromBuffer(data)
    if (image.isEmpty()) {
      throw new Error(`Couldn't open ${name} as an image. Save it as PNG or JPG and add that.`)
    }
    return readWithModel(cfg, "image/png", image.toPNG())
  }

  if (ext === ".pdf") {
    let text = ""
    try {
      text = (await pdfParse(data)).text
    } catch {
      // Unusual or damaged PDFs fall through to being read as an image.
    }
    if (tidy(text).length >= SCANNED_BELOW_CHARS) return text
    return readWithModel(cfg, "application/pdf", data)
  }
  if (ext === ".docx") return (await mammoth.extractRawText({ buffer: data })).value
  if (IMAGE_TYPES[ext]) return readWithModel(cfg, IMAGE_TYPES[ext], data)
  if (TEXT_LIKE.test(name) || !data.subarray(0, 4000).includes(0)) return data.toString("utf8")
  throw new Error(
    `Can't read ${ext || "this kind of"} files. Use a PDF, an office document, a text file or an image.`
  )
}

/**
 * A dense fact sheet of a long document. Sent with live requests in place of
 * the full text, which is kept alongside it.
 */
async function condense(cfg: Config, name: string, text: string): Promise<string | undefined> {
  if (text.length <= CONDENSE_ABOVE_CHARS) return undefined
  try {
    const brief = await streamChat(
      cfg,
      "You prepare reference notes for someone to rely on during a live interview or call. " +
        "You never drop a concrete fact and never add one.",
      [
        {
          role: "user",
          text:
            `Condense the document "${name}" into a dense fact sheet of at most 700 words. ` +
            "Keep every concrete detail that could be asked about or quoted: names, employers, " +
            "job titles, dates, durations, technologies, projects and what was achieved in " +
            "them, numbers and metrics, qualifications, requirements and responsibilities, " +
            "prices and terms. Use short headed bullet lists. No introduction or commentary.\n\n" +
            text.slice(0, 120000)
        }
      ],
      () => {},
      AbortSignal.timeout(120000)
    )
    return brief.trim() || undefined
  } catch {
    // Without a brief the start of the full text is used instead.
    return undefined
  }
}

export async function materialFromFile(cfg: Config, name: string, data: Buffer): Promise<ModeFile> {
  const text = tidy(await extract(cfg, name, data))
  if (!text) throw new Error(`No text could be read from ${name}. It looks blank or unreadable.`)
  return { name, text, brief: await condense(cfg, name, text), kind: "file" }
}

export async function materialFromText(cfg: Config, name: string, raw: string): Promise<ModeFile> {
  const text = tidy(raw)
  if (!text) throw new Error("There is nothing to add.")
  return { name: name.trim() || "Pasted notes", text, brief: await condense(cfg, name, text), kind: "note" }
}

const decodeEntities = (s: string) =>
  s
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#(\d+);/g, (_m, n) => String.fromCodePoint(Number(n)))

/** Fetches a web page (a job posting, a company page) and keeps its readable text. */
export async function materialFromLink(cfg: Config, link: string): Promise<ModeFile> {
  let url: URL
  try {
    url = new URL(/^https?:\/\//i.test(link.trim()) ? link.trim() : `https://${link.trim()}`)
  } catch {
    throw new Error("That doesn't look like a web address.")
  }
  const res = await fetch(url, {
    headers: { "user-agent": "Mozilla/5.0 (X11; Linux x86_64) Cluely", accept: "text/html,*/*" },
    signal: AbortSignal.timeout(20000)
  })
  if (!res.ok) throw new Error(`The page answered ${res.status} ${res.statusText}.`)
  const type = res.headers.get("content-type") || ""
  const body = Buffer.from(await res.arrayBuffer())
  if (type.includes("pdf")) {
    return { ...(await materialFromFile(cfg, `${url.hostname}.pdf`, body)), name: url.href, kind: "link" }
  }
  const html = body.toString("utf8")
  const title = decodeEntities(html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || "").trim()
  const text = tidy(
    decodeEntities(
      html
        .replace(/<(script|style|noscript|svg|head|nav|footer)[\s\S]*?<\/\1>/gi, " ")
        .replace(/<(br|\/p|\/div|\/li|\/h\d|\/tr)[^>]*>/gi, "\n")
        .replace(/<[^>]+>/g, " ")
    )
      .replace(/[ \t]{2,}/g, " ")
      .replace(/\n[ \t]+/g, "\n")
  )
  if (text.length < 200) {
    throw new Error(
      "Couldn't read much from that page; it may need a sign-in or load its content with scripts. Paste the text instead."
    )
  }
  const name = title ? `${title} (${url.hostname})` : url.href
  return { name, text, brief: await condense(cfg, name, text), kind: "link" }
}
