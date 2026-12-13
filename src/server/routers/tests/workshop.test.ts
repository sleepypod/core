// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

const stream = vi.hoisted(() => ({
  latest: [] as Record<string, unknown>[],
  rates: {} as Record<string, { hz: number | null, seenAt: number }>,
  nats: null as { decodeFailures: number } | null,
}))

vi.mock('@/src/streaming/piezoStream', async () => ({
  ...await vi.importActual('@/src/streaming/piezoStream'),
  getLatestSensorFrames: () => stream.latest,
  getSensorFrameRates: () => stream.rates,
  getNatsSourceStats: () => stream.nats,
}))

const { workshopRouter } = await import('@/src/server/routers/workshop')
const { decodeSensorFrames } = await import('@/src/streaming/piezoStream')
const caller = workshopRouter.createCaller({})

beforeEach(() => {
  stream.latest = []
  stream.rates = {}
  stream.nats = null
})

describe('workshop router', () => {
  it('lists the captured hubs and covers, and adds this pod once it has streamed frames', async () => {
    const quiet = await caller.catalog({})
    expect(quiet.hubs.map(h => h.id)).toEqual(['pod3-nats', 'pod5-nats', 'pod4-pod5-raw'])
    expect(quiet.covers.map(c => c.id)).toEqual(['pod2-nats', 'pod5-nats', 'pod5-j57-nats', 'pod4-pod5-raw'])

    stream.latest = [{ type: 'bedTemp2', ts: 10, mcu: 30 }, { type: 'frzTemp', ts: 11, hs: 2500 }]
    const live = await caller.catalog({})
    expect(live.covers.at(-1)).toMatchObject({ id: 'live', records: [{ id: 'bedTemp2', record: { type: 'bedTemp2', ts: 10, mcu: 30 } }] })
    expect(live.hubs.at(-1)).toMatchObject({ id: 'live', records: [{ id: 'frzTemp' }] })
  })

  it('reports how often each frame type arrives, and NATS messages that decoded to nothing', async () => {
    expect((await caller.catalog({})).live).toEqual({ rates: {}, undecoded: null })
    stream.rates = { capSense: { hz: 2, seenAt: 5000 }, bedTemp: { hz: null, seenAt: 4000 } }
    stream.nats = { decodeFailures: 3 }
    expect((await caller.catalog({})).live).toEqual({ rates: stream.rates, undecoded: 3 })
  })

  it('says how much of each record the app understands', async () => {
    const [known, unknown, nothing] = await caller.decode({ records: [
      { type: 'frzTemp', ts: 7, left: 2531, right: 2225, amb: 2237, hs: -32768 },
      { type: 'airQuality', ts: 8, co2: 400 },
      {},
    ] })
    expect(known.coverage).toEqual({
      type: 'frzTemp', known: true, unread: [], noSensor: ['hs'], spans: {}, renderedBy: 'Freezer health',
      match: { sources: ['Pod 5 hub · NATS firmware', 'Pod 4 / Pod 5 hub · .RAW firmware'], missing: [], extra: [], changed: [] },
    })
    expect(unknown.coverage).toMatchObject({ type: 'airQuality', known: false, match: null })
    expect(nothing.coverage).toBeNull()
  })

  it('returns each record as the base64 CBOR a test fixture holds', async () => {
    const record = { type: 'capSense', ts: 8, left: { out: 1, cen: 2, in: 3 }, right: { out: 4, cen: 5, in: 6 } }
    const [{ payloadB64, wireBytes }] = await caller.decode({ records: [record] })
    const bytes = Buffer.from(payloadB64, 'base64')
    expect(bytes.byteLength).toBe(wireBytes)
    expect(decodeSensorFrames(bytes)).toEqual([record])
  })

  it('decodes each record into its broadcast and normalized frames, in order', async () => {
    const [frz, cap] = await caller.decode({ records: [
      { type: 'frzTemp', ts: 7, left: 2531, right: 2225, amb: 2237, hs: -32768 },
      { type: 'capSense', ts: 8, left: { out: 1, cen: 2, in: 3 }, right: { out: 4, cen: 5, in: 6 } },
    ] })
    expect(frz.broadcast).toEqual([{ type: 'frzTemp', ts: 7, left: 2531, right: 2225, amb: 2237, hs: -32768 }])
    expect(frz.normalized).toEqual([{ type: 'frzTemp', ts: 7, left: 25.31, right: 22.25, amb: 22.37, hs: null }])
    expect(frz.wireBytes).toBeGreaterThan(0)
    expect(frz.error).toBeNull()
    expect(cap.normalized[0]).toMatchObject({ left: [1, 1, 2, 2, 3, 3], right: [4, 4, 5, 5, 6, 6] })
  })

  it('reports a record that cannot be encoded without failing the others', async () => {
    const [bad, good, empty] = await caller.decode({ records: [
      { type: 'piezo-sub', left: { samples: [-1] } },
      { type: 'frzTemp', ts: 7, left: 2531 },
      {},
    ] })
    expect(bad).toEqual({ wireBytes: 0, payloadB64: '', broadcast: [], normalized: [], coverage: null, error: 'left.samples[0] must be a whole number from 0 to 65535' })
    expect(good.broadcast).toHaveLength(1)
    expect(empty).toMatchObject({ broadcast: [], error: null })
  })

  it('refuses more records than a pairing can hold', async () => {
    await expect(caller.decode({ records: Array.from({ length: 33 }, () => ({})) })).rejects.toMatchObject({ code: 'BAD_REQUEST' })
  })
})
