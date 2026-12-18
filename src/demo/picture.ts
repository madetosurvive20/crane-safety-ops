import { encodePng } from '../export/png.ts'

/**
 * Made-up pictures for the demo: a counterweight slab drawn in flat colour,
 * standing in for a photo. Nothing here is a photo of anything; the captions
 * the demo gives them say so.
 */
export function drawnSlab(state: 'rusted' | 'painted'): Uint8Array {
  const width = 320
  const height = 240
  const rgba = new Uint8Array(width * height * 4)
  // Rust patches, placed by hand.
  const patches = [
    [90, 110, 26],
    [150, 140, 18],
    [210, 100, 30],
    [250, 160, 14],
  ] as const
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4
      const slab = x >= 30 && x < 290 && y >= 60 && y < 200
      let c: [number, number, number] = [196, 205, 214]
      if (slab) {
        c = state === 'painted' ? [92, 98, 104] : [120, 124, 128]
        if (state === 'rusted' && patches.some(([px, py, r]) => (x - px) ** 2 + (y - py) ** 2 < r * r)) c = [164, 84, 36]
        if (x < 34 || x >= 286 || y < 64 || y >= 196) c = [60, 62, 66]
      }
      rgba.set([...c, 255], i)
    }
  }
  return encodePng({ width, height, rgba })
}
