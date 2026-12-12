// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

const stream = vi.hoisted(() => ({ latest: [] as Record<string, unknown>[] }))

vi.mock('@/src/streaming/piezoStream', async () => ({
  ...await vi.importActual('@/src/streaming/piezoStream'),
  getLatestSensorFrames: () => stream.latest,
}))

const { workshopRouter } = await import('@/src/server/routers/workshop')
const caller = workshopRouter.createCaller({})

beforeEach(() => {
  stream.latest = []
})

describe('workshop router', () => {
  it('lists the captured pairings, and adds this pod once it has streamed frames', async () => {
    const quiet = await caller.catalog({})
    expect(quiet.map(i => i.id)).toEqual(['pod3-pod2-cover', 'pod4-pod5-raw', 'pod5-nats', 'pod5-j57'])

    stream.latest = [{ type: 'bedTemp2', ts: 10, mcu: 30 }]
    const live = await caller.catalog({})
    expect(live.at(-1)).toMatchObject({ id: 'live', records: [{ id: 'bedTemp2', record: { type: 'bedTemp2', ts: 10, mcu: 30 } }] })
  })

  it('decodes an edited record into the broadcast and normalized frames', async () => {
    const result = await caller.decode({ record: { type: 'frzTemp', ts: 7, left: 2531, right: 2225, amb: 2237, hs: -32768 } })
    expect(result.broadcast).toEqual([{ type: 'frzTemp', ts: 7, left: 2531, right: 2225, amb: 2237, hs: -32768 }])
    expect(result.normalized).toEqual([{ type: 'frzTemp', ts: 7, left: 25.31, right: 22.25, amb: 22.37, hs: null }])
    expect(result.wireBytes).toBeGreaterThan(0)
  })

  it('reports a sample that does not fit as a bad request', async () => {
    await expect(caller.decode({ record: { type: 'piezo-sub', left: { samples: [-1] } } })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'left.samples[0] must be a whole number from 0 to 65535',
    })
  })
})
