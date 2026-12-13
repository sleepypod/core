type Frame = Record<string, unknown>

/** JSON with objects indented and number arrays kept on one line, so a 1,000-sample buffer stays readable. */
export function formatPayload(value: unknown): string {
  const inline: string[] = []
  const text = JSON.stringify(value, (_key, v: unknown) => {
    if (!Array.isArray(v) || v.length === 0 || !v.every(x => typeof x === 'number' || x === null)) return v
    inline.push(JSON.stringify(v))
    return `\u0000${inline.length - 1}`
  }, 2)
  return (text ?? 'null').replace(/"\\u0000(\d+)"/g, (_match, i: string) => inline[Number(i)])
}

/** Parse the editor text. A record must be a JSON object. */
export function parsePayload(text: string): { record: Frame } | { error: string } {
  let value: unknown
  try {
    value = JSON.parse(text)
  }
  catch (error) {
    return { error: error instanceof Error ? error.message : 'Not valid JSON' }
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return { error: 'A record is a JSON object' }
  return { record: value as Frame }
}

export interface JsonToken {
  text: string
  kind: 'key' | 'string' | 'number' | 'literal' | 'plain'
}

const JSON_TOKEN = /("(?:\\.|[^"\\])*")(\s*:)?|\b(?:true|false|null)\b|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g

/** Split JSON text into coloured runs. A run of numbers and separators stays one token, so a long sample array is one span. */
export function tokenizeJson(text: string): JsonToken[] {
  const tokens: JsonToken[] = []
  const push = (chunk: string, kind: JsonToken['kind']) => {
    if (!chunk) return
    const last = tokens.at(-1)
    // Fold "1,2,3" into one number token instead of one span per sample.
    if (kind === last?.kind && (kind === 'number' || kind === 'plain')) last.text += chunk
    else if (kind === 'plain' && chunk === ',' && last?.kind === 'number') last.text += chunk
    else tokens.push({ text: chunk, kind })
  }
  let at = 0
  for (const match of text.matchAll(JSON_TOKEN)) {
    push(text.slice(at, match.index), 'plain')
    const [whole, quoted, colon] = match
    if (quoted && colon) {
      push(quoted, 'key')
      push(colon, 'plain')
    }
    else {
      push(whole, quoted ? 'string' : /^[tfn]/.test(whole) ? 'literal' : 'number')
    }
    at = match.index + whole.length
  }
  push(text.slice(at), 'plain')
  return tokens
}

/**
 * The frames to stream for a pairing: one per type. When several records
 * share a type (capSense for an empty bed and for each side), the one being
 * edited wins, so picking a variant switches what the cards show.
 */
export function streamFrames(results: ReadonlyArray<{ broadcast: Frame[] } | undefined>, selected: number): Frame[] {
  const byType = new Map<unknown, Frame>()
  const add = (result: { broadcast: Frame[] } | undefined, replace: boolean) => {
    for (const frame of result?.broadcast ?? []) if (replace || !byType.has(frame.type)) byType.set(frame.type, frame)
  }
  results.forEach(result => add(result, false))
  add(results[selected], true)
  return [...byType.values()]
}

/** How often a frame type arrives: "2 Hz" at a hertz or faster, "every 16 s" below. */
export function formatRate(rate: { hz: number | null } | undefined): string {
  if (!rate) return 'Not seen'
  if (rate.hz === null) return 'Seen once'
  return rate.hz >= 0.95 ? `${Number(rate.hz.toFixed(1))} Hz` : `every ${Math.round(1 / rate.hz)} s`
}

/** Field paths as one line, cut off after `max` with a count of the rest. */
export function listPaths(paths: string[], max = 8): string {
  return paths.length > max ? `${paths.slice(0, max).join(', ')}, +${paths.length - max} more` : paths.join(', ')
}

interface ShapeMatch { sources: string[], missing: string[], extra: string[], changed: string[] }

/** Whether a record's shape is one we have captured, and what differs when it is not. */
export function shapeVerdict(match: ShapeMatch | null): { ok: boolean, text: string, details: string[] } {
  if (!match) return { ok: false, text: 'No capture of this type', details: [] }
  const details = [
    match.missing.length > 0 && `Missing: ${listPaths(match.missing)}`,
    match.extra.length > 0 && `New: ${listPaths(match.extra)}`,
    match.changed.length > 0 && `Changed: ${listPaths(match.changed)}`,
  ].filter((line): line is string => Boolean(line))
  return details.length === 0
    ? { ok: true, text: `Same as ${match.sources.join(', ')}`, details }
    : { ok: false, text: `Closest is ${match.sources[0]}`, details }
}

