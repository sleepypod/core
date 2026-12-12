// @vitest-environment node
import { describe, expect, it } from 'vitest'
import pod2Cover from './fixtures/natsFramesPod2Cover.json'
import { decodeWorkshopRecord, liveInterface, toEditable, toWire, workshopInterfaces } from '../payloadWorkshop'
import { decodeSensorFrames } from '../piezoStream'

const record = (interfaceId: string, recordId: string) => {
  const found = workshopInterfaces().find(i => i.id === interfaceId)?.records.find(r => r.id === recordId)
  if (!found) throw new Error(`no ${interfaceId} / ${recordId}`)
  return structuredClone(found.record)
}

describe('payload workshop catalog', () => {
  it('offers every pairing we hold field payloads for, each record typed and JSON-safe', () => {
    const interfaces = workshopInterfaces()
    expect(interfaces.map(i => i.id)).toEqual(['pod3-pod2-cover', 'pod4-pod5-raw', 'pod5-nats', 'pod5-j57'])
    for (const iface of interfaces) {
      expect(new Set(iface.records.map(r => r.id)).size).toBe(iface.records.length)
      for (const r of iface.records) {
        expect(typeof r.record.type).toBe('string')
        expect(JSON.parse(JSON.stringify(r.record))).toEqual(r.record)
      }
    }
  })

  it('shows sample buffers as number arrays: uint16 for piezo-sub, int32 for piezo-dual', () => {
    const sub = record('pod3-pod2-cover', 'piezo-sub · empty bed')
    const left = (sub.left as { samples: number[] }).samples
    expect(left).toHaveLength(1000)
    expect([Math.min(...left), Math.max(...left)]).toEqual([2067, 2071])

    const dual = record('pod5-nats', 'piezo-dual')
    expect(dual.left1).toHaveLength(500)
    expect((dual.left1 as number[]).some(v => v < 0)).toBe(true)
  })

  it('leaves records without sample buffers untouched', () => {
    const cap = { type: 'capSense', ts: 1, left: { out: 1, cen: 2, in: 3 } }
    expect(toEditable(cap)).toBe(cap)
    expect(toWire(cap)).toBe(cap)
  })
})

describe('decodeWorkshopRecord', () => {
  it('decodes an untouched record exactly as the captured payload decodes', () => {
    const fixture = pod2Cover.piezoSub[0]
    const captured = decodeSensorFrames(Buffer.from(fixture.payloadB64, 'base64'))
    const result = decodeWorkshopRecord(record('pod3-pod2-cover', 'piezo-sub · empty bed'))
    expect(result.broadcast).toEqual(captured)
    expect(result.broadcast[0].left1).toEqual(pod2Cover.expectedPiezoDual.left1)
    // Whole floats re-encode as integers, so the size is close to the capture, not equal.
    expect(Math.abs(result.wireBytes - fixture.size)).toBeLessThan(16)
  })

  it('follows an edit through to the broadcast and normalized frames', () => {
    const sub = record('pod3-pod2-cover', 'piezo-sub · empty bed')
    const samples = (sub.right as { samples: number[] }).samples
    samples[0] = 4000
    samples[1] = 4000
    expect(decodeWorkshopRecord(sub).broadcast[0].right1).toEqual(
      [4000 - 2048, ...pod2Cover.expectedPiezoDual.right1.slice(1)])

    const bed = record('pod3-pod2-cover', 'bedTemp')
    expect(decodeWorkshopRecord(bed).normalized[0]).toMatchObject({ leftCenterTemp: null, ambientTemp: 21.41 })
    ;(bed.left as { cen: number }).cen = 2950
    const edited = decodeWorkshopRecord(bed)
    expect(edited.broadcast[0]).toEqual(bed)
    expect(edited.normalized[0]).toMatchObject({ leftCenterTemp: 29.5, leftOuterTemp: null })
  })

  it('normalizes each dialect of the same reading to the shape the web app reads', () => {
    expect(decodeWorkshopRecord(record('pod4-pod5-raw', 'capSense2')).normalized[0].left)
      .toEqual([15.74, 15.85, 17.07, 17.23, 19.79, 19.86, 1.16, 1.16])
    const { out, cen, in: inner } = pod2Cover.capSenseRightOccupied[0].decoded.right
    expect(decodeWorkshopRecord(record('pod3-pod2-cover', 'capSense · sleeper on right')).normalized[0].right)
      .toEqual([out, out, cen, cen, inner, inner])
  })

  it('rejects a sample that does not fit its buffer, naming where it is', () => {
    const sub = record('pod3-pod2-cover', 'piezo-sub · empty bed')
    ;(sub.left as { samples: number[] }).samples[3] = 70000
    expect(() => decodeWorkshopRecord(sub)).toThrow('left.samples[3] must be a whole number from 0 to 65535')
    ;(sub.left as { samples: unknown[] }).samples[3] = 1.5
    expect(() => decodeWorkshopRecord(sub)).toThrow(RangeError)
  })

  it('decodes nothing for a record without a type', () => {
    expect(decodeWorkshopRecord({ ts: 1 })).toMatchObject({ broadcast: [], normalized: [] })
  })
})

describe('liveInterface', () => {
  it('is absent until the pod has streamed a frame, then lists one record per frame', () => {
    expect(liveInterface([])).toBeNull()
    const live = liveInterface([{ type: 'capSense2', ts: 5 }, { type: 'piezo-dual', ts: 6 }])
    expect(live).toMatchObject({ id: 'live', label: 'This pod (live)' })
    expect(live?.records.map(r => r.id)).toEqual(['capSense2', 'piezo-dual'])
  })
})
