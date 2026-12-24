/**
 * Generate the bundled community-source thumbnail images (pure Node, no native deps).
 * Each case gets a distinct hue and geometric pattern so the gallery cards are
 * visually distinguishable. Run as part of `pnpm build` before the copy step.
 */
import { deflateSync } from 'node:zlib'
import { mkdir, writeFile } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const outDir = join(root, 'src', 'inspiration', 'data', 'images')
const SIZE = 512

// ── minimal PNG encoder (8-bit RGB, no interlace) ──────────────────────
const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()

function crc32(buffer) {
  let c = 0xffffffff
  for (const byte of buffer) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function chunk(type, data) {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length, 0)
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body), 0)
  return Buffer.concat([length, body, crc])
}

function encodePng(width, height, pixels) {
  const stride = width * 3
  const raw = Buffer.alloc(height * (1 + stride))
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (1 + stride)
    raw[rowStart] = 0 // filter: none
    pixels.copy(raw, rowStart + 1, y * stride, (y + 1) * stride)
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 2 // color type: truecolor
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

// ── drawing helpers ────────────────────────────────────────────────────
function hsl(h, s, l) {
  const a = s * Math.min(l, 1 - l)
  const f = (n) => {
    const k = (n + h / 30) % 12
    return l - a * Math.max(-1, Math.min(k - 3, Math.min(9 - k, 1)))
  }
  return [Math.round(f(0) * 255), Math.round(f(8) * 255), Math.round(f(4) * 255)]
}

/** pattern id: 0 diagonal gradient, 1 concentric rings, 2 stripes, 3 glow, 4 checker */
function drawPattern(index, x, y) {
  const u = x / SIZE
  const v = y / SIZE
  const hue = (index * 37 + 20) % 360
  switch (index % 5) {
    case 0: {
      const t = (u + v) / 2
      return hsl(hue, 0.6, 0.35 + 0.4 * t)
    }
    case 1: {
      const d = Math.hypot(u - 0.5, v - 0.5)
      const ring = 0.5 + 0.4 * Math.sin(d * 28)
      return hsl(hue + Math.round(d * 60), 0.55, 0.25 + 0.45 * ring)
    }
    case 2: {
      const s = Math.sin((u * 3 + v * 1.4) * Math.PI * 6)
      return hsl(hue, 0.5, s > 0 ? 0.6 : 0.32)
    }
    case 3: {
      const d = Math.hypot(u - 0.62, v - 0.38)
      const glow = Math.max(0, 1 - d * 1.8)
      return hsl(hue, 0.65, 0.18 + 0.6 * glow * glow)
    }
    default: {
      const cell = (Math.floor(u * 8) + Math.floor(v * 8)) % 2
      return hsl(hue + (cell ? 18 : 0), 0.5, cell ? 0.62 : 0.3)
    }
  }
}

async function main() {
  await mkdir(outDir, { recursive: true })
  const total = 10
  for (let i = 1; i <= total; i += 1) {
    const pixels = Buffer.alloc(SIZE * SIZE * 3)
    for (let y = 0; y < SIZE; y += 1) {
      for (let x = 0; x < SIZE; x += 1) {
        const [r, g, b] = drawPattern(i - 1, x, y)
        const offset = (y * SIZE + x) * 3
        pixels[offset] = r
        pixels[offset + 1] = g
        pixels[offset + 2] = b
      }
    }
    const file = join(outDir, `community-${String(i).padStart(3, '0')}.png`)
    await writeFile(file, encodePng(SIZE, SIZE, pixels))
    console.log(`generated ${file}`)
  }
}

await main()
