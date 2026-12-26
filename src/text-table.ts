import { Chalk } from 'chalk'
import { maxOf } from './math-utils.js'

export type TableColumn = { header: string; right?: boolean }

/** A row whose text runs from column `lead.length` to the table's right edge,
 *  word-wrapped to that width: a note too long for one column. `lead` fills
 *  the columns before it on the first line only. */
export type TableSpanRow = { lead: string[]; span: string }
export type TableRow = string[] | TableSpanRow

// Visible width, ignoring ANSI color codes, so padding stays aligned.
function vlen(s: string): number {
  // eslint-disable-next-line no-control-regex
  return s.replace(/\[[0-9;]*m/g, '').length
}

function isSpan(row: TableRow): row is TableSpanRow {
  return !Array.isArray(row)
}

/** `text` in lines of at most `width` characters, broken at spaces. A word
 *  longer than the width (a URL) keeps a line of its own, unbroken. */
export function wrapText(text: string, width: number): string[] {
  const words = text.split(/\s+/).filter(Boolean)
  if (words.length === 0) return ['']
  const lines: string[] = []
  let line = ''
  for (const word of words) {
    if (!line) line = word
    else if (vlen(line) + 1 + vlen(word) <= width) line += ` ${word}`
    else { lines.push(line); line = word }
  }
  lines.push(line)
  return lines
}

// Box-drawing table with roomy 2-space cell padding, right-aligned numeric
// columns, and optional bold rows (e.g. a Combined/total row). Color is
// auto-detected; pass color:false to force plain text.
//
// The column widths come from the headers and the ordinary rows. A span row
// wraps to the width those leave it, widened to `minSpanWidth` and to its
// longest word when narrower, so a long note never stretches the table into
// one line hundreds of columns wide.
export function renderTable(
  columns: TableColumn[],
  rows: TableRow[],
  opts: { color?: boolean; boldRows?: ReadonlySet<number>; minSpanWidth?: number } = {},
): string {
  const c = new Chalk(opts.color === false ? { level: 0 } : {})
  const bold = opts.boldRows ?? new Set<number>()
  const cellsOf = (row: TableRow): string[] => (isSpan(row) ? row.lead : row)
  const widths = columns.map((col, i) => maxOf(rows.map((r) => vlen(cellsOf(r)[i] ?? '')), vlen(col.header)))
  const gap = '  '
  const sep = gap + '│' + gap
  const spanWidth = (from: number): number =>
    widths.slice(from).reduce((sum, w) => sum + w, 0) + sep.length * (columns.length - 1 - from)
  for (const row of rows) {
    if (!isSpan(row)) continue
    const from = Math.min(row.lead.length, columns.length - 1)
    const longestWord = maxOf(row.span.split(/\s+/).map(vlen), 0)
    const wanted = Math.max(opts.minSpanWidth ?? 0, longestWord)
    const short = wanted - spanWidth(from)
    if (short > 0) widths[from] = widths[from]! + short
  }
  const pad = (s: string, w: number, right?: boolean): string => {
    const fill = ' '.repeat(Math.max(0, w - vlen(s)))
    return right ? fill + s : s + fill
  }
  const bar = (l: string, mid: string, r: string): string => l + widths.map((w) => '─'.repeat(w + 4)).join(mid) + r
  const line = (cells: string[], makeBold: boolean): string =>
    '│' + gap + columns.map((col, i) => {
      const padded = pad(cells[i] ?? '', widths[i]!, col.right)
      return makeBold ? c.bold(padded) : padded
    }).join(sep) + gap + '│'
  const spanLines = (row: TableSpanRow, makeBold: boolean): string[] => {
    const from = Math.min(row.lead.length, columns.length - 1)
    const width = spanWidth(from)
    return wrapText(row.span, width).map((text, n) => {
      const lead = columns.slice(0, from).map((col, i) => {
        const padded = pad(n === 0 ? row.lead[i] ?? '' : '', widths[i]!, col.right)
        return makeBold ? c.bold(padded) : padded
      })
      const body = makeBold ? c.bold(pad(text, width)) : pad(text, width)
      return '│' + gap + [...lead, body].join(sep) + gap + '│'
    })
  }
  return [
    bar('┌', '┬', '┐'),
    line(columns.map((col) => col.header), false),
    bar('├', '┼', '┤'),
    ...rows.flatMap((r, i) => (isSpan(r) ? spanLines(r, bold.has(i)) : [line(r, bold.has(i))])),
    bar('└', '┴', '┘'),
  ].join('\n')
}
