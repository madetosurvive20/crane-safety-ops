/**
 * Rows to CSV, for handing records to someone outside the platform.
 *
 * Columns are every key any row has, in the order first seen, so a table that
 * gained a column part-way through a period exports it for every row. A value
 * that is itself a list or an object is written as JSON in one cell. Quoting
 * follows RFC 4180, and lines end in CRLF.
 */
export function rowsToCsv(rows: Record<string, unknown>[]): string {
  const columns: string[] = []
  for (const row of rows) for (const key of Object.keys(row)) if (!columns.includes(key)) columns.push(key)
  const lines = [columns.join(','), ...rows.map((row) => columns.map((c) => csvCell(row[c])).join(','))]
  return `${lines.join('\r\n')}\r\n`
}

export function csvCell(value: unknown): string {
  if (value === null || value === undefined) return ''
  const text = typeof value === 'object' ? JSON.stringify(value) : String(value)
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
}