/** A number array this long is a sample buffer: shown as a sparkline, never as text. */
export const BUFFER_MIN = 16

export const isBuffer = (value: unknown): value is number[] =>
  Array.isArray(value) && value.length >= BUFFER_MIN && value.every(v => typeof v === 'number')

export interface FieldRow {
  path: string[]
  value: unknown
}

/** Every leaf of a record in order. An array is one leaf, and an undefined field is no field. */
export function fieldRows(value: unknown, path: string[] = []): FieldRow[] {
  if (value === undefined) return []
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return [{ path, value }]
  return Object.entries(value).flatMap(([key, child]) => fieldRows(child, [...path, key]))
}

/** A copy of the record with one leaf replaced. */
export function setField(record: Frame, path: string[], value: unknown): Frame {
  const [key, ...rest] = path
  return { ...record, [key]: rest.length === 0 ? value : setField((record[key] ?? {}) as Frame, rest, value) }
}

/** Text a field's input shows: a string as it is, anything else as JSON. */
export const fieldText = (value: unknown) => typeof value === 'string' ? value : JSON.stringify(value)

/**
 * The value typed into a field. Text that is exactly a JSON number, literal
 * or array becomes that; anything else stays a string, so a half-typed
 * number ("1." on the way to "1.5") is not rewritten under the cursor.
 */
export function parseFieldText(text: string): unknown {
  try {
    const value: unknown = JSON.parse(text)
    if (Array.isArray(value)) return value
    if (typeof value !== 'string' && typeof value !== 'object' && JSON.stringify(value) === text) return value
    if (value === null && text === 'null') return null
  }
  catch { /* not JSON: a string */ }
  return text
}

export function bufferStats(values: number[]): { min: number, max: number, mean: number } {
  let min = Infinity
  let max = -Infinity
  let sum = 0
  for (const v of values) {
    if (v < min) min = v
    if (v > max) max = v
    sum += v
  }
  return { min, max, mean: Math.round(sum / values.length) }
}

export type BufferShape = 'flat' | 'sine' | 'step'

/**
 * A synthetic buffer the same length as the current one, centred on its
 * mean. Sine and step swing by the current half-range, or 50 counts when the
 * buffer is flatter than that, so the result is visible on a dead channel.
 */
export function makeBuffer(shape: BufferShape, current: number[]): number[] {
  const { min, max, mean } = bufferStats(current)
  const swing = Math.max(Math.ceil((max - min) / 2), 50)
  return current.map((_, i) => {
    if (shape === 'flat') return mean
    if (shape === 'step') return i < current.length / 2 ? mean - swing : mean + swing
    return Math.round(mean + swing * Math.sin(2 * Math.PI * 4 * i / current.length))
  })
}

/** Numbers pasted as text, split on commas and whitespace. Null unless every item is a number. */
export function parseSamples(text: string): number[] | null {
  const items = text.replace(/[[\]]/g, ' ').split(/[\s,]+/).filter(Boolean)
  const values = items.map(Number)
  return items.length > 0 && values.every(Number.isFinite) ? values : null
}

/** Paths whose value differs between an edited record and its capture, including fields added or removed. */
export function editedPaths(record: Frame, capture: Frame): string[] {
  const text = (rows: FieldRow[]) => new Map(rows.map(r => [r.path.join('.'), JSON.stringify(r.value)]))
  const now = text(fieldRows(record))
  const was = text(fieldRows(capture))
  return [...new Set([...now.keys(), ...was.keys()])].filter(path => now.get(path) !== was.get(path))
}

/** One field as a stage card shows it: a buffer as its mean and length, anything else as JSON. */
function stageText(value: unknown): string {
  if (isBuffer(value)) return `~${bufferStats(value).mean} × ${value.length}`
  const text = JSON.stringify(value) ?? 'undefined'
  return text.length > 28 ? `${text.slice(0, 27)}…` : text
}

export interface StageField {
  path: string
  text: string
  /** Differs from the stage before. */
  changed: boolean
}

/**
 * What to show of one stage of a record's journey: the fields that differ
 * from the stage before (`ts` aside) followed by the ones it lost, or its
 * first few when nothing differs. `changes` counts every difference, shown
 * or not.
 */
