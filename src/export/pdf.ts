/**
 * Two small PDF writers with no dependencies.
 *
 * textPdf: one font, plain lines, automatic wrapping and page breaks. Enough
 * for reports and equivalent forms.
 *
 * PdfDoc: text, rules, boxes and one-bit pictures placed by the caller, for a
 * document whose layout matters, such as a signed record.
 *
 * Both store text uncompressed so a test or an auditor can read it straight
 * out of the file (pdfText).
 */
const PAGE = { width: 612, height: 792, margin: 54, size: 10, leading: 13 }
const MAX_CHARS = 96
const LINES_PER_PAGE = Math.floor((PAGE.height - 2 * PAGE.margin) / PAGE.leading)

const latin1 = (s: string) => s.replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[–—]/g, '-').replace(/[^\x20-\x7e\xa0-\xff]/g, '?')
const escape = (s: string) => s.replace(/[\\()]/g, (c) => `\\${c}`)

function wrap(line: string): string[] {
  if (line.length <= MAX_CHARS) return [line]
  const out: string[] = []
  let current = ''
  for (const word of line.split(' ')) {
    if ((current + ' ' + word).trim().length > MAX_CHARS) {
      out.push(current)
      current = `    ${word}`
    } else current = current ? `${current} ${word}` : word
  }
  if (current) out.push(current)
  return out
}

