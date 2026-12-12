import { z } from 'zod'
import { publicProcedure, router } from '@/src/server/trpc'
import { getLatestSensorFrames } from '@/src/streaming/piezoStream'
import { decodeWorkshopRecord, withLiveSource, workshopCatalog } from '@/src/streaming/payloadWorkshop'

const record = z.record(z.string(), z.unknown())
const source = z.object({
  id: z.string(),
  label: z.string(),
  note: z.string(),
  capture: z.string(),
  records: z.array(z.object({ id: z.string(), label: z.string(), record })),
})

export const workshopRouter = router({
  /** Field payloads per hub and per cover, plus this pod's latest frames. */
  catalog: publicProcedure
    .meta({ openapi: { method: 'GET', path: '/workshop/catalog', protect: false, tags: ['System'] } })
    .input(z.object({}))
    .output(z.object({ hubs: z.array(source), covers: z.array(source) }))
    .query(() => withLiveSource(workshopCatalog(), getLatestSensorFrames())),

  /**
   * Decode edited records the way live ones are decoded, one result per
   * record in order. A record that cannot be encoded reports why instead of
   * failing the rest. Nothing is stored or broadcast.
   */
  decode: publicProcedure
    .meta({ openapi: { method: 'POST', path: '/workshop/decode', protect: false, tags: ['System'] } })
    .input(z.object({ records: z.array(record).max(32) }).strict())
    .output(z.array(z.object({
      wireBytes: z.number(),
      broadcast: z.array(record),
      normalized: z.array(record),
      error: z.string().nullable(),
    })))
    .mutation(({ input }) => input.records.map((rec) => {
      try {
        return { ...decodeWorkshopRecord(rec), error: null }
      }
      catch (error) {
        return { wireBytes: 0, broadcast: [], normalized: [], error: error instanceof Error ? error.message : 'Could not encode the record' }
      }
    })),
})
