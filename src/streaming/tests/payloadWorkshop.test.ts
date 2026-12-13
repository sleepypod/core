// @vitest-environment node
import { describe, expect, it } from 'vitest'
import pod2Cover from './fixtures/natsFramesPod2Cover.json'
import { decodeWorkshopRecord, toEditable, toWire, withLiveSource, workshopCatalog } from '../payloadWorkshop'
import { decodeSensorFrames } from '../piezoStream'

const record = (part: 'hubs' | 'covers', sourceId: string, recordId: string) => {
  const found = workshopCatalog()[part].find(s => s.id === sourceId)?.records.find(r => r.id === recordId)
  if (!found) throw new Error(`no ${part} ${sourceId} / ${recordId}`)
  return structuredClone(found.record)
}

describe('payload workshop catalog', () => {
  it('offers every hub and cover we hold field payloads for, each record typed and JSON-safe', () => {
    const { hubs, covers } = workshopCatalog()
    expect(hubs.map(h => h.id)).toEqual(['pod3-nats', 'pod5-nats', 'pod4-pod5-raw'])
    expect(covers.map(c => c.id)).toEqual(['pod2-nats', 'pod5-nats', 'pod5-j57-nats', 'pod4-pod5-raw'])
    for (const source of [...hubs, ...covers]) {
      expect(source.records.length).toBeGreaterThan(0)
      expect(new Set(source.records.map(r => r.id)).size).toBe(source.records.length)
      for (const r of source.records) {
        expect(typeof r.record.type).toBe('string')
        expect(JSON.parse(JSON.stringify(r.record))).toEqual(r.record)
      }
    }
  })

  it('puts freezer records under hubs and every other record under covers', () => {
    const { hubs, covers } = workshopCatalog()
    const types = (sources: typeof hubs) => sources.flatMap(s => s.records.map(r => r.record.type as string))
    expect(types(hubs).every(t => t.startsWith('frz'))).toBe(true)
    expect(types(covers).some(t => t.startsWith('frz'))).toBe(false)
    expect(types(covers)).toEqual(expect.arrayContaining(['piezo-sub', 'piezo-dual', 'capSense', 'capSense2', 'bedTemp', 'bedTemp2', 'sensHealth']))
  })

  it('marks a hub and cover from one pod with the same capture', () => {
    const { hubs, covers } = workshopCatalog()
    const capture = (sources: typeof hubs, id: string) => sources.find(s => s.id === id)?.capture
    expect(capture(hubs, 'pod3-nats')).toBe(capture(covers, 'pod2-nats'))
    expect(capture(hubs, 'pod5-nats')).toBe(capture(covers, 'pod5-nats'))
    expect(capture(hubs, 'pod5-nats')).not.toBe(capture(covers, 'pod5-j57-nats'))
  })

  it('keeps what is unusual about a unit as short quirks, apart from when it was captured', () => {
    const { hubs, covers } = workshopCatalog()
    expect(covers.find(c => c.id === 'pod2-nats')).toMatchObject({
      note: 'Captured 2026-12-10',
      quirks: ['Left piezo dead on this unit', 'Bed zones report no sensor'],
    })
    expect(hubs.find(h => h.id === 'pod5-nats')?.quirks).toEqual([])
    expect(withLiveSource(workshopCatalog(), [{ type: 'frzTemp', ts: 1 }]).hubs.at(-1)?.quirks).toEqual([])
  })

  it('shows sample buffers as number arrays: uint16 for piezo-sub, int32 for piezo-dual', () => {
    const sub = record('covers', 'pod2-nats', 'piezo-sub · empty bed')
    const left = (sub.left as { samples: number[] }).samples
    expect(left).toHaveLength(1000)
    expect([Math.min(...left), Math.max(...left)]).toEqual([2067, 2071])

    const dual = record('covers', 'pod5-nats', 'piezo-dual')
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
    const result = decodeWorkshopRecord(record('covers', 'pod2-nats', 'piezo-sub · empty bed'))
    expect(result.broadcast).toEqual(captured)
    expect(result.broadcast[0].left1).toEqual(pod2Cover.expectedPiezoDual.left1)
    // Whole floats re-encode as integers, so the size is close to the capture, not equal.
    expect(Math.abs(result.wireBytes - fixture.size)).toBeLessThan(16)
  })

  it('follows an edit through to the broadcast and normalized frames', () => {
    const sub = record('covers', 'pod2-nats', 'piezo-sub · empty bed')
    const samples = (sub.right as { samples: number[] }).samples
    samples[0] = 4000
    samples[1] = 4000
    expect(decodeWorkshopRecord(sub).broadcast[0].right1).toEqual(
      [4000 - 2048, ...pod2Cover.expectedPiezoDual.right1.slice(1)])

    const bed = record('covers', 'pod2-nats', 'bedTemp')
    expect(decodeWorkshopRecord(bed).normalized[0]).toMatchObject({ leftCenterTemp: null, ambientTemp: 21.41 })
    ;(bed.left as { cen: number }).cen = 2950
    const edited = decodeWorkshopRecord(bed)
    expect(edited.broadcast[0]).toEqual(bed)
    expect(edited.normalized[0]).toMatchObject({ leftCenterTemp: 29.5, leftOuterTemp: null })
  })

  it('normalizes each dialect of the same reading to the shape the web app reads', () => {
    expect(decodeWorkshopRecord(record('covers', 'pod4-pod5-raw', 'capSense2')).normalized[0].left)
      .toEqual([15.74, 15.85, 17.07, 17.23, 19.79, 19.86, 1.16, 1.16])
    const { out, cen, in: inner } = pod2Cover.capSenseRightOccupied[0].decoded.right
    expect(decodeWorkshopRecord(record('covers', 'pod2-nats', 'capSense · sleeper on right')).normalized[0].right)
      .toEqual([out, out, cen, cen, inner, inner])
  })

  it('rejects a sample that does not fit its buffer, naming where it is', () => {
    const sub = record('covers', 'pod2-nats', 'piezo-sub · empty bed')
    ;(sub.left as { samples: number[] }).samples[3] = 70000
    expect(() => decodeWorkshopRecord(sub)).toThrow('left.samples[3] must be a whole number from 0 to 65535')
    ;(sub.left as { samples: unknown[] }).samples[3] = 1.5
    expect(() => decodeWorkshopRecord(sub)).toThrow(RangeError)
  })

  it('decodes nothing for a record without a type', () => {
    expect(decodeWorkshopRecord({ ts: 1 })).toMatchObject({ broadcast: [], normalized: [] })
  })
})

describe('withLiveSource', () => {
  it('adds nothing until the pod has streamed a frame', () => {
    expect(withLiveSource(workshopCatalog(), [])).toEqual(workshopCatalog())
  })

  it('adds this pod as a hub and a cover, split the same way, without touching the catalog', () => {
    const before = workshopCatalog().hubs.length
    const live = withLiveSource(workshopCatalog(), [{ type: 'capSense2', ts: 5 }, { type: 'frzTemp', ts: 6 }, { type: 'piezo-dual', ts: 6 }])
    expect(live.hubs.at(-1)).toMatchObject({ id: 'live', capture: 'live', records: [{ id: 'frzTemp' }] })
    expect(live.covers.at(-1)?.records.map(r => r.id)).toEqual(['capSense2', 'piezo-dual'])
    expect(workshopCatalog().hubs).toHaveLength(before)
  })

  it('adds only the side that has frames', () => {
    const live = withLiveSource(workshopCatalog(), [{ type: 'capSense2', ts: 5 }])
    expect(live.hubs).toEqual(workshopCatalog().hubs)
    expect(live.covers.at(-1)?.id).toBe('live')
  })
})
