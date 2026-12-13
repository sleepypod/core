/**
 * Payload coverage: how much of a record the app understands. For one record
 * it answers whether the stream knows the type, which captured hub or cover
 * has the same shape (or how it differs from the closest), which fields
 * normalizeFrame never reads, which values say "no sensor", and which
 * workshop card draws it. This is what tells new hardware apart from hardware
 * we have already seen.
 */
import { normalizeFrame } from './normalizeFrame'
import { decodeWorkshopRecord, workshopCatalog, type WorkshopRecord } from './payloadWorkshop'
import { isKnownSensorType } from './piezoStream'

export interface RecordCoverage {
  /** Type the firmware sent, which for a converted piezo frame is not the broadcast type. */
  type: string
  /** False when the stream broadcasts the type without knowing it. */
  known: boolean
  /** Closest captured shape, with the fields that differ. Null when no capture has this type. */
  match: { sources: string[], missing: string[], extra: string[], changed: string[] } | null
  /** Fields normalizeFrame never reads. Null when the frame reaches the app whole. */
  unread: string[] | null
  /** Values holding the firmware's "no sensor" marker. */
  noSensor: string[]
  /** Counts between the lowest and highest sample of each sample buffer. */
  spans: Record<string, number>
  /** Workshop card that draws the frame, if one does. */
  renderedBy: string | null
}

const CARDS: Record<string, string> = {
  'bedTemp': 'Bed temperature',
  'bedTemp2': 'Bed temperature',
  'capSense': 'Presence',
  'capSense2': 'Presence',
  'frzHealth': 'Freezer health',
  'frzTemp': 'Freezer health',
  'frzTherm': 'Freezer health',
  'piezo-dual': 'Piezo waveform',
}

/** An array this long is a sample buffer, not a handful of readings. */
const SAMPLE_BUFFER_MIN = 16

type Shape = Map<string, string>

const kindOf = (value: unknown) => value === null ? 'null' : Array.isArray(value) ? 'array' : ArrayBuffer.isView(value) ? 'bytes' : typeof value

/** Every leaf of a record as path → kind. Arrays are leaves, so a buffer's length is not part of its shape. */
function leaves(value: unknown, path = '', out = new Map<string, unknown>()): Map<string, unknown> {
  if (kindOf(value) !== 'object') {
    if (value !== undefined) out.set(path, value)
    return out
  }
  for (const [key, child] of Object.entries(value as WorkshopRecord)) leaves(child, path ? `${path}.${key}` : key, out)
  return out
}

const shapeOf = (record: WorkshopRecord): Shape => new Map([...leaves(record)].map(([path, value]) => [path, kindOf(value)]))

function diff(shape: Shape, known: Shape) {
  const missing = [...known.keys()].filter(path => !shape.has(path))
  const extra = [...shape.keys()].filter(path => !known.has(path))
  // A null says nothing about the kind the field holds when present.
  const changed = [...shape].filter(([path, kind]) => known.has(path) && kind !== known.get(path) && kind !== 'null' && known.get(path) !== 'null')
    .map(([path, kind]) => `${path} (${known.get(path)} → ${kind})`)
  return { missing, extra, changed }
}

let knownShapes: Map<string, Array<{ source: string, shape: Shape }>> | null = null

/** Shapes of every captured record, as the firmware sends it and as the stream broadcasts it, by type. */
function captured() {
  if (knownShapes) return knownShapes
  knownShapes = new Map()
  const { hubs, covers } = workshopCatalog()
  for (const source of [...covers, ...hubs]) {
    for (const { record } of source.records) {
      for (const form of [record, ...decodeWorkshopRecord(record).broadcast]) {
        const list = knownShapes.get(form.type as string) ?? []
        list.push({ source: source.label, shape: shapeOf(form) })
        knownShapes.set(form.type as string, list)
      }
    }
  }
  return knownShapes
}

function closest(record: WorkshopRecord): RecordCoverage['match'] {
  const shape = shapeOf(record)
  let best: RecordCoverage['match'] = null
  let bestDistance = Infinity
  for (const known of captured().get(record.type as string) ?? []) {
    const d = diff(shape, known.shape)
    const distance = d.missing.length + d.extra.length + d.changed.length
    if (distance < bestDistance) {
      best = { sources: [known.source], ...d }
      bestDistance = distance
    }
    else if (distance === bestDistance && best && !best.sources.includes(known.source)) {
      best.sources.push(known.source)
    }
  }
  return best
}

/** Wrap a frame so every field read from it is recorded by path. */
function tracked<T>(value: T, path: string, read: Set<string>): T {
  if (kindOf(value) !== 'object' && kindOf(value) !== 'array') return value
  return new Proxy(value as object, {
    get(target, key, receiver) {
      const child: unknown = Reflect.get(target, key, receiver)
      if (typeof key === 'symbol' || !Object.hasOwn(target, key)) return child
      const at = path ? `${path}.${key}` : key
      read.add(at)
      return tracked(child, at, read)
    },
  }) as T
}

function unreadFields(frame: WorkshopRecord): string[] | null {
  const read = new Set<string>()
  const proxy = tracked(frame, '', read)
  if (normalizeFrame(proxy) === proxy) return null
  // Reading one element of an array counts as reading the array.
  const touched = (path: string) => read.has(path) || [...read].some(r => r.startsWith(`${path}.`))
  return [...leaves(frame).keys()].filter(path => !touched(path))
}

// -32768 in centidegree records, -327.68 in float ones (normalizeFrame).
const isNoSensor = (value: unknown) => typeof value === 'number' && (value === -32768 || Math.abs(value + 327.68) < 0.01)

/** What the app makes of one record, given the frames it decodes to. Null when it decodes to nothing. */
export function coverRecord(record: WorkshopRecord, broadcast: WorkshopRecord[]): RecordCoverage | null {
  if (broadcast.length === 0) return null
  const noSensor: string[] = []
  const spans: Record<string, number> = {}
  const unread: string[] = []
  let whole = false
  for (const frame of broadcast) {
    for (const [path, value] of leaves(frame)) {
      if (isNoSensor(value)) noSensor.push(path)
      if (!Array.isArray(value)) continue
      value.forEach((v, i) => isNoSensor(v) && noSensor.push(`${path}[${i}]`))
      if (value.length >= SAMPLE_BUFFER_MIN && value.every(v => typeof v === 'number')) {
        spans[path] = value.reduce((max, v) => Math.max(max, v), -Infinity) - value.reduce((min, v) => Math.min(min, v), Infinity)
      }
    }
    const fields = unreadFields(frame)
    if (fields) unread.push(...fields)
    else whole = true
  }
  return {
    // A live piezo frame from a Pod 2 cover is already converted, and says so.
    type: record.source === 'piezo-sub' ? 'piezo-sub' : String(record.type),
    known: broadcast.every(frame => isKnownSensorType(frame.type as string)),
    match: closest(record),
    unread: whole ? null : unread,
    noSensor,
    spans,
    renderedBy: CARDS[broadcast[0].type as string] ?? null,
  }
}
