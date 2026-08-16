/**
 * Generate the dsh-desktop application icons from the DeepSeek mark.
 *
 * Source of truth: apps/web/public/favicon.svg (the grey-black DeepSeek
 * whale). The script renders it to a transparent 2048px master, trims the
 * content box, then lays the mark out at 94% of each target canvas so the
 * system badge masks (rounded squares, circles) never clip it.
 *
 * Outputs under apps/electron/build/:
 *   icon.png         1024px master (electron-builder default icon)
 *   icons/           16..512px PNGs (Linux desktop entry / AppImage)
 *   icon.ico         16..256px PNG-compressed ICO (Windows exe/installer)
 *   icon.icns        16..1024px PNG-compressed ICNS (macOS bundle)
 *
 * Run: pnpm --filter @deepseek-ai/dsh-desktop icons
 */
import { createRequire } from 'node:module'
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'

const HERE = dirname(fileURLToPath(import.meta.url)) // apps/electron/scripts
const APP_ROOT = resolve(HERE, '..')
const REPO_ROOT = resolve(APP_ROOT, '../..')
const OUT_DIR = resolve(APP_ROOT, 'build')

// sharp is a transitive workspace dependency (via @deepseek-ai/dsh); resolve
// it from the pnpm virtual store when it is not a direct dependency here.
const require = createRequire(import.meta.url)
let sharp
try {
  sharp = require('sharp')
} catch {
  sharp = require(resolve(REPO_ROOT, 'node_modules/.pnpm/node_modules/sharp'))
}

// The favicon switches to white under dark color schemes via CSS; the app
// icons are always the grey-black mark, so drop the style block and force
// the fill. The single path carries the literal fill attribute.
const SOURCE = resolve(REPO_ROOT, 'apps/web/public/favicon.svg')
const MARK_FILL = '#1a1a1a'

const svg = (await readFile(SOURCE, 'utf8'))
  .replace(/<style\b[^>]*>[\s\S]*?<\/style>/i, '')
  .replace(/fill="#000"/, `fill="${MARK_FILL}"`)

const MASTER = 2048
const master = sharp(Buffer.from(svg), { density: 300 })
  .resize(MASTER, MASTER, { fit: 'contain' })
  .png()
const masterBuf = await master.toBuffer()
const trimmed = await sharp(masterBuf).trim().toBuffer({ resolveWithObject: true })
const meta = await sharp(masterBuf).metadata()
const left = meta.trimOffsetLeft ?? 0
const top = meta.trimOffsetTop ?? 0
const contentW = trimmed.info.width
const contentH = trimmed.info.height
console.log(`master ${MASTER}px, content box ${contentW}x${contentH} at (${left},${top})`)

// Mark occupies 94% of the canvas width; height follows aspect ratio.
const CONTENT_FRACTION = 0.94
async function renderMark(size) {
  const targetW = Math.round(size * CONTENT_FRACTION)
  const targetH = Math.round(targetW * contentH / contentW)
  const mark = await sharp(trimmed.data)
    .resize(targetW, targetH, { fit: 'fill' })
    .png()
    .toBuffer()
  return sharp({
    create: { width: size, height: size, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } },
  })
    .composite([{ input: mark, left: Math.round((size - targetW) / 2), top: Math.round((size - targetH) / 2) }])
    .png()
    .toBuffer()
}

await mkdir(resolve(OUT_DIR, 'icons'), { recursive: true })

// 1) Linux icon directory + 1024 master
const LINUX_SIZES = [16, 32, 48, 64, 128, 256, 512]
const pngCache = new Map()
for (const size of LINUX_SIZES) {
  const buf = await renderMark(size)
  pngCache.set(size, buf)
  await writeFile(resolve(OUT_DIR, 'icons', `${size}x${size}.png`), buf)
  console.log(`icons/${size}x${size}.png written`)
}
const master1024 = await renderMark(1024)
await writeFile(resolve(OUT_DIR, 'icon.png'), master1024)
console.log('icon.png (1024) written')

// 2) Windows ICO: PNG-compressed entries are valid and keep full alpha.
const ICO_SIZES = [16, 24, 32, 48, 64, 128, 256]
function buildIco(entries) {
  const header = Buffer.alloc(6)
  header.writeUInt16LE(0, 0) // reserved
  header.writeUInt16LE(1, 2) // type: icon
  header.writeUInt16LE(entries.length, 4)
  const records = []
  let offset = 6 + 16 * entries.length
  for (const { size, data } of entries) {
    const rec = Buffer.alloc(16)
    rec.writeUInt8(size >= 256 ? 0 : size, 0) // width, 0 means 256
    rec.writeUInt8(size >= 256 ? 0 : size, 1) // height
    rec.writeUInt8(0, 2) // palette
    rec.writeUInt8(0, 3) // reserved
    rec.writeUInt16LE(1, 4) // planes
    rec.writeUInt16LE(32, 6) // bpp
    rec.writeUInt32LE(data.length, 8)
    rec.writeUInt32LE(offset, 12)
    records.push(rec)
    offset += data.length
  }
  return Buffer.concat([header, ...records, ...entries.map(e => e.data)])
}
const icoEntries = []
for (const size of ICO_SIZES) {
  icoEntries.push({ size, data: pngCache.get(size) ?? await renderMark(size) })
}
await writeFile(resolve(OUT_DIR, 'icon.ico'), buildIco(icoEntries))
console.log('icon.ico written')

// 3) macOS ICNS: PNG data chunks (icp4..ic10) are the modern layout.
const ICNS_TYPES = [
  [16, 'icp4'], [32, 'icp5'], [64, 'icp6'],
  [128, 'ic07'], [256, 'ic08'], [512, 'ic09'], [1024, 'ic10'],
]
function buildIcns(chunks) {
  const parts = []
  let total = 8
  for (const { type, data } of chunks) {
    const head = Buffer.alloc(8)
    head.write(type, 0, 'ascii')
    head.writeUInt32BE(data.length + 8, 4)
    parts.push(head, data)
    total += data.length + 8
  }
  const header = Buffer.alloc(8)
  header.write('icns', 0, 'ascii')
  header.writeUInt32BE(total, 4)
  return Buffer.concat([header, ...parts])
}
const icnsChunks = []
for (const [size, type] of ICNS_TYPES) {
  icnsChunks.push({ type, data: size === 1024 ? master1024 : pngCache.get(size) ?? await renderMark(size) })
}
await writeFile(resolve(OUT_DIR, 'icon.icns'), buildIcns(icnsChunks))
console.log('icon.icns written')
console.log('done')
