/**
 * Noor Recite — G2 Plugin  v1.0.6
 *
 * Audio pipeline:
 *   1. bridge.audioControl(true)  → opens G2 mic (16kHz, 16-bit, mono PCM)
 *   2. onEvenHubEvent audioEvent  → accumulates PCM into a rolling buffer
 *   3. Every CHUNK_SECONDS        → wraps last N seconds of PCM in WAV, sends to Groq Whisper
 *   4. Groq returns transcript    → fuzzy-match against bundled Quran corpus
 *   5. Matched ayah               → renderAyah() — centres display on that ayah, highlights it
 *
 * Display model:
 *   G2 active area: 400×200 px, split into 4 × (200×100) quadrant image containers.
 *   We render a single 400×200 canvas, slice it into 4 quads, and push all 4 simultaneously.
 *   The 400×200 canvas is divided into:
 *     - TEXT_AREA_H (174 px): 5 lines of Arabic text
 *     - FOOTER_H   (26 px):  page / ayah info bar
 *
 * Ayah-centred rendering:
 *   After a match, we find all mushaf lines that contain the matched ayah (via verseRange).
 *   We centre the 5-line window on those lines and highlight them in bright white;
 *   context lines above/below are dimmed to #666.
 *
 * Corpus is bundled at build time — no runtime fetch.
 */

import {
  waitForEvenAppBridge,
  CreateStartUpPageContainer,
  TextContainerProperty,
  ImageContainerProperty,
  ImageRawDataUpdate,
} from '@evenrealities/even_hub_sdk'

import { CORPUS_DATA } from './corpus-data'

// ─── Display constants ────────────────────────────────────────────────────────
const DISPLAY_W    = 576
const DISPLAY_H    = 288
const IMG_W        = 400
const IMG_H        = 200
const QUAD_W       = 200
const QUAD_H       = 100
const IMG_OFFSET_X = (DISPLAY_W - IMG_W) / 2   // 88
const IMG_OFFSET_Y = (DISPLAY_H - IMG_H) / 2   // 44

const TEXT_AREA_H      = 174
const FOOTER_H         = IMG_H - TEXT_AREA_H    // 26
const LINES_PER_SCREEN = 5

const ARABIC_FONT_URL    = '/fonts/UthmanicHafs.woff2'
const ARABIC_FONT_FAMILY = 'UthmanicHafs'
const TEXT_FONT_SIZE     = 20
const HEADER_FONT_SIZE   = 16

const TEXT_COL_W = 380
const COL_LEFT   = (IMG_W - TEXT_COL_W) / 2    // 10
const COL_RIGHT  = COL_LEFT + TEXT_COL_W        // 390

// ─── Audio constants ──────────────────────────────────────────────────────────
const PCM_SAMPLE_RATE = 16000
const PCM_BIT_DEPTH   = 16
const PCM_CHANNELS    = 1
const BYTES_PER_SEC   = PCM_SAMPLE_RATE * PCM_CHANNELS * (PCM_BIT_DEPTH / 8)  // 32000

// Sliding window: fire every CHUNK_SECONDS, keep OVERLAP_SECONDS of tail in buffer
const CHUNK_SECONDS   = 4
const OVERLAP_SECONDS = 2
const MAX_BUFFER_BYTES = (CHUNK_SECONDS + OVERLAP_SECONDS) * BYTES_PER_SEC

// ─── Types ────────────────────────────────────────────────────────────────────
interface MushafWord { location: string; word: string }
interface MushafLine {
  line: number
  type: string
  text?: string
  surah?: string
  verseRange?: string   // e.g. "2:3-2:4"
  words?: MushafWord[]
}
interface MushafPage { page: number; lines: MushafLine[] }

interface CorpusEntry {
  surah: number
  ayah: number
  page: number
  text: string     // original text with diacritics (for display)
  normText: string  // normalised text (diacritics stripped) for matching
}

// ─── Corpus ───────────────────────────────────────────────────────────────────
// Pre-normalise corpus text so comparison with diacritic-free Groq output works
const corpus: CorpusEntry[] = CORPUS_DATA.map(([surah, ayah, page, text]) => ({
  surah, ayah, page,
  // Store the original text for display, but we compare against normText
  text,
  normText: _preNormalise(text),
}))

