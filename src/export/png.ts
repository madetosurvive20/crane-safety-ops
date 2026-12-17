import { deflateSync, inflateSync } from 'node:zlib'
import type { Bitmap } from './pdf.ts'

/**
 * Reading and writing PNG pictures, without a library.
 *
 * A signature drawn on a screen is stored as a PNG. To print it, the PNG has
 * to be read back into pixels and turned into the one-bit picture the PDF
 * writer draws. Everything a stored PNG could be wrong in is checked here, and
 * a picture that cannot be read is refused with the reason, so the caller can
 * say so on the document instead of printing an empty box.
 */

export class ImageError extends Error {}

/** A picture as pixels: four bytes each, red, green, blue and opacity, row by row from the top. */
export interface Raster {
  width: number
  height: number
  rgba: Uint8Array
}

const SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10]
/** More pixels than any signature pad produces. A stored picture above this is refused rather than unpacked. */
const MAX_PIXELS = 4_000_000

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff
  for (const b of bytes) c = CRC_TABLE[(c ^ b) & 0xff]! ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }
const DEPTHS: Record<number, number[]> = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] }

export function decodePng(file: Uint8Array): Raster {
  const data = Buffer.from(file.buffer, file.byteOffset, file.byteLength)
  if (data.length < 8 || SIGNATURE.some((b, i) => data[i] !== b)) throw new ImageError('it is not a PNG picture')
  let header: { width: number; height: number; depth: number; type: number } | undefined
  let palette: Buffer | undefined
  let transparency: Buffer | undefined
  const packed: Buffer[] = []
  let ended = false
  for (let at = 8; at < data.length && !ended; ) {
    if (at + 12 > data.length) throw new ImageError('the picture is cut short')
    const length = data.readUInt32BE(at)
    const end = at + 12 + length
    if (end > data.length) throw new ImageError('the picture is cut short')
    const type = data.toString('latin1', at + 4, at + 8)
    const body = data.subarray(at + 8, at + 8 + length)
    if (crc32(data.subarray(at + 4, at + 8 + length)) !== data.readUInt32BE(at + 8 + length)) throw new ImageError('the picture is damaged (a checksum does not match)')
    if (type === 'IHDR') {
      if (length !== 13) throw new ImageError('the picture has a malformed header')
      header = { width: body.readUInt32BE(0), height: body.readUInt32BE(4), depth: body[8]!, type: body[9]! }
      if (body[10] !== 0 || body[11] !== 0) throw new ImageError('the picture uses a compression or filter method PNG does not define')
      if (body[12] !== 0) throw new ImageError('the picture is interlaced, which is not supported')
    } else if (type === 'PLTE') palette = body
    else if (type === 'tRNS') transparency = body
    else if (type === 'IDAT') packed.push(body)
    else if (type === 'IEND') ended = true
    at = end
  }
  if (!header) throw new ImageError('the picture has no header')
  if (!ended) throw new ImageError('the picture is cut short')
  const { width, height, depth, type } = header
  if (!DEPTHS[type]?.includes(depth)) throw new ImageError(`the picture has a colour type and depth PNG does not allow (${type}, ${depth})`)
  if (width === 0 || height === 0) throw new ImageError('the picture has no size')
  if (width * height > MAX_PIXELS) throw new ImageError(`the picture is ${width} by ${height}, larger than a signature`)
  if (type === 3 && !palette) throw new ImageError('the picture has no palette')

  const channels = CHANNELS[type]!
  const rowBytes = Math.ceil((width * channels * depth) / 8)
  const step = Math.max(1, (channels * depth) / 8)
  let raw: Buffer
  try {
    // The exact size is known, so a picture built to unpack into something enormous is stopped here.
    raw = inflateSync(Buffer.concat(packed), { maxOutputLength: height * (rowBytes + 1) })
  } catch {
    throw new ImageError('the picture is damaged (its data does not unpack)')
  }
  if (raw.length !== height * (rowBytes + 1)) throw new ImageError('the picture is damaged (its data is the wrong length)')

  // Undo the per-row filters, in place.
  const pixels = Buffer.alloc(height * rowBytes)
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (rowBytes + 1)]!
    if (filter > 4) throw new ImageError('the picture is damaged (an unknown row filter)')
    const row = y * rowBytes
    for (let x = 0; x < rowBytes; x++) {
      const left = x >= step ? pixels[row + x - step]! : 0
      const up = y > 0 ? pixels[row - rowBytes + x]! : 0
      const upLeft = y > 0 && x >= step ? pixels[row - rowBytes + x - step]! : 0
      let predicted = 0
      if (filter === 1) predicted = left
      else if (filter === 2) predicted = up
      else if (filter === 3) predicted = (left + up) >> 1
      else if (filter === 4) {
        const p = left + up - upLeft
        const [a, b, c] = [Math.abs(p - left), Math.abs(p - up), Math.abs(p - upLeft)]
        predicted = a <= b && a <= c ? left : b <= c ? up : upLeft
      }
      pixels[row + x] = (raw[y * (rowBytes + 1) + 1 + x]! + predicted) & 0xff
    }
  }

  /** The value of one sample as stored, before scaling. */
  const sample = (y: number, index: number): number => {
    const row = y * rowBytes
    if (depth === 8) return pixels[row + index]!
    if (depth === 16) return pixels.readUInt16BE(row + index * 2)
    const bit = index * depth
    return (pixels[row + (bit >> 3)]! >> (8 - depth - (bit & 7))) & ((1 << depth) - 1)
  }
  const to8 = (v: number) => (depth === 16 ? v >> 8 : depth === 8 ? v : Math.round((v * 255) / ((1 << depth) - 1)))
  const rgba = new Uint8Array(width * height * 4)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4
      let [r, g, b, a] = [0, 0, 0, 255]
      if (type === 3) {
        const i = sample(y, x)
        if (i * 3 + 2 >= palette!.length) throw new ImageError('the picture is damaged (a colour is not in its palette)')
        ;[r, g, b] = [palette![i * 3]!, palette![i * 3 + 1]!, palette![i * 3 + 2]!]
        a = transparency && i < transparency.length ? transparency[i]! : 255
      } else if (type === 0 || type === 4) {
        const v = sample(y, x * channels)
        r = g = b = to8(v)
        if (type === 4) a = to8(sample(y, x * channels + 1))
        else if (transparency && transparency.length >= 2 && transparency.readUInt16BE(0) === v) a = 0
      } else {
        const [rv, gv, bv] = [sample(y, x * channels), sample(y, x * channels + 1), sample(y, x * channels + 2)]
        ;[r, g, b] = [to8(rv), to8(gv), to8(bv)]
        if (type === 6) a = to8(sample(y, x * channels + 3))
        else if (transparency && transparency.length >= 6 && transparency.readUInt16BE(0) === rv && transparency.readUInt16BE(2) === gv && transparency.readUInt16BE(4) === bv) a = 0
      }
      rgba[o] = r
      rgba[o + 1] = g
      rgba[o + 2] = b
      rgba[o + 3] = a
    }
  }
  return { width, height, rgba }
}

