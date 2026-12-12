/**
 * Payload workshop: one field record per type for each hub and cover pairing
 * we have captures from, in an editable JSON form, plus the decode a live
 * record goes through. Editing a record and decoding it shows what the app
 * would broadcast and read for that payload, without the hardware.
 *
 * Sample buffers are binary on the wire. The editable form holds them as
 * number arrays, and `toWire` packs them back before encoding.
 */
import { Decoder, Encoder } from 'cbor-x'
import nats from './tests/fixtures/natsFrames.json'
import pod2Cover from './tests/fixtures/natsFramesPod2Cover.json'
import pod5J57 from './tests/fixtures/natsFramesPod5J57.json'
import { normalizeFrame } from './normalizeFrame'
import { decodeSensorFrames } from './piezoStream'

export type WorkshopRecord = Record<string, unknown>

export interface WorkshopInterface {
  id: string
  label: string
  note: string
  records: Array<{ id: string, label: string, record: WorkshopRecord }>
}

const decoder = new Decoder({ mapsAsObjects: true, useRecords: false })
const encoder = new Encoder({ mapsAsObjects: true, useRecords: false })

/** Where each record type keeps sample buffers, and how one sample is packed. */
const SAMPLE_FIELDS: Record<string, { bytes: 2 | 4, min: number, max: number, paths: string[][] }> = {
  'piezo-sub': { bytes: 2, min: 0, max: 0xFFFF, paths: [['left', 'samples'], ['right', 'samples']] },
  'piezo-dual': { bytes: 4, min: -(2 ** 31), max: 2 ** 31 - 1, paths: [['left1'], ['right1'], ['left2'], ['right2']] },
}

function mapSampleFields(record: WorkshopRecord, convert: (value: unknown, path: string, bytes: 2 | 4) => unknown): WorkshopRecord {
  const spec = SAMPLE_FIELDS[record.type as string]
  if (!spec) return record
  const out = structuredClone(record)
  for (const path of spec.paths) {
    const key = path[path.length - 1]
    let holder: unknown = out
    for (const step of path.slice(0, -1)) holder = (holder as WorkshopRecord | null | undefined)?.[step]
    if (holder == null || typeof holder !== 'object' || !(key in holder)) continue
    const target = holder as WorkshopRecord
    target[key] = convert(target[key], path.join('.'), spec.bytes)
  }
  return out
}

/** A decoded wire record with its sample buffers turned into number arrays. */
export function toEditable(record: WorkshopRecord): WorkshopRecord {
  return mapSampleFields(record, (value, _path, bytes) => {
    if (!(value instanceof Uint8Array)) return value
    const view = new DataView(value.buffer, value.byteOffset, value.byteLength)
    const count = Math.floor(value.byteLength / bytes)
    return Array.from({ length: count }, (_, i) => bytes === 2 ? view.getUint16(i * 2, true) : view.getInt32(i * 4, true))
  })
}

/** The editable form packed back into the buffers the firmware sends. Throws on a sample that does not fit. */
export function toWire(record: WorkshopRecord): WorkshopRecord {
  const spec = SAMPLE_FIELDS[record.type as string]
  return mapSampleFields(record, (value, path, bytes) => {
    if (!Array.isArray(value)) return value
    const buf = Buffer.alloc(value.length * bytes)
    value.forEach((sample, i) => {
      if (!Number.isInteger(sample) || sample < spec.min || sample > spec.max) {
        throw new RangeError(`${path}[${i}] must be a whole number from ${spec.min} to ${spec.max}`)
      }
      if (bytes === 2) buf.writeUInt16LE(sample, i * 2)
      else buf.writeInt32LE(sample, i * 4)
    })
    return buf
  })
}

export interface WorkshopDecode {
  /** Size of the record as CBOR, the form the firmware publishes. */
  wireBytes: number
  /** Frames the sensor stream would broadcast for it. */
  broadcast: WorkshopRecord[]
  /** The same frames as the web app reads them. */
  normalized: WorkshopRecord[]
}

/** Encode an edited record as the firmware would and run it through the live decode path. */
export function decodeWorkshopRecord(record: WorkshopRecord): WorkshopDecode {
  const bytes = Buffer.from(encoder.encode(toWire(record)))
  const broadcast = decodeSensorFrames(bytes)
  return { wireBytes: bytes.byteLength, broadcast, normalized: broadcast.map(normalizeFrame) }
}