// Pre-normalise helper (same logic as normalise() but called before normalise is defined)
function _preNormalise(text: string): string {
  let t = text
  // Strip all Arabic diacritics / tashkeel / Quranic annotations
  t = t.replace(/[\u0610-\u061A\u064B-\u065F\u0670\u06D6-\u06DC\u06DF-\u06E4\u06E7\u06E8\u06EA-\u06ED]/g, '')
  // Normalise alef variants → bare alef
  t = t.replace(/[أإآٱ]/g, 'ا')
  // Normalise teh marbuta → heh
  t = t.replace(/ة/g, 'ه')
  // Strip tatweel
  t = t.replace(/\u0640/g, '')
  // Strip Arabic-Indic numerals
  t = t.replace(/[٠-٩]/g, '')
  // Collapse whitespace
  t = t.replace(/\s+/g, ' ').trim()
  return t
}

// ─── State ────────────────────────────────────────────────────────────────────
let _bridge: any  = null
let fontLoaded    = false
let isListening   = false

let currentPage   = 0
let currentSurah  = 0
let currentAyah   = 0

// Audio pipeline
let pcmBuffer: Uint8Array = new Uint8Array(0)
let audioTimer: ReturnType<typeof setTimeout> | null = null
let groqApiKey     = ''
let chunkSeconds   = CHUNK_SECONDS
let matchThreshold = 0.40   // lower than before — Whisper Arabic is reliable

// Matching state
let lastMatchedIdx = -1
const SEARCH_WINDOW = 80    // ayahs forward from last match before falling back to full scan

// Page cache
const pageCache = new Map<number, MushafPage>()

// Render queue
let renderQueue: (() => Promise<void>)[] = []
let renderRunning = false

// Transcript callback (set by companion UI)
let onTranscriptCallback: ((t: string, matched: boolean) => void) | null = null

// Diagnostic counters
let pcmChunksReceived = 0
let groqCallCount = 0

// ─── Render queue ─────────────────────────────────────────────────────────────
function enqueueRender(fn: () => Promise<void>): void {
  renderQueue = [fn]
  if (!renderRunning) drainQueue()
}

async function drainQueue(): Promise<void> {
  renderRunning = true
  while (renderQueue.length > 0) {
    const next = renderQueue.shift()!
    try { await next() } catch (e) { console.error('[Recite] Render error:', e) }
  }
  renderRunning = false
}

// ─── Bridge ───────────────────────────────────────────────────────────────────
async function getBridge(): Promise<any> {
  if (!_bridge) _bridge = await waitForEvenAppBridge()
  return _bridge
}

// ─── Font ─────────────────────────────────────────────────────────────────────
async function ensureFont(): Promise<void> {
  if (fontLoaded) return
  try {
    const font = new FontFace(ARABIC_FONT_FAMILY, `url(${ARABIC_FONT_URL})`)
    document.fonts.add(await font.load())
    console.log('[Recite] Font loaded')
  } catch (e) { console.warn('[Recite] Font load failed, using fallback:', e) }
  fontLoaded = true
}

// ─── Page data ────────────────────────────────────────────────────────────────
async function fetchPage(n: number): Promise<MushafPage> {
  if (pageCache.has(n)) return pageCache.get(n)!
  const resp = await fetch(`/mushaf/page-${String(n).padStart(3, '0')}.json`)
  if (!resp.ok) throw new Error(`HTTP ${resp.status} for page ${n}`)
  const data: MushafPage = await resp.json()
  if (pageCache.size >= 12) pageCache.delete(pageCache.keys().next().value!)
  pageCache.set(n, data)
  return data
}

// ─── Text normalisation ───────────────────────────────────────────────────────
function normalise(text: string): string {
  let t = text
  // Strip tashkeel (diacritics + Quranic annotations)
  t = t.replace(/[\u0610-\u061A\u064B-\u065F\u0670\u06D6-\u06DC\u06DF-\u06E4\u06E7\u06E8\u06EA-\u06ED]/g, '')
  // Normalise alef variants → bare alef
  t = t.replace(/[أإآٱ]/g, 'ا')
  // Normalise teh marbuta → heh
  t = t.replace(/ة/g, 'ه')
  // Strip tatweel
  t = t.replace(/\u0640/g, '')
  // Strip Arabic-Indic numerals (ayah markers)
  t = t.replace(/[٠-٩]/g, '')
  // Collapse whitespace
  t = t.replace(/\s+/g, ' ').trim()
  return t
}