/** Writes pixels as a PNG (eight bits a channel, with opacity). */
export function encodePng(raster: Raster): Uint8Array {
  const { width, height, rgba } = raster
  const raw = Buffer.alloc(height * (width * 4 + 1))
  for (let y = 0; y < height; y++) Buffer.from(rgba.buffer, rgba.byteOffset + y * width * 4, width * 4).copy(raw, y * (width * 4 + 1) + 1)
  const chunk = (type: string, body: Buffer) => {
    const out = Buffer.alloc(body.length + 12)
    out.writeUInt32BE(body.length, 0)
    out.write(type, 4, 'latin1')
    body.copy(out, 8)
    out.writeUInt32BE(crc32(out.subarray(4, 8 + body.length)), 8 + body.length)
    return out
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header.set([8, 6, 0, 0, 0], 8)
  return new Uint8Array(Buffer.concat([Buffer.from(SIGNATURE), chunk('IHDR', header), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]))
}

/**
 * Ink on white, one bit a pixel. The picture is laid over white, and a pixel
 * is ink where what shows is darker than a light grey (a brightness under 200
 * of 255). Everything else prints as paper.
 */
export function toBitmap(raster: Raster): Bitmap {
  const { width, height, rgba } = raster
  const rowBytes = Math.ceil(width / 8)
  const bytes = new Uint8Array(rowBytes * height).fill(0xff)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4
      const opacity = rgba[i + 3]! / 255
      const over = (c: number) => Math.round(c * opacity + 255 * (1 - opacity))
      if (over(rgba[i]!) * 0.299 + over(rgba[i + 1]!) * 0.587 + over(rgba[i + 2]!) * 0.114 < 200) bytes[y * rowBytes + (x >> 3)]! &= ~(0x80 >> (x & 7))
    }
  }
  return { width, height, bytes }
}

/** How many pixels of a one-bit picture are ink. A signature with none is a blank box. */
export function inkPixels(bitmap: Bitmap): number {
  let ink = 0
  const rowBytes = Math.ceil(bitmap.width / 8)
  for (let y = 0; y < bitmap.height; y++) for (let x = 0; x < bitmap.width; x++) if (!(bitmap.bytes[y * rowBytes + (x >> 3)]! & (0x80 >> (x & 7)))) ink++
  return ink
}

const DATA_URL = /^data:image\/png;base64,([A-Za-z0-9+/=\s]+)$/

/** A PNG stored as a data URL ("data:image/png;base64,…"), as a one-bit picture ready to print. */
export function pngDataUrlToBitmap(dataUrl: string): Bitmap {
  const match = DATA_URL.exec(dataUrl.trim())
  if (!match) throw new ImageError('it is not stored as a PNG picture')
  return toBitmap(decodePng(new Uint8Array(Buffer.from(match[1]!, 'base64'))))
}

export const pngDataUrl = (raster: Raster): string => `data:image/png;base64,${Buffer.from(encodePng(raster)).toString('base64')}`