export function stageFields(frames: Frame[], before: Frame[] | null, max = 6): { fields: StageField[], changes: number } {
  const flat = (list: Frame[]) => new Map(list.flatMap(f => fieldRows(f)).map(r => [r.path.join('.'), stageText(r.value)]))
  const now = [...flat(frames)].map(([path, text]) => ({ path, text }))
  if (!before) return { fields: now.slice(0, max).map(f => ({ ...f, changed: false })), changes: 0 }
  const was = flat(before)
  const changed = now.filter(f => f.path !== 'ts' && was.get(f.path) !== f.text)
  const dropped = [...was.keys()].filter(path => !now.some(f => f.path === path)).map(path => ({ path, text: 'dropped' }))
  const differs = [...changed, ...dropped]
  const shown = differs.length > 0 ? differs : now
  return { fields: shown.slice(0, max).map(f => ({ ...f, changed: differs.length > 0 })), changes: differs.length }
}

/** The sensor cards on the workshop tab, with the frame types each one draws. */
export const WORKSHOP_CARDS = {
  piezo: ['piezo-dual'],
  presence: ['capSense', 'capSense2'],
  freezer: ['frzHealth', 'frzTemp', 'frzTherm'],
  bedTemp: ['bedTemp', 'bedTemp2'],
} as const
export type WorkshopCard = keyof typeof WORKSHOP_CARDS

interface CardInput {
  /** Short name of the hub or cover the record came from, e.g. "Pod 3 hub". */
  source: string
  broadcast: Frame[]
  normalized: Frame[]
  spans: Record<string, number>
}

/** A piezo buffer spanning fewer counts than this carries no body signal: a dead, unloaded or perfectly still channel. */
const QUIET_SPAN = 64

/**
 * Where a card's data comes from and what about it would mislead: a card
 * with no record of its types falls back to the pod's own readings
 * (`source` null).
 */
export function cardFeed(card: WorkshopCard, records: ReadonlyArray<CardInput | undefined>, selected: number): { source: string | null, selected: boolean, notes: string[] } {
  const draws = (r: CardInput | undefined) => r?.broadcast.some(f => (WORKSHOP_CARDS[card] as readonly string[]).includes(f.type as string))
  const feeding = records.filter((r): r is CardInput => Boolean(draws(r)))
  const mine = draws(records[selected]) ? records[selected] : undefined
  if (feeding.length === 0) return { source: null, selected: false, notes: [] }
  const notes: string[] = []
  // When several records share a type, the selected one is the one streamed.
  const shown = (type: string) => [...(mine ? [mine] : []), ...feeding].find(r => r.broadcast.some(f => f.type === type))
  if (card === 'piezo') {
    const quiet = Object.entries(shown('piezo-dual')?.spans ?? {}).filter(([, span]) => span < QUIET_SPAN)
    if (quiet.length > 0) {
      notes.push(`${quiet.map(([path, span]) => `${path} spans ${span} counts`).join(' and ')} in this record: a dead, unloaded or perfectly still piezo. The waveform draws it flat or as amplified noise, depending on its scale.`)
    }
  }
  if (card === 'presence') {
    notes.push('In bed or empty comes from this pod’s own occupancy sensor, and the activity bars stay flat because the same record repeats.')
  }
  if (card === 'freezer') {
    const health = shown('frzHealth')?.broadcast.find(f => f.type === 'frzHealth') as { left?: { pump?: { rpm?: unknown } } } | undefined
    if (health && health.left?.pump?.rpm === undefined) notes.push('This hub sends no pump rpm, so 0 rpm here does not mean a stalled pump.')
    if (!shown('frzTemp')) notes.push('No frzTemp record in this pairing, so the temperatures are this pod’s own.')
  }
  if (card === 'bedTemp') {
    const frame = (shown('bedTemp') ?? shown('bedTemp2'))?.normalized[0]
    const zones = ['leftOuterTemp', 'leftCenterTemp', 'leftInnerTemp', 'rightOuterTemp', 'rightCenterTemp', 'rightInnerTemp']
    if (frame && zones.every(zone => frame[zone] == null)) notes.push('All six bed zones report no sensor, so the matrix is blank.')
  }
  return { source: (mine ?? feeding[0]).source, selected: Boolean(mine), notes }
}