// ─── Containment score (transcript words found in corpus entry) ──────────────────────────────────────────────────
// Measures what fraction of the transcript words appear in the corpus ayah.
// This correctly handles partial recitation (user recites a few words of a long ayah).
function similarity(transcript: string, corpusText: string): number {
  if (!transcript || !corpusText) return 0
  const wa = transcript.split(' ').filter(Boolean)
  const wb = new Set(corpusText.split(' ').filter(Boolean))
  if (wa.length === 0 || wb.size === 0) return 0
  const hits = wa.filter(w => wb.has(w)).length
  return hits / wa.length
}

// ─── Ayah matching ───────────────────────────────────────────────────────────────────
function findBestMatch(transcript: string): CorpusEntry | null {
  if (!transcript) return null
  const norm = normalise(transcript)
  if (norm.length < 4) return null   // too short to match reliably

  let bestScore = matchThreshold
  let bestIdx   = -1

  // Phase 1: windowed search from last match
  if (lastMatchedIdx >= 0) {
    const start = Math.max(0, lastMatchedIdx - 3)
    const end   = Math.min(corpus.length, lastMatchedIdx + SEARCH_WINDOW)
    for (let i = start; i < end; i++) {
      const s = similarity(norm, corpus[i].normText)
      if (s > bestScore) { bestScore = s; bestIdx = i }
    }
  }

  // Phase 2: full-corpus fallback if windowed search didn't find a confident match
  if (bestScore < 0.65) {
    for (let i = 0; i < corpus.length; i++) {
      const s = similarity(norm, corpus[i].normText)
      if (s > bestScore) { bestScore = s; bestIdx = i }
    }
  }

  if (bestIdx < 0) return null
  lastMatchedIdx = bestIdx
  console.log(`[Recite] Match score: ${bestScore.toFixed(3)} → ${corpus[bestIdx].surah}:${corpus[bestIdx].ayah}`)
  return corpus[bestIdx]
}

// ─── WAV builder ─────────────────────────────────────────────────────────────
function buildWav(pcmBytes: Uint8Array): Uint8Array {
  const dataLen    = pcmBytes.length
  const byteRate   = BYTES_PER_SEC
  const blockAlign = PCM_CHANNELS * (PCM_BIT_DEPTH / 8)
  const buf  = new ArrayBuffer(44 + dataLen)
  const view = new DataView(buf)
  const enc  = new TextEncoder()
  const w4   = (off: number, s: string) => enc.encode(s).forEach((b, i) => view.setUint8(off + i, b))
  w4(0, 'RIFF'); view.setUint32(4, 36 + dataLen, true)
  w4(8, 'WAVE'); w4(12, 'fmt ')
  view.setUint32(16, 16, true); view.setUint16(20, 1, true)
  view.setUint16(22, PCM_CHANNELS, true); view.setUint32(24, PCM_SAMPLE_RATE, true)
  view.setUint32(28, byteRate, true); view.setUint16(32, blockAlign, true)
  view.setUint16(34, PCM_BIT_DEPTH, true)
  w4(36, 'data'); view.setUint32(40, dataLen, true)
  new Uint8Array(buf).set(pcmBytes, 44)
  return new Uint8Array(buf)
}

