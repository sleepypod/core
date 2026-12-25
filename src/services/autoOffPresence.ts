import type { Side } from '@/src/hardware/types'

// Shared across module instances: schedule cancellation and the watcher must
// agree about whether this powered session has actually had an occupant.
// This evidence is intentionally not persisted: after an app restart, wait
// for live occupancy again rather than risk shutting down an empty preheat.
const shared = globalThis as typeof globalThis & {
  __autoOffPresence?: {
    emptySince: Record<Side, number | null>
    occupiedSincePowerOn: Record<Side, boolean>
    sessionStartedAt: Record<Side, number | null>
    // The optimistic DB-off is not proof that the hardware accepted shutdown.
    shutdownUnconfirmed: Record<Side, boolean>
  }
}
export const presenceSession = shared.__autoOffPresence ??= {
  emptySince: { left: null, right: null },
  occupiedSincePowerOn: { left: false, right: false },
  sessionStartedAt: { left: null, right: null },
  shutdownUnconfirmed: { left: false, right: false },
}

/** Clear entry evidence at a session boundary or watcher restart. */
export function resetPresenceSession(side: Side): void {
  presenceSession.emptySince[side] = null
  presenceSession.occupiedSincePowerOn[side] = false
  presenceSession.sessionStartedAt[side] = null
  presenceSession.shutdownUnconfirmed[side] = false
}
