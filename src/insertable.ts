export interface Part {
  /** What the part answers, or the code's language; empty for a whole answer. */
  label: string
  text: string
}

/** Markdown as it should read in a plain text field. */
export function plainText(markdown: string): string {
  return markdown
    .split(/(```[\s\S]*?(?:```|$))/)
    .map((piece) =>
      piece.startsWith("```")
        ? piece.replace(/^```[^\n]*\n?/, "").replace(/\n?```$/, "")
        : piece
            .replace(/^#{1,6}\s+/gm, "")
            .replace(/^>\s?/gm, "")
            .replace(/^(\s*)[*+]\s+/gm, "$1- ")
            .replace(/\[([^\]]+)\]\([^)\s]+\)/g, "$1")
            .replace(/(\*\*|__)(?=\S)(.+?)\1/g, "$2")
            .replace(/(^|[\s(])\*(?=\S)([^*\n]+?)\*(?=[\s).,;:!?]|$)/gm, "$1$2")
            .replace(/`([^`\n]+)`/g, "$1")
    )
    .join("")
    .trim()
}

/** Splits at headings (one per question answered), ignoring # lines in code. */
function sections(markdown: string): { label: string; body: string }[] {
  const out = [{ label: "", body: "" }]
  let code = false
  for (const line of markdown.split("\n")) {
    if (/^\s*```/.test(line)) code = !code
    const heading = code ? null : /^#{1,6}\s+(.+)$/.exec(line)
    if (heading) out.push({ label: plainText(heading[1]), body: "" })
    else out[out.length - 1].body += `${line}\n`
  }
  return out.filter((s) => s.body.trim())
}

/**
 * What can be inserted from an answer: the body under each heading, or, where
 * it contains code, just the code without the explanation around it.
 */
export function insertable(markdown: string): Part[] {
  return sections(markdown).flatMap(({ label, body }) => {
    const blocks = [...body.matchAll(/```([^\n]*)\n([\s\S]*?)```/g)]
    if (!blocks.length) return [{ label, text: plainText(body) }]
    return blocks.map((b) => ({ label: label || b[1].trim() || "code", text: b[2].replace(/\n$/, "") }))
  }).filter((p) => p.text)
}
