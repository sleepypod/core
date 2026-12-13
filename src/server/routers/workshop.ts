import { z } from 'zod'
import { publicProcedure, router } from '@/src/server/trpc'
import { coverRecord } from '@/src/streaming/payloadCoverage'
import { getLatestSensorFrames, getNatsSourceStats, getSensorFrameRates } from '@/src/streaming/piezoStream'
import { decodeWorkshopRecord, withLiveSource, workshopCatalog } from '@/src/streaming/payloadWorkshop'

const record = z.record(z.string(), z.unknown())
const source = z.object({
  id: z.string(),
  label: z.string(),
  note: z.string(),
  quirks: z.array(z.string()),
  capture: z.string(),
  records: z.array(z.object({ id: z.string(), label: z.string(), record })),
})
const coverage = z.object({
  type: z.string(),
  known: z.boolean(),
  match: z.object({
    sources: z.array(z.string()),
    missing: z.array(z.string()),
    extra: z.array(z.string()),
    changed: z.array(z.string()),
  }).nullable(),
  unread: z.array(z.string()).nullable(),
  noSensor: z.array(z.string()),
  spans: z.record(z.string(), z.number()),
  renderedBy: z.string().nullable(),
})

export const workshopRouter = router({
  /**
   * Field payloads per hub and per cover, plus this pod's latest frames. `live`
   * says how often each frame type is arriving, and how many NATS messages
   * decoded to nothing (null when the pod is not reading NATS).
   */
  catalog: publicProcedure
    .meta({ openapi: { method: 'GET', path: '/workshop/catalog', protect: false, tags: ['System'] } })
    .input(z.object({}))
    .output(z.object({
      hubs: z.array(source),
      covers: z.array(source),
      live: z.object({
        rates: z.record(z.string(), z.object({ hz: z.number().nullable(), seenAt: z.number() })),
        undecoded: z.number().nullable(),
      }),
    }))
    .query(() => ({
      ...withLiveSource(workshopCatalog(), getLatestSensorFrames()),
      live: { rates: getSensorFrameRates(), undecoded: getNatsSourceStats()?.decodeFailures ?? null },
    })),

  /**
   * Decode edited records the way live ones are decoded, one result per
   * record in order. A record that cannot be encoded reports why instead of
   * failing the rest. `coverage` says how much of the record the app
   * understands. Nothing is stored or broadcast.
   */
  decode: publicProcedure
    .meta({ openapi: { method: 'POST', path: '/workshop/decode', protect: false, tags: ['System'] } })
    .input(z.object({ records: z.array(record).max(32) }).strict())
    .output(z.array(z.object({
      wireBytes: z.number(),
      payloadB64: z.string(),
      broadcast: z.array(record),
      normalized: z.array(record),
      coverage: coverage.nullable(),
      error: z.string().nullable(),
    })))
    .mutation(({ input }) => input.records.map((rec) => {
      try {
        const decoded = decodeWorkshopRecord(rec)
        return { ...decoded, coverage: coverRecord(rec, decoded.broadcast), error: null }
      }
      catch (error) {
        return { wireBytes: 0, payloadB64: '', broadcast: [], normalized: [], coverage: null, error: error instanceof Error ? error.message : 'Could not encode the record' }
      }
    })),
})
