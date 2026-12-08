/**
 * The name and bytes to send for a file the user added. A screenshot pasted
 * from the clipboard gets a readable name, and image formats the model can't
 * take directly (GIF, BMP, AVIF, SVG...) are redrawn as PNG here, where the
 * browser can decode them.
 */
export async function readable(file: File): Promise<{ name: string; data: Uint8Array }> {
  const pasted = /^image\.(png|jpe?g)$/i.test(file.name)
  const name = pasted
    ? `Screenshot ${new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })}.png`
    : file.name
  const direct = /^image\/(png|jpeg|webp|heic|heif)$/.test(file.type)
  if (!file.type.startsWith("image/") || direct) {
    return { name, data: new Uint8Array(await file.arrayBuffer()) }
  }
  const bitmap = await createImageBitmap(file)
  const canvas = document.createElement("canvas")
  canvas.width = bitmap.width
  canvas.height = bitmap.height
  canvas.getContext("2d")!.drawImage(bitmap, 0, 0)
  const blob = await new Promise<Blob>((resolve, reject) =>
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("empty"))), "image/png")
  )
  return { name: name.replace(/\.[^.]+$/, "") + ".png", data: new Uint8Array(await blob.arrayBuffer()) }
}

export const ACCEPTED_FILES =
  ".pdf,.doc,.docx,.odt,.rtf,.ppt,.pptx,.odp,.xls,.xlsx,.ods,.txt,.md,.csv,.json,.html,image/*,text/*"
