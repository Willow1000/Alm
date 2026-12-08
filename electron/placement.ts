import { Rect } from "./watch"

// The screen is judged in square cells this many pixels across. Anything drawn
// in a cell (text, a button, the outline of an input, part of a picture) makes
// it taken; a cell of plain background is free.
const CELL = 24
// Brightness step between neighbouring pixels that counts as something drawn.
// Low, because the hairline border of an input is faint once the capture is shrunk.
const EDGE = 5
// Stray specks do not make a cell taken.
const CELL_EDGES = 4
const MARGIN = 8
// Covering less than this is not worth a move, and a move has to gain this much.
const MIN_COVERED = 2

/** Which parts of a display have something on them, as a summed-area table of cells. */
export interface Layout {
  cols: number
  rows: number
  sums: Uint32Array
}

/**
 * Reads a BGRA capture of a display, taken without the overlay in it, into a
 * map of where its content is. `displayWidth` and `displayHeight` are the size
 * of the display in the units window positions use.
 */
export function readLayout(
  data: Buffer,
  width: number,
  height: number,
  displayWidth: number,
  displayHeight: number
): Layout {
  const cols = Math.ceil(displayWidth / CELL)
  const rows = Math.ceil(displayHeight / CELL)
  const edges = new Uint32Array(cols * rows)
  const lum = (i: number) => (data[i] + data[i + 1] * 2 + data[i + 2]) / 4
  for (let y = 0; y < height - 1; y++) {
    const row = Math.min(rows - 1, Math.floor((y * displayHeight) / height / CELL)) * cols
    for (let x = 0; x < width - 1; x++) {
      const i = (y * width + x) * 4
      const l = lum(i)
      if (Math.abs(l - lum(i + 4)) > EDGE || Math.abs(l - lum(i + width * 4)) > EDGE) {
        edges[row + Math.min(cols - 1, Math.floor((x * displayWidth) / width / CELL))]++
      }
    }
  }
  const sums = new Uint32Array((cols + 1) * (rows + 1))
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      const taken = edges[y * cols + x] >= CELL_EDGES ? 1 : 0
      sums[(y + 1) * (cols + 1) + x + 1] =
        taken + sums[y * (cols + 1) + x + 1] + sums[(y + 1) * (cols + 1) + x] - sums[y * (cols + 1) + x]
    }
  }
  return { cols, rows, sums }
}

/** How many taken cells a rectangle (in display coordinates), widened by `margin` all round, lies over. */
export function covered(layout: Layout, r: Rect, margin = MARGIN): number {
  const { cols, rows, sums } = layout
  const clamp = (v: number, max: number) => Math.min(max, Math.max(0, v))
  const x0 = clamp(Math.floor((r.x - margin) / CELL), cols)
  const y0 = clamp(Math.floor((r.y - margin) / CELL), rows)
  const x1 = clamp(Math.ceil((r.x + r.width + margin) / CELL), cols)
  const y1 = clamp(Math.ceil((r.y + r.height + margin) / CELL), rows)
  const w = cols + 1
  return sums[y1 * w + x1] - sums[y0 * w + x1] - sums[y1 * w + x0] + sums[y0 * w + x0]
}

// Content this close around the overlay counts against a spot too, at a
// quarter of the weight of content under it, so the overlay keeps a clear gap
// from questions and input fields instead of sitting flush against them.
const CLEARANCE = 48
const UNDER_WEIGHT = 4
// Widths the overlay may take, widest first. A narrower overlay fits in the
// margins beside a page's content where the full width would cover it.
export const WIDTHS = [640, 560, 480, 420]
// Room planned below the top of the overlay even while it is short, since
// answers grow it downwards over whatever is there.
const PLAN_HEIGHT = 320

function cost(layout: Layout, r: Rect, fullWidth: number): number {
  const under = covered(layout, r)
  const near = covered(layout, r, CLEARANCE) - under
  // A narrower overlay is harder to read; only worth it to clear something.
  return under * UNDER_WEIGHT + near + (fullWidth - r.width) / 160
}

/**
 * Where a window covering or crowding content should go instead: the
 * position and width inside `area` that covers and crowds the least, and of
 * those the one nearest to where it is. Null when it is fine where it is, or
 * nowhere is clearly better.
 */
export function freeSpot(
  layout: Layout,
  win: Rect,
  area: Rect
): { x: number; y: number; width: number } | null {
  const fullWidth = WIDTHS[0]
  const height = Math.min(Math.max(win.height, PLAN_HEIGHT), area.height - MARGIN * 2)
  const planned = { ...win, height }
  const now = cost(layout, planned, fullWidth)
  if (now < MIN_COVERED) return null
  const along = (from: number, room: number) => {
    const last = from + Math.max(0, room)
    const out: number[] = []
    for (let v = from; v < last; v += CELL) out.push(v)
    out.push(last)
    return out
  }
  const ys = along(area.y + MARGIN, area.height - height - MARGIN * 2)
  let best = { x: win.x, y: win.y, width: win.width, cost: now, far: 0 }
  for (const width of WIDTHS) {
    const xs = along(area.x + MARGIN, area.width - width - MARGIN * 2)
    for (const y of ys) {
      for (const x of xs) {
        const c = cost(layout, { x, y, width, height }, fullWidth)
        if (c > best.cost) continue
        const far = (x - win.x) ** 2 + (y - win.y) ** 2
        if (c < best.cost || far < best.far) best = { x, y, width, cost: c, far }
      }
    }
  }
  return now - best.cost >= Math.max(MIN_COVERED, now * 0.25)
    ? { x: best.x, y: best.y, width: best.width }
    : null
}
