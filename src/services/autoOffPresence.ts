import type { Side } from '@/src/hardware/types'

// Shared across module instances: schedule cancellation and the watcher must
// agree about whether this powered session has actually had an occupant.
// This evidence is intentionally not persisted: after an app restart, wait
// for live occupancy again, with grace bounded by the saved power-on time.
const shared = globalThis as typeof globalThis & {
  __autoOffPresence?: {
    emptySince: Record<Side, number | null>
    occupiedSincePowerOn: Record<Side, boolean>
    sessionStartedAt: Record<Side, number | null>
    preheatStartedAt: Record<Side, number | null>
    occupancySource: Record<Side, Side | null>
    // The optimistic DB-off is not proof that the hardware accepted shutdown.
    shutdownUnconfirmed: Record<Side, boolean>
    // Auto-on observed entry but could not read the saved session identity yet.
    identityPending: Record<Side, boolean>
    // Successful hardware recovery awaiting a database clock repair.
    recoveryStartedAt: Record<Side, number | null>
  }
}
export const presenceSession = shared.__autoOffPresence ??= {
  emptySince: { left: null, right: null },
  occupiedSincePowerOn: { left: false, right: false },
  sessionStartedAt: { left: null, right: null },
  preheatStartedAt: { left: null, right: null },
  occupancySource: { left: null, right: null },
  shutdownUnconfirmed: { left: false, right: false },
  identityPending: { left: false, right: false },
  recoveryStartedAt: { left: null, right: null },
}

/** Clear entry evidence at a session boundary or watcher restart. */
export function resetPresenceSession(side: Side): void {
  presenceSession.emptySince[side] = null
  presenceSession.occupiedSincePowerOn[side] = false
  presenceSession.sessionStartedAt[side] = null
  presenceSession.preheatStartedAt[side] = null
  presenceSession.occupancySource[side] = null
  presenceSession.shutdownUnconfirmed[side] = false
  presenceSession.identityPending[side] = false
  presenceSession.recoveryStartedAt[side] = null
}

/** Snapshot a running session before a temporary safety cutoff. */
export function capturePresenceSession(side: Side, poweredOnAt: number | null) {
  return {
    poweredOnAt,
    occupied: presenceSession.occupiedSincePowerOn[side],
    source: presenceSession.occupancySource[side],
    preheatStartedAt: presenceSession.preheatStartedAt[side] ?? poweredOnAt,
  }
}

/** A recovery resumes the old session; it does not grant another preheat hour. */
export function restorePresenceSession(side: Side, snapshot: ReturnType<typeof capturePresenceSession>, poweredOnAt: number): void {
  resetPresenceSession(side)
  presenceSession.sessionStartedAt[side] = poweredOnAt
  presenceSession.preheatStartedAt[side] = snapshot.preheatStartedAt ?? poweredOnAt
  presenceSession.occupiedSincePowerOn[side] = snapshot.occupied
  presenceSession.occupancySource[side] = snapshot.source
}

/** Auto-on has already observed an occupant before its hardware command. */
export function markSessionOccupied(side: Side, poweredOnAt: number | null, source: Side = side): void {
  resetPresenceSession(side)
  presenceSession.sessionStartedAt[side] = poweredOnAt
  presenceSession.preheatStartedAt[side] = poweredOnAt ?? Date.now()
  presenceSession.occupiedSincePowerOn[side] = true
  presenceSession.occupancySource[side] = source
  // Bind once on the next successful state read; the observation is already valid.
  presenceSession.identityPending[side] = poweredOnAt == null
}
