import { z } from 'zod'
import { TRPCError } from '@trpc/server'
import { publicProcedure, router } from '@/src/server/trpc'
import { getLatestSensorFrames } from '@/src/streaming/piezoStream'
import { decodeWorkshopRecord, liveInterface, workshopInterfaces } from '@/src/streaming/payloadWorkshop'

const record = z.record(z.string(), z.unknown())

export const workshopRouter = router({
  /** Field payloads per hub and cover pairing, plus this pod's latest frames. */
  catalog: publicProcedure
    .meta({ openapi: { method: 'GET', path: '/workshop/catalog', protect: false, tags: ['System'] } })
    .input(z.object({}))
    .output(z.array(z.object({
      id: z.string(),
      label: z.string(),
      note: z.string(),
      records: z.array(z.object({ id: z.string(), label: z.string(), record })),
    })))
    .query(() => {
      const live = liveInterface(getLatestSensorFrames())
      return live ? [...workshopInterfaces(), live] : workshopInterfaces()
    }),

  /** Decode one edited record the way a live one is decoded. Nothing is stored or broadcast. */
  decode: publicProcedure
    .meta({ openapi: { method: 'POST', path: '/workshop/decode', protect: false, tags: ['System'] } })
    .input(z.object({ record }).strict())
    .output(z.object({ wireBytes: z.number(), broadcast: z.array(record), normalized: z.array(record) }))
    .mutation(({ input }) => {
      try {
        return decodeWorkshopRecord(input.record)
      }
      catch (error) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: error instanceof Error ? error.message : 'Could not encode the record',
          cause: error,
        })
      }
    }),
})
