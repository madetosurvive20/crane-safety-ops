import { PdfDoc, type PdfFont, ellipsize, wrapText } from './pdf.ts'

/**
 * A multi-page document written from the top down: a heading on the first
 * page, a short running head on the rest, a page number, and a line at the
 * foot of every page. Text that does not fit moves to the next page whole.
 *
 * A paragraph is never cut short: it wraps onto as many lines, and pages, as
 * it needs. Only a one-line label, value or title that is too wide for its
 * place is shortened, and then with an ellipsis so the cut shows. Anything
 * that must be read in full belongs in a paragraph.
 */
export class Sheet {
  readonly pdf: PdfDoc
  readonly left: number
  readonly right: number
  y: number
  private page = 1
  private pageHeight: number

  constructor(
    private head: string,
    private sub: string,
    private foot: string,
    size: { width?: number; height?: number; margin?: number } = {},
  ) {
    this.pdf = new PdfDoc({ width: size.width ?? 612, height: size.height ?? 792 })
    this.pageHeight = this.pdf.height
    this.left = size.margin ?? 48
    this.right = this.pdf.width - this.left
    this.y = this.left
    this.masthead(true)
  }

  private masthead(first: boolean): void {
    const { pdf, left, right } = this
    if (first) {
      pdf.text(this.head, left, this.y, { size: 15, font: 'bold' })
      this.y += 19
      for (const line of wrapText(this.sub, right - left, 9.5)) {
        pdf.text(line, left, this.y, { size: 9.5, gray: 0.35 })
        this.y += 12
      }
    } else {
      pdf.text(ellipsize(`${this.head} · ${this.sub}`, right - left - 50, 8), left, this.y, { size: 8, gray: 0.45 })
      this.y += 11
    }
    pdf.text(`Page ${this.page}`, right - 40, left, { size: 8, gray: 0.5 })
    this.y += 4
    pdf.line(left, this.y, right, this.y, { width: first ? 1 : 0.5, gray: 0.3 })
    this.y += first ? 16 : 12
    pdf.text(ellipsize(this.foot, right - left, 6.5), left, this.pageHeight - left + 10, { size: 6.5, gray: 0.5 })
  }

  /** Makes sure there is room for `height` more points, starting a new page if there is not. */
  need(height: number): void {
    if (this.y + height <= this.pageHeight - this.left - 6) return
    this.pdf.addPage()
    this.page++
    this.y = this.left
    this.masthead(false)
  }

  section(title: string, note?: string): void {
    this.need(40)
    this.y += 4
    this.pdf.rect(this.left, this.y - 3, this.right - this.left, 15, { gray: 0.9 })
    this.pdf.text(title.toUpperCase(), this.left + 6, this.y, { size: 8, font: 'bold', gray: 0.2 })
    this.y += 19
    if (note) this.para(note, { size: 8, gray: 0.4 })
  }

  para(text: string, o: { size?: number; font?: PdfFont; gray?: number; indent?: number; gap?: number } = {}): void {
    const size = o.size ?? 9.5
    const x = this.left + (o.indent ?? 0)
    for (const line of wrapText(text, this.right - x, size, o.font ?? 'regular')) {
      this.need(size + 4)
      this.pdf.text(line, x, this.y, { size, font: o.font, gray: o.gray })
      this.y += size + 3
    }
    this.y += o.gap ?? 2
  }

  /** Labelled values, two to a row. */
  pairs(pairs: [label: string, value: string][]): void {
    const half = (this.right - this.left) / 2
    for (let i = 0; i < pairs.length; i += 2) {
      this.need(26)
      for (const [j, pair] of [pairs[i], pairs[i + 1]].entries()) {
        if (!pair) continue
        const x = this.left + j * half
        this.pdf.text(pair[0].toUpperCase(), x, this.y, { size: 7, font: 'bold', gray: 0.5 })
        this.pdf.text(ellipsize(pair[1] || '—', half - 12, 10), x, this.y + 10, { size: 10 })
      }
      this.y += 26
    }
  }

  /** One entry: a bold line, its body, and a smaller line saying who wrote it or as of when. */
  entry(title: string, body: string[], attribution: string): void {
    this.need(34)
    this.pdf.text(ellipsize(title, this.right - this.left, 10, 'bold'), this.left, this.y, { size: 10, font: 'bold' })
    this.y += 14
    for (const line of body.filter(Boolean)) this.para(line, { size: 9, indent: 10, gap: 0 })
    this.para(attribution, { size: 7.5, gray: 0.45, indent: 10, gap: 6 })
    this.pdf.line(this.left, this.y - 3, this.right, this.y - 3, { width: 0.3, gray: 0.85 })
    this.y += 3
  }

  /** A statement to be signed, with a ruled line for each field. The statement and the lines stay on one page. */
  signatureBlock(statement: string[], fields: string[]): void {
    const { left, right } = this
    const lines = statement.reduce((n, l) => n + wrapText(l, right - left, 9.5).length, 0)
    this.need(14 + lines * 12.5 + statement.length + 48)
    this.y += 6
    this.pdf.rect(left, this.y - 4, right - left, 2, { gray: 0.3 })
    this.y += 8
    for (const l of statement) this.para(l, { size: 9.5, gap: 1 })
    this.need(48)
    this.y += 22
    const width = (right - left - (fields.length - 1) * 14) / fields.length
    fields.forEach((field, i) => {
      const x = left + i * (width + 14)
      this.pdf.line(x, this.y, x + width, this.y, { width: 0.6, gray: 0.35 })
      this.pdf.text(field.toUpperCase(), x, this.y + 4, { size: 7, font: 'bold', gray: 0.5 })
    })
    this.y += 22
  }

  toBytes(): Uint8Array {
    return this.pdf.toBytes()
  }
}
