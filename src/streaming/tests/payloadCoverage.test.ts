// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { coverRecord } from '../payloadCoverage'
import { decodeWorkshopRecord, workshopCatalog } from '../payloadWorkshop'

const captured = (part: 'hubs' | 'covers', sourceId: string, recordId: string) => {
  const found = workshopCatalog()[part].find(s => s.id === sourceId)?.records.find(r => r.id === recordId)
  if (!found) throw new Error(`no ${part} ${sourceId} / ${recordId}`)
  return structuredClone(found.record)
}
const cover = (record: Record<string, unknown>) => coverRecord(record, decodeWorkshopRecord(record).broadcast)

describe('coverRecord', () => {
  it('finds every captured record to be a shape we hold, under its own hub or cover', () => {
    const { hubs, covers } = workshopCatalog()
    for (const source of [...hubs, ...covers]) {
      for (const { record } of source.records) {
        const match = cover(record)?.match
        expect(match).toMatchObject({ missing: [], extra: [], changed: [] })
        expect(match?.sources).toContain(source.label)
      }
    }
  })

  it('names every capture that shares a shape, and only those', () => {
    expect(cover(captured('covers', 'pod2-nats', 'bedTemp'))?.match?.sources)
      .toEqual(['Pod 2 cover · NATS firmware', 'Pod 5 cover · NATS firmware'])
    expect(cover(captured('hubs', 'pod3-nats', 'frzHealth'))?.match?.sources).toEqual(['Pod 3 hub · NATS firmware'])
  })

  it('says how a record differs from the closest capture', () => {
    const record = captured('hubs', 'pod3-nats', 'frzHealth') as { left: { pump: Record<string, unknown> }, fan: unknown }
    delete record.left.pump.voltage
    record.left.pump.rpm = 1200
    record.left.pump.mode = 7
    expect(cover(record)?.match).toEqual({
      sources: ['Pod 3 hub · NATS firmware'],
      missing: ['left.pump.voltage'],
      extra: ['left.pump.rpm'],
      changed: ['left.pump.mode (string → number)'],
    })
  })

  it('does not count a null as a change of kind', () => {
    const record = captured('covers', 'pod2-nats', 'capSense · empty bed') as { left: Record<string, unknown> }
    record.left.out = null
    expect(cover(record)?.match).toMatchObject({ missing: [], extra: [], changed: [] })
  })

  it('has no match for a type no capture holds, and flags a type the stream does not know', () => {
    expect(cover({ type: 'airQuality', ts: 1, co2: 400 })).toMatchObject({ type: 'airQuality', known: false, match: null, renderedBy: null })
    expect(cover(captured('covers', 'pod5-nats', 'blanketReadings'))).toMatchObject({ known: false, renderedBy: null })
    expect(cover(captured('covers', 'pod2-nats', 'sensHealth'))).toMatchObject({ known: true, renderedBy: null })
  })

  it('lists the fields normalizeFrame never reads, and none for a frame the app takes whole', () => {
    expect(cover(captured('hubs', 'pod3-nats', 'frzHealth'))?.unread).toEqual([
      'version', 'left.pump.mode', 'left.pump.voltage', 'left.pump.current', 'right.pump.mode', 'right.pump.voltage', 'right.pump.current',
    ])
    expect(cover({ type: 'frzTemp', ts: 1, left: 2500, right: 2500, amb: 2200, hs: 2600 })?.unread).toEqual([])
    expect(cover(captured('covers', 'pod2-nats', 'sensHealth'))?.unread).toBeNull()
  })

  it('counts reading one element of an array as reading the array', () => {
    const unread = cover(captured('covers', 'pod4-pod5-raw', 'bedTemp2'))?.unread
    expect(unread).not.toContain('left.temps')
    expect(unread).toContain('left.board')
  })

  it('finds the no-sensor marker in both dialects, inside arrays too', () => {
    expect(cover(captured('covers', 'pod2-nats', 'bedTemp'))?.noSensor)
      .toEqual(['left.side', 'left.out', 'left.cen', 'left.in', 'right.side', 'right.out', 'right.cen', 'right.in'])
    expect(cover(captured('covers', 'pod4-pod5-raw', 'bedTemp2'))?.noSensor).toEqual(['left.temps[3]', 'right.amb', 'right.hu'])
    expect(cover(captured('covers', 'pod5-nats', 'bedTemp'))?.noSensor).toEqual([])
  })

  it('measures each sample buffer after conversion, which is what tells a dead piezo from a live one', () => {
    const sub = cover(captured('covers', 'pod2-nats', 'piezo-sub · empty bed'))
    expect(sub).toMatchObject({ type: 'piezo-sub', known: true, renderedBy: 'Piezo waveform', spans: { left1: 3, right1: 18 } })
    const dual = cover(captured('covers', 'pod5-nats', 'piezo-dual'))
    expect(dual?.spans.left1).toBeGreaterThan(100_000)
    expect(cover(captured('covers', 'pod4-pod5-raw', 'capSense2'))?.spans).toEqual({})
  })

  it('recognises a live frame already converted from piezo-sub as the Pod 2 cover', () => {
    const [live] = decodeWorkshopRecord(captured('covers', 'pod2-nats', 'piezo-sub · empty bed')).broadcast
    expect(cover(live)).toMatchObject({
      type: 'piezo-sub',
      match: { sources: ['Pod 2 cover · NATS firmware'], missing: [], extra: [], changed: [] },
    })
  })

  it('has nothing to say about a record that decodes to nothing', () => {
    expect(coverRecord({ ts: 1 }, [])).toBeNull()
  })
})