const fromPayload = (payloadB64: string) => toEditable(decoder.decode(Buffer.from(payloadB64, 'base64')) as WorkshopRecord)
const entry = (label: string, f: { type: string, payloadB64: string }) => ({ id: label, label, record: fromPayload(f.payloadB64) })

// Pod 4 and Pod 5 covers on .RAW firmware speak the bedTemp2 / capSense2
// dialect. Captured from a pod on 2026-03-22 (see normalizeFrame.test.ts).
const RAW_V2_RECORDS: WorkshopRecord[] = [
  {
    type: 'capSense2', ts: 1774204604, version: 1,
    left: { values: [15.74, 15.85, 17.07, 17.23, 19.79, 19.86, 1.16, 1.16], status: 'good' },
    right: { values: [18.95, 18.91, 15.59, 15.59, 21.02, 21.05, 1.16, 1.16], status: 'good' },
  },
  {
    type: 'bedTemp2', ts: 1774204604, version: 1, mcu: 31.69,
    left: { amb: 21.93, hu: 50.37, board: 26.81, temps: [26.12, 27.09, 26.54, -327.68] },
    right: { amb: -327.68, hu: -327.68, board: 25.5, temps: [23.51, 23.59, 23.27, 22.63] },
  },
  {
    type: 'frzHealth', ts: 1774204566, version: 1,
    left: { tec: { current: -1 }, pump: { mode: 'pwm', rpm: 0, water: true }, temps: { flowrate: 26.0625 } },
    right: { tec: { current: -1 }, pump: { mode: 'pwm', rpm: 0, water: true }, temps: { flowrate: 26.0625 } },
    fan: { top: { rpm: 234 }, bottom: { rpm: 0 } },
  },
  { type: 'frzTemp', ts: 1774204572, left: 2531, right: 2225, amb: 2237, hs: 2531 },
  {
    type: 'frzTherm', ts: 1774204566, version: 1,
    left: { target: 23.76, power: -0.563, valid: true, enabled: true },
    right: { target: 27, power: 0, valid: true, enabled: false },
  },
]

let catalog: WorkshopInterface[] | null = null

/** Every hub and cover pairing we hold field payloads for. */
export function workshopInterfaces(): WorkshopInterface[] {
  catalog ??= [
    {
      id: 'pod3-pod2-cover',
      label: 'Pod 3 hub + Pod 2 cover',
      note: 'NATS firmware, field capture 2026-12-10. Left piezo is dead on this unit; bed zones report no sensor.',
      records: [
        entry('piezo-sub · empty bed', pod2Cover.piezoSub[0]),
        entry('capSense · empty bed', pod2Cover.capSenseEmpty[0]),
        entry('capSense · sleeper on right', pod2Cover.capSenseRightOccupied[0]),
        entry('capSense · sleeper on left', pod2Cover.capSenseLeftOccupied[0]),
        entry('bedTemp', pod2Cover.bedTemp[0]),
        entry('sensHealth', pod2Cover.sensHealth[0]),
        entry('frzHealth', pod2Cover.frzHealth[0]),
      ],
    },
    {
      id: 'pod4-pod5-raw',
      label: 'Pod 4 / Pod 5 cover (.RAW firmware)',
      note: 'capSense2 and bedTemp2 dialect, captured 2026-03-22.',
      records: RAW_V2_RECORDS.map(record => ({ id: record.type as string, label: record.type as string, record })),
    },
    {
      id: 'pod5-nats',
      label: 'Pod 5 hub + cover (NATS firmware)',
      note: 'Field capture 2026-07-19.',
      records: nats.frames.map(f => entry(f.type, f)),
    },
    {
      id: 'pod5-j57',
      label: 'Pod 5 hub + J57 cover (NATS firmware)',
      note: 'Field capture 2026-11-19, still sleeper on the left. No Blanket attached.',
      records: [
        entry('capSense · sleeper on left', pod5J57.capSense[0]),
        entry('sensHealth', pod5J57.sensHealth[0]),
        entry('blanketReadings', pod5J57.blanketReadings[0]),
      ],
    },
  ]
  return catalog
}

/** The latest frame of each type from this pod's own stream, as an extra interface. Null before any frame arrives. */
export function liveInterface(frames: ReadonlyArray<WorkshopRecord>): WorkshopInterface | null {
  if (frames.length === 0) return null
  return {
    id: 'live',
    label: 'This pod (live)',
    note: 'Latest frame of each type from this pod, as broadcast. Reload to refresh.',
    records: frames.map(frame => ({ id: frame.type as string, label: frame.type as string, record: frame })),
  }
}
