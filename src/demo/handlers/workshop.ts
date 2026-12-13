import type { DemoHandlers } from '../types'

// The workshop decodes records with the pod's own stream code, which the demo
// does not run, so the demo has no payloads to offer and decodes nothing.
export const workshop: DemoHandlers<'workshop'> = {
  catalog: () => ({ hubs: [], covers: [], live: { rates: {}, undecoded: null } }),

  decode: ({ records }) => records.map(() => ({
    wireBytes: 0, payloadB64: '', broadcast: [], normalized: [], coverage: null, error: 'Records are decoded on a pod, not in the demo',
  })),
}