// ─── Groq Whisper ─────────────────────────────────────────────────────────────
async function transcribeWithGroq(wavBytes: Uint8Array): Promise<string> {
  if (!groqApiKey) { console.warn('[Recite] No API key'); return '' }
  try {
    const blob = new Blob([wavBytes.buffer as ArrayBuffer], { type: 'audio/wav' })
    const form = new FormData()
    form.append('file', blob, 'audio.wav')
    form.append('model', 'whisper-large-v3-turbo')
    form.append('language', 'ar')
    form.append('response_format', 'text')
    const res = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${groqApiKey}` },
      body: form,
    })
    if (!res.ok) { console.error('[Recite] Groq', res.status, await res.text()); return '' }
    const text = (await res.text()).trim()
    console.log('[Recite] Transcript:', text)
    return text
  } catch (e) { console.error('[Recite] Groq fetch failed:', e); return '' }
}

// ─── Audio pipeline ───────────────────────────────────────────────────────────
function appendPcm(chunk: Uint8Array): void {
  const combined = new Uint8Array(pcmBuffer.length + chunk.length)
  combined.set(pcmBuffer)
  combined.set(chunk, pcmBuffer.length)
  // Keep only the last MAX_BUFFER_BYTES to avoid unbounded growth
  if (combined.length > MAX_BUFFER_BYTES) {
    pcmBuffer = combined.slice(combined.length - MAX_BUFFER_BYTES)
  } else {
    pcmBuffer = combined
  }
}

async function processAudioChunk(): Promise<void> {
  if (!isListening || pcmBuffer.length < BYTES_PER_SEC) return  // need at least 1 second

  // Snapshot the current buffer (keep tail for overlap)
  const snapshot = pcmBuffer.slice()
  const overlapBytes = OVERLAP_SECONDS * BYTES_PER_SEC
  pcmBuffer = pcmBuffer.length > overlapBytes ? pcmBuffer.slice(pcmBuffer.length - overlapBytes) : pcmBuffer

  groqCallCount++
  console.log(`[Recite] Sending to Groq: ${snapshot.length} bytes (call #${groqCallCount})`)
  const wav = buildWav(snapshot)
  const transcript = await transcribeWithGroq(wav)

  if (!transcript) {
    if (onTranscriptCallback) onTranscriptCallback('(no transcript)', false)
    return
  }

  const match = findBestMatch(transcript)
  if (onTranscriptCallback) onTranscriptCallback(transcript, match !== null)

  if (!match) {
    console.log('[Recite] No match for:', transcript)
    return
  }

  enqueueRender(() => renderAyah(match.page, match.surah, match.ayah))
}

function scheduleNextChunk(): void {
  if (!isListening) return
  audioTimer = setTimeout(async () => {
    try { await processAudioChunk() } catch (e) { console.error('[Recite] processAudioChunk error:', e) }
    scheduleNextChunk()
  }, chunkSeconds * 1000)
}

async function _startListening(): Promise<void> {
  if (isListening) return
  const bridge = await getBridge()
  const ok = await bridge.audioControl(true)
  if (!ok) { console.error('[Recite] audioControl(true) failed'); return }
  isListening = true
  pcmBuffer = new Uint8Array(0)
  scheduleNextChunk()
  enqueueRender(() => renderListening())
  console.log('[Recite] Listening started')
}

async function _stopListening(): Promise<void> {
  if (!isListening) return
  isListening = false
  if (audioTimer) { clearTimeout(audioTimer); audioTimer = null }
  const bridge = await getBridge()
  await bridge.audioControl(false)
  pcmBuffer = new Uint8Array(0)
  enqueueRender(() => renderIdle())
  console.log('[Recite] Listening stopped')
}

// ─── Ayah line finder ─────────────────────────────────────────────────────────
/**
 * Given a page and a target (surah, ayah), returns the indices of all lines
 * that contain words from that ayah, using the verseRange field.
 */
function findAyahLines(lines: MushafLine[], surah: number, ayah: number): number[] {
  const result: number[] = []
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (!line.verseRange) continue
    // verseRange format: "S:A-S:B" e.g. "2:3-2:4"
    const [startPart, endPart] = line.verseRange.split('-')
    if (!startPart || !endPart) continue
    const [ss, sa] = startPart.split(':').map(Number)
    const [es, ea] = endPart.split(':').map(Number)
    // The line contains our ayah if (ss:sa) <= (surah:ayah) <= (es:ea)
    const startVal = ss * 10000 + sa
    const endVal   = es * 10000 + ea
    const targetVal = surah * 10000 + ayah
    if (targetVal >= startVal && targetVal <= endVal) {
      result.push(i)
    }
  }
  return result
}

// ─── Canvas helpers ───────────────────────────────────────────────────────────
function makeCanvas(w: number, h: number): [HTMLCanvasElement, CanvasRenderingContext2D] {
  const c = document.createElement('canvas')
  c.width = w; c.height = h
  const ctx = c.getContext('2d')!
  ctx.fillStyle = '#000'
  ctx.fillRect(0, 0, w, h)
  return [c, ctx]
}

function canvasToPngBytes(canvas: HTMLCanvasElement): Uint8Array {
  const b64 = canvas.toDataURL('image/png').split(',')[1]
  const bin = atob(b64)
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  return bytes
}

function sliceQuadrants(canvas: HTMLCanvasElement): [Uint8Array, Uint8Array, Uint8Array, Uint8Array] {
  const quad = (sx: number, sy: number): Uint8Array => {
    const [t, tc] = makeCanvas(QUAD_W, QUAD_H)
    tc.drawImage(canvas, sx, sy, QUAD_W, QUAD_H, 0, 0, QUAD_W, QUAD_H)
    return canvasToPngBytes(t)
  }
  return [quad(0, 0), quad(QUAD_W, 0), quad(0, QUAD_H), quad(QUAD_W, QUAD_H)]
}

// ─── Text helpers ─────────────────────────────────────────────────────────────
function stripWaqfMarkers(text: string): string {
  return text.replace(/[\u06DF-\u06E8\u06EA-\u06ED\u0600-\u0605]/g, '')
}

function toArabicNumerals(n: number): string {
  return String(n).replace(/\d/g, d => String.fromCharCode(0x0660 + parseInt(d)))
}

// ─── Footer ───────────────────────────────────────────────────────────────────
function drawFooter(ctx: CanvasRenderingContext2D, left: string, centre: string, right: string): void {
  ctx.strokeStyle = '#333'; ctx.lineWidth = 1
  ctx.beginPath(); ctx.moveTo(COL_LEFT, TEXT_AREA_H); ctx.lineTo(COL_RIGHT, TEXT_AREA_H); ctx.stroke()
  const y = TEXT_AREA_H + FOOTER_H / 2
  ctx.textBaseline = 'middle'
  ctx.fillStyle = '#555'; ctx.font = '11px monospace'; ctx.direction = 'ltr'
  ctx.textAlign = 'left';   ctx.fillText(left, COL_LEFT, y)
  ctx.textAlign = 'center'; ctx.fillText(centre, IMG_W / 2, y)
  ctx.font = `11px '${ARABIC_FONT_FAMILY}', serif`; ctx.direction = 'rtl'
  ctx.textAlign = 'right';  ctx.fillText(right, COL_RIGHT, y)
}

// ─── SDK helpers ──────────────────────────────────────────────────────────────
const delay = (ms: number) => new Promise<void>(r => setTimeout(r, ms))

async function sendImage(id: number, name: string, data: Uint8Array): Promise<void> {
  const bridge = await getBridge()
  await bridge.updateImageRawData(new ImageRawDataUpdate({ containerID: id, containerName: name, imageData: data }))
}

async function pushQuads([tl, tr, bl, br]: [Uint8Array, Uint8Array, Uint8Array, Uint8Array]): Promise<void> {
  await Promise.all([
    sendImage(1, 'quad_tl', tl),
    sendImage(2, 'quad_tr', tr),
    sendImage(3, 'quad_bl', bl),
    sendImage(4, 'quad_br', br),
  ])
}

// ─── Line renderer ────────────────────────────────────────────────────────────
function renderLine(
  ctx: CanvasRenderingContext2D,
  line: MushafLine,
  y: number,
  lineH: number,
  highlighted: boolean,
): void {
  if (line.type === 'surah-header') {
    ctx.strokeStyle = highlighted ? '#444' : '#222'; ctx.lineWidth = 1
    const top = y - lineH / 2 + 3; const bot = y + lineH / 2 - 3
    ctx.beginPath(); ctx.moveTo(COL_LEFT, top); ctx.lineTo(COL_RIGHT, top); ctx.stroke()
    ctx.beginPath(); ctx.moveTo(COL_LEFT, bot); ctx.lineTo(COL_RIGHT, bot); ctx.stroke()
    ctx.font = `bold ${HEADER_FONT_SIZE}px '${ARABIC_FONT_FAMILY}', serif`
    ctx.fillStyle = highlighted ? '#00e676' : '#1a7a40'
    ctx.textAlign = 'center'; ctx.direction = 'rtl'
    ctx.fillText(line.text ?? '', IMG_W / 2, y)
    return
  }

  if (line.type === 'basmala') {
    ctx.font = `${HEADER_FONT_SIZE}px '${ARABIC_FONT_FAMILY}', serif`
    ctx.fillStyle = highlighted ? '#ccc' : '#555'
    ctx.textAlign = 'center'; ctx.direction = 'rtl'
    ctx.fillText('بِسْمِ ٱللَّهِ ٱلرَّحْمَـٰنِ ٱلرَّحِيمِ', IMG_W / 2, y)
    return
  }

  // Normal text line
  const rawText = line.words && line.words.length > 0
    ? line.words.map(w => w.word).join(' ')
    : (line.text ?? '')
  const text = stripWaqfMarkers(rawText)

  let fs = TEXT_FONT_SIZE
  ctx.font = `${fs}px '${ARABIC_FONT_FAMILY}', serif`
  while (ctx.measureText(text).width > TEXT_COL_W && fs > 12) {
    fs--
    ctx.font = `${fs}px '${ARABIC_FONT_FAMILY}', serif`
  }

  ctx.fillStyle = highlighted ? '#ffffff' : '#666666'
  ctx.direction = 'rtl'

  const words = text.split(' ').filter(Boolean)
  if (words.length <= 1) {
    ctx.textAlign = 'center'
    ctx.fillText(text, IMG_W / 2, y)
  } else {
    const wordWidths = words.map(w => ctx.measureText(w).width)
    const totalWordW = wordWidths.reduce((a, b) => a + b, 0)
    const gap = Math.max(2, (TEXT_COL_W - totalWordW) / (words.length - 1))
    ctx.textAlign = 'left'
    let x = COL_RIGHT
    for (let wi = 0; wi < words.length; wi++) {
      x -= wordWidths[wi]
      ctx.fillText(words[wi], x, y)
      if (wi < words.length - 1) x -= gap
    }
  }
}

// ─── Idle screen ──────────────────────────────────────────────────────────────
async function renderIdle(): Promise<void> {
  await ensureFont()
  const [canvas, ctx] = makeCanvas(IMG_W, IMG_H)
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle'
  ctx.font = `bold 22px '${ARABIC_FONT_FAMILY}', serif`
  ctx.fillStyle = '#00e676'; ctx.direction = 'rtl'
  ctx.fillText('نور تلاوة', IMG_W / 2, 70)
  ctx.font = `14px '${ARABIC_FONT_FAMILY}', serif`
  ctx.fillStyle = '#555'
  ctx.fillText('ابدأ التلاوة من التطبيق', IMG_W / 2, 100)
  ctx.font = 'bold 13px sans-serif'; ctx.fillStyle = '#444'; ctx.direction = 'ltr'
  ctx.fillText('Noor Recite', IMG_W / 2, 130)
  ctx.font = '11px sans-serif'; ctx.fillStyle = '#333'
  ctx.fillText('Start reciting from the companion app', IMG_W / 2, 150)
  drawFooter(ctx, 'v1.0.6', 'ready', 'جاهز')
  await pushQuads(sliceQuadrants(canvas))
}

// ─── Listening screen ─────────────────────────────────────────────────────────
async function renderListening(): Promise<void> {
  await ensureFont()
  const [canvas, ctx] = makeCanvas(IMG_W, IMG_H)
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle'
  ctx.beginPath(); ctx.arc(IMG_W / 2, 55, 12, 0, Math.PI * 2)
  ctx.fillStyle = '#00e676'; ctx.fill()
  ctx.font = `bold 16px '${ARABIC_FONT_FAMILY}', serif`
  ctx.fillStyle = '#00e676'; ctx.direction = 'rtl'
  ctx.fillText('يستمع...', IMG_W / 2, 90)
  ctx.font = '12px sans-serif'; ctx.fillStyle = '#555'; ctx.direction = 'ltr'
  ctx.fillText('Listening for recitation...', IMG_W / 2, 115)
  ctx.font = `12px '${ARABIC_FONT_FAMILY}', serif`; ctx.fillStyle = '#333'; ctx.direction = 'rtl'
  ctx.fillText('ابدأ التلاوة', IMG_W / 2, 140)
  drawFooter(ctx, '● live', 'listening', 'يستمع')
  await pushQuads(sliceQuadrants(canvas))
}

// ─── Ayah-centred reading screen ──────────────────────────────────────────────
async function renderAyah(page: number, surah: number, ayah: number): Promise<void> {
  await ensureFont()

  let pageData: MushafPage
  try {
    pageData = await fetchPage(page)
  } catch (e) {
    console.error('[Recite] fetchPage failed:', e)
    return
  }

  const lines = pageData.lines
  const ayahLineIndices = findAyahLines(lines, surah, ayah)

  // Determine the window of 5 lines to display, centred on the matched ayah lines
  let windowStart: number
  if (ayahLineIndices.length === 0) {
    // Fallback: show first 5 lines
    windowStart = 0
  } else {
    // Centre the window on the middle of the matched ayah lines
    const midAyahLine = ayahLineIndices[Math.floor(ayahLineIndices.length / 2)]
    windowStart = Math.max(0, midAyahLine - Math.floor(LINES_PER_SCREEN / 2))
    // Don't go past the end
    windowStart = Math.min(windowStart, Math.max(0, lines.length - LINES_PER_SCREEN))
  }

  const windowLines = lines.slice(windowStart, windowStart + LINES_PER_SCREEN)
  const ayahLineSet = new Set(ayahLineIndices)

  currentPage  = page
  currentSurah = surah
  currentAyah  = ayah

  const [canvas, ctx] = makeCanvas(IMG_W, IMG_H)
  const lineH = Math.floor(TEXT_AREA_H / LINES_PER_SCREEN)

  ctx.textBaseline = 'middle'

  windowLines.forEach((line, i) => {
    const absoluteIdx = windowStart + i
    const highlighted = ayahLineSet.has(absoluteIdx)
    const y = i * lineH + lineH / 2
    renderLine(ctx, line, y, lineH, highlighted)
  })

  // Footer: page number (Arabic), ayah reference
  const ayahRef = `${toArabicNumerals(surah)}:${toArabicNumerals(ayah)}`
  drawFooter(ctx, `p.${page}`, '', ayahRef)

  await pushQuads(sliceQuadrants(canvas))
  console.log(`[Recite] Rendered ${surah}:${ayah} page ${page} window [${windowStart}–${windowStart + LINES_PER_SCREEN - 1}] highlighted: [${ayahLineIndices.join(',')}]`)
}

// ─── Container setup ──────────────────────────────────────────────────────────
async function setupContainers(): Promise<void> {
  const bridge = await getBridge()
  await bridge.createStartUpPageContainer(new CreateStartUpPageContainer({
    containerTotalNum: 5,
    textObject: [
      new TextContainerProperty({
        xPosition: 0, yPosition: 0, width: DISPLAY_W, height: DISPLAY_H,
        borderWidth: 0, borderColor: 0, paddingLength: 0,
        containerID: 5, containerName: 'evt', content: '', isEventCapture: 1,
      }),
    ],
    imageObject: [
      new ImageContainerProperty({ xPosition: IMG_OFFSET_X,           yPosition: IMG_OFFSET_Y,           width: QUAD_W, height: QUAD_H, containerID: 1, containerName: 'quad_tl' }),
      new ImageContainerProperty({ xPosition: IMG_OFFSET_X + QUAD_W,  yPosition: IMG_OFFSET_Y,           width: QUAD_W, height: QUAD_H, containerID: 2, containerName: 'quad_tr' }),
      new ImageContainerProperty({ xPosition: IMG_OFFSET_X,           yPosition: IMG_OFFSET_Y + QUAD_H,  width: QUAD_W, height: QUAD_H, containerID: 3, containerName: 'quad_bl' }),
      new ImageContainerProperty({ xPosition: IMG_OFFSET_X + QUAD_W,  yPosition: IMG_OFFSET_Y + QUAD_H,  width: QUAD_W, height: QUAD_H, containerID: 4, containerName: 'quad_br' }),
    ],
  }))
  await delay(500)
}

// ─── Public API ───────────────────────────────────────────────────────────────
;(window as any).noor = {
  async startListening(apiKey: string, surahNum: number, chunkSec: number, threshold: number): Promise<void> {
    groqApiKey     = apiKey || groqApiKey
    chunkSeconds   = chunkSec > 0 ? chunkSec : CHUNK_SECONDS
    matchThreshold = threshold > 0 ? threshold : 0.40
    if (surahNum > 0) {
      const idx = corpus.findIndex(e => e.surah === surahNum)
      if (idx >= 0) lastMatchedIdx = idx - 1
    }
    await _startListening()
  },

  async stopListening(): Promise<void> {
    await _stopListening()
  },

  async showPage(page: number, _screen: number, surah: number, ayah: number): Promise<void> {
    enqueueRender(() => renderAyah(page, surah, ayah))
  },

  async showIdle(): Promise<void> {
    await _stopListening()
  },

  async showListening(): Promise<void> {
    enqueueRender(() => renderListening())
  },

  setApiKey(key: string): void { groqApiKey = key },
  setChunkSeconds(s: number): void { chunkSeconds = s },
  setThreshold(t: number): void { matchThreshold = t },

  setSurahStart(surahNum: number): void {
    if (surahNum > 0) {
      const idx = corpus.findIndex(e => e.surah === surahNum)
      if (idx >= 0) lastMatchedIdx = idx - 1
    }
  },

  onTranscript(cb: (t: string, matched: boolean) => void): void {
    onTranscriptCallback = cb
  },

  get page(): number { return currentPage },
  get surah(): number { return currentSurah },
  get ayah(): number { return currentAyah },
  get listening(): boolean { return isListening },
  get corpusReady(): boolean { return true },
  get pcmBufferBytes(): number { return pcmBuffer.length },
  get pcmChunksReceived(): number { return pcmChunksReceived },
  get groqCallCount(): number { return groqCallCount },
}

// ─── Main ─────────────────────────────────────────────────────────────────────
async function main(): Promise<void> {
  try {
    console.log('[Recite] v1.0.6 starting — corpus:', corpus.length, 'ayahs')
    const bridge = await getBridge()

    await new Promise<void>((resolve) => {
      const unsub = bridge.onLaunchSource(() => { unsub(); resolve() })
      setTimeout(() => resolve(), 2000)
    })

    await setupContainers()
    await delay(300)
    enqueueRender(() => renderIdle())

    bridge.onEvenHubEvent((event: any) => {
      // ── Gesture events ────────────────────────────────────────────────────
      if (!event.audioEvent) {
        const rawType =
          event?.sysEvent?.eventType ??
          event?.jsonData?.eventType ??
          event?.textEvent?.eventType ??
          event?.eventType ??
          event?.data?.eventType
        const evType = (typeof rawType === 'number') ? rawType : null
        if (evType === 0) {
          // Single tap → toggle listening
          if (isListening) {
            _stopListening()
          } else {
            // Re-use last settings from window.noor.startListening call
            if (groqApiKey) _startListening()
          }
        } else if (evType === 3) {
          // Double tap → exit plugin
          bridge.shutDownPageContainer(0)
        }
        return
      }
      // ── Audio events ──────────────────────────────────────────────────────
      if (!isListening) return
      const pcm = event.audioEvent.audioPcm
      if (!pcm || pcm.length === 0) return
      let chunk: Uint8Array
      if (pcm instanceof Uint8Array)      chunk = pcm
      else if (Array.isArray(pcm))        chunk = new Uint8Array(pcm)
      else if (typeof pcm === 'string') {
        const bin = atob(pcm)
        chunk = new Uint8Array(bin.length)
        for (let i = 0; i < bin.length; i++) chunk[i] = bin.charCodeAt(i)
      } else return
      pcmChunksReceived++
      appendPcm(chunk)
    })

    console.log('[Recite] Ready')
  } catch (e) {
    console.error('[Recite] Fatal:', e)
  }
}

main()