/** `pages` is a list of pages, each a list of lines. A line starting with "# " is a heading. */
export function textPdf(pages: string[][]): Uint8Array {
  const laidOut: string[][] = []
  for (const page of pages) {
    const lines = page.flatMap((l) => wrap(latin1(l)))
    for (let i = 0; i < Math.max(lines.length, 1); i += LINES_PER_PAGE) laidOut.push(lines.slice(i, i + LINES_PER_PAGE))
  }
  const objects: string[] = []
  const add = (body: string) => objects.push(body)
  add('<< /Type /Catalog /Pages 2 0 R >>')
  const kids = laidOut.map((_, i) => `${5 + i * 2} 0 R`).join(' ')
  add(`<< /Type /Pages /Kids [${kids}] /Count ${laidOut.length} >>`)
  add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>')
  add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>')
  for (const lines of laidOut) {
    const ops = ['BT', `${PAGE.leading} TL`, `${PAGE.margin} ${PAGE.height - PAGE.margin} Td`]
    for (const line of lines) {
      const heading = line.startsWith('# ')
      ops.push(`/${heading ? 'F2' : 'F1'} ${heading ? PAGE.size + 2 : PAGE.size} Tf`, `(${escape(heading ? line.slice(2) : line)}) Tj`, 'T*')
    }
    ops.push('ET')
    const stream = ops.join('\n')
    const contentId = objects.length + 2
    add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE.width} ${PAGE.height}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${contentId} 0 R >>`)
    add(`<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}\nendstream`)
  }
  let out = '%PDF-1.4\n'
  const offsets: number[] = []
  objects.forEach((body, i) => {
    offsets.push(Buffer.byteLength(out, 'latin1'))
    out += `${i + 1} 0 obj\n${body}\nendobj\n`
  })
  const xref = Buffer.byteLength(out, 'latin1')
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return new Uint8Array(Buffer.from(out, 'latin1'))
}

/** The text of a PDF made by textPdf or PdfDoc, one line per piece of text, pages separated by a form feed. */
export function pdfText(pdf: Uint8Array): string {
  const raw = Buffer.from(pdf).toString('latin1')
  const pages: string[] = []
  // Each stream is read by its stated length, so the bytes of a picture are never mistaken for text.
  const head = /<<([^<>]*)\/Length (\d+)([^<>]*)>>\nstream\n/g
  let found: RegExpExecArray | null
  while ((found = head.exec(raw))) {
    const body = raw.slice(head.lastIndex, head.lastIndex + Number(found[2]))
    head.lastIndex += Number(found[2])
    if (/\/Subtype \/Image/.test(`${found[1]}${found[3]}`)) continue
    pages.push([...body.matchAll(/\(((?:\\.|[^\\)])*)\) Tj/g)].map((t) => t[1]!.replace(/\\([\\()])/g, '$1')).join('\n'))
  }
  return pages.join('\f')
}

// ── A document laid out by the caller ────────────────────────────────────────

export type PdfFont = 'regular' | 'bold' | 'mono'

/**
 * Advance widths of the printable ASCII characters (space to tilde) in
 * Helvetica and Helvetica-Bold, in thousandths of the type size, from the
 * fonts' published metrics. Courier is 600 for every character.
 */
const HELVETICA = [
  278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278,
  556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556,
  1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778,
  667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556,
  333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556,
  556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584,
]
const HELVETICA_BOLD = [
  278, 333, 474, 556, 556, 889, 722, 238, 333, 333, 389, 584, 278, 333, 278, 278,
  556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 333, 333, 584, 584, 584, 611,
  975, 722, 722, 722, 722, 667, 611, 778, 722, 278, 556, 722, 611, 833, 722, 778,
  667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 333, 278, 333, 584, 556,
  333, 556, 611, 556, 611, 556, 333, 611, 611, 278, 278, 556, 278, 889, 611, 611,
  611, 611, 389, 556, 333, 611, 556, 778, 556, 556, 500, 389, 280, 389, 584,
]

/** How wide `text` sets, in points, at `size`. */
export function textWidth(text: string, size: number, font: PdfFont = 'regular'): number {
  if (font === 'mono') return text.length * 0.6 * size
  const table = font === 'bold' ? HELVETICA_BOLD : HELVETICA
  let units = 0
  for (const ch of text) units += table[ch.charCodeAt(0) - 32] ?? 556
  return (units / 1000) * size
}

/** `text`, cut short with an ellipsis if it would be wider than `max` points. */
export function ellipsize(text: string, max: number, size: number, font: PdfFont = 'regular'): string {
  if (textWidth(text, size, font) <= max) return text
  let out = text
  while (out.length > 1 && textWidth(`${out}…`, size, font) > max) out = out.slice(0, -1)
  return `${out}…`
}

/** `text` broken into lines no wider than `max` points. A line break in the text starts a new line. */
export function wrapText(text: string, max: number, size: number, font: PdfFont = 'regular'): string[] {
  const lines: string[] = []
  for (const paragraph of text.split('\n')) {
    let line = ''
    for (const word of paragraph.split(/\s+/).filter(Boolean)) {
      const longer = line ? `${line} ${word}` : word
      if (textWidth(longer, size, font) <= max) {
        line = longer
        continue
      }
      if (line) lines.push(line)
      line = textWidth(word, size, font) <= max ? word : ellipsize(word, max, size, font)
    }
    lines.push(line)
  }
  return lines
}

/** A picture in black and white, one bit a pixel: rows packed from the left, each padded to a whole byte; a 0 bit is ink. */
export interface Bitmap {
  width: number
  height: number
  bytes: Uint8Array
}

const STAND_INS: Record<string, string> = { '…': '...', '—': '-', '–': '-', '’': "'", '‘': "'", '“': '"', '”': '"', '•': '-', '→': '->' }

/** Text as the file carries it: what the typeface lacks is replaced, and the three characters PDF reserves are escaped. */
function pdfString(text: string): string {
  let out = ''
  for (const ch of text) {
    for (const c of STAND_INS[ch] ?? ch) out += c === '(' || c === ')' || c === '\\' ? `\\${c}` : c.charCodeAt(0) > 255 ? '?' : c
  }
  return out
}

const FONT_NAME: Record<PdfFont, string> = { regular: 'F1', bold: 'F2', mono: 'F3' }

/**
 * A PDF drawn mark by mark. Positions are in points from the top left corner
 * of the page, y growing downward. Greys run from 0 (black) to 1 (white).
 */
export class PdfDoc {
  readonly width: number
  readonly height: number
  private pages: string[][] = [[]]
  private images: Bitmap[] = []

  constructor(size: { width?: number; height?: number } = {}) {
    this.width = size.width ?? 612
    this.height = size.height ?? 792
  }

  get pageCount(): number {
    return this.pages.length
  }

  addPage(): void {
    this.pages.push([])
  }

  private put(mark: string): void {
    this.pages[this.pages.length - 1]!.push(mark)
  }

  private fromBottom(y: number): string {
    return (this.height - y).toFixed(2)
  }

  text(value: string, x: number, y: number, o: { size?: number; font?: PdfFont; gray?: number } = {}): void {
    const size = o.size ?? 9
    this.put(`BT ${(o.gray ?? 0).toFixed(2)} g /${FONT_NAME[o.font ?? 'regular']} ${size} Tf 1 0 0 1 ${x.toFixed(2)} ${this.fromBottom(y + size * 0.8)} Tm (${pdfString(value)}) Tj ET`)
  }

  line(x1: number, y1: number, x2: number, y2: number, o: { width?: number; gray?: number } = {}): void {
    this.put(`${(o.gray ?? 0.7).toFixed(2)} G ${o.width ?? 0.5} w ${x1.toFixed(2)} ${this.fromBottom(y1)} m ${x2.toFixed(2)} ${this.fromBottom(y2)} l S`)
  }

  rect(x: number, y: number, w: number, h: number, o: { gray?: number } = {}): void {
    this.put(`${(o.gray ?? 0.92).toFixed(2)} g ${x.toFixed(2)} ${this.fromBottom(y + h)} ${w.toFixed(2)} ${h.toFixed(2)} re f`)
  }

  /** A one-bit picture, such as a signature, drawn `w` by `h` points. */
  image(bitmap: Bitmap, x: number, y: number, w: number, h: number): void {
    this.images.push(bitmap)
    this.put(`q ${w.toFixed(2)} 0 0 ${h.toFixed(2)} ${x.toFixed(2)} ${this.fromBottom(y + h)} cm /Im${this.images.length} Do Q`)
  }

  toBytes(): Uint8Array {
    const objects: string[] = ['', '']
    const add = (body: string) => objects.push(body)
    add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>')
    add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>')
    add('<< /Type /Font /Subtype /Type1 /BaseFont /Courier /Encoding /WinAnsiEncoding >>')
    const imageIds = this.images.map((bitmap) =>
      add(
        `<< /Type /XObject /Subtype /Image /Width ${bitmap.width} /Height ${bitmap.height} /ColorSpace /DeviceGray /BitsPerComponent 1 /Length ${bitmap.bytes.length} >>\nstream\n${Buffer.from(bitmap.bytes).toString('latin1')}\nendstream`,
      ),
    )
    const pictures = imageIds.length ? ` /XObject << ${imageIds.map((id, i) => `/Im${i + 1} ${id} 0 R`).join(' ')} >>` : ''
    const pageIds = this.pages.map((marks) => {
      const stream = marks.join('\n')
      const contentId = add(`<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}\nendstream`)
      return add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${this.width} ${this.height}] /Resources << /Font << /F1 3 0 R /F2 4 0 R /F3 5 0 R >>${pictures} >> /Contents ${contentId} 0 R >>`)
    })
    objects[0] = '<< /Type /Catalog /Pages 2 0 R >>'
    objects[1] = `<< /Type /Pages /Count ${pageIds.length} /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] >>`

    let out = '%PDF-1.4\n'
    const offsets: number[] = []
    objects.forEach((body, i) => {
      offsets.push(out.length)
      out += `${i + 1} 0 obj\n${body}\nendobj\n`
    })
    const xref = out.length
    out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`
    out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
    return new Uint8Array(Buffer.from(out, 'latin1'))
  }
}
