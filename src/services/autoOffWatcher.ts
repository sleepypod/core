/**
 * Auto-Off Watcher Service
 *
 * Powers a side off after `autoOffMinutes` of reliable absence. Before the
 * first occupant, allow a fixed one-hour preheat grace. Uses the
 * LIVE occupancy sensor (`src/lib/occupancy.ts`) — the same signal HomeKit and
 * the web PresenceCard use — rather than the `sleep_records` table.
 *
 * Why not sleep_records: the Python sleep-detector only writes a row when a
 * session CLOSES (both entered_bed_at and left_bed_at set, entered < left).
 * While someone is in bed no row exists for the current session, so the latest
 * row is the PREVIOUS night with an hours-old left_bed_at. Deriving presence
 * from that made the watcher think the bed had been empty for hours and power a
 * just-powered side off within seconds. See sleepypod-core-64.
 *
 * Fail-safe: auto-off only acts on a POSITIVE, reliable "empty" reading. If the
 * presence signal isn't available for a side (no fresh capSense2 frame, or no
 * completed calibration — `getOccupancy().available === false`), the per-side
 * timer stands down entirely. Missing or inconsistent biometrics never trigger
 * a power-off; the global wall-clock cap remains the independent backstop.
 */

import { eq, and } from 'drizzle-orm'
import { db } from '@/src/db'
import { deviceSettings, sideSettings, deviceState, runOnceSessions } from '@/src/db/schema'
import { getTemperatureController } from '@/src/temperature/instance'
import { scheduleSourceSide } from '@/src/lib/singleSleeper'
import { getOccupancy } from '@/src/lib/occupancy'
import { presenceSession, resetPresenceSession } from './autoOffPresence'

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const PREHEAT_GRACE_MS = 60 * 60_000
const POLL_INTERVAL_MS = 30_000 // 30 seconds
const SIDES = ['left', 'right'] as const
type Side = (typeof SIDES)[number]

// ---------------------------------------------------------------------------
// Per-side empty-since state
// ---------------------------------------------------------------------------

const { emptySince, occupiedSincePowerOn, sessionStartedAt, preheatStartedAt, occupancySource, shutdownUnconfirmed } = presenceSession

let pollHandle: ReturnType<typeof setInterval> | null = null

/** Track in-flight powerOffSide() calls so shutdown can await them. */
const pendingPowerOffs = new Set<Promise<void>>()

/**
 * Sides with a power-off queued or running. The off waits on the side lock and
 * device_state stays powered until it runs, so without this every 30s poll
 * would queue another power-off behind a long-held lock.
 */
const powerOffInFlight = new Set<Side>()

/** 'timeout' = per-side presence countdown; 'cap' = global wall-clock cap. */
type PowerOffReason = 'timeout' | 'cap'

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Reset a side's empty-since stamp (occupied, off, exempt, or unsensable). */
function clearEmptySince(side: Side): void {
  emptySince[side] = null
}

/** Check whether the side currently has power. */
function isSidePowered(side: Side): boolean | null {
  try {
    const [row] = db
      .select({ isPowered: deviceState.isPowered })
      .from(deviceState)
      .where(eq(deviceState.side, side))
      .limit(1)
      .all()
    return row?.isPowered ?? false
  }
  catch {
    return null
  }
}

/** Check whether a run-once session is active for this side. */
function hasActiveRunOnce(side: Side): boolean {
  try {
    const [row] = db
      .select({ id: runOnceSessions.id })
      .from(runOnceSessions)
      .where(
        and(
          eq(runOnceSessions.side, side),
          eq(runOnceSessions.status, 'active'),
        ),
      )
      .limit(1)
      .all()
    return !!row
  }
  catch {
    return false
  }
}

interface SideConfig {
  source: Side
  enabled: boolean
  minutes: number
  alwaysOn: boolean
}

/** Read auto-off config for both sides. */
function getAutoOffConfig(): Record<Side, SideConfig> | null {
  const defaults = { enabled: false, minutes: 30, alwaysOn: false }
  try {
    const rows = db.select().from(sideSettings).all()
    const [device] = db.select({ bedMode: deviceSettings.bedMode, unusedZoneMode: deviceSettings.unusedZoneMode }).from(deviceSettings).limit(1).all()
    const bed = { ...device, ...Object.fromEntries(rows.map(row => [row.side, { awayMode: row.awayMode }])) }
    const configFor = (side: Side): SideConfig => {
      const source = scheduleSourceSide(side, bed) ?? side
      const row = rows.find(r => r.side === source)
      return {
        source,
        enabled: row?.autoOffEnabled ?? defaults.enabled,
        minutes: row?.autoOffMinutes ?? defaults.minutes,
        alwaysOn: Boolean(row?.alwaysOn || rows.find(r => r.side === side)?.alwaysOn),
      }
    }
    return { left: configFor('left'), right: configFor('right') }
  }
  catch {
    return null
  }
}

/**
 * Read the global wall-clock auto-off cap (device_settings.globalMaxOnHours).
 * Returns null when disabled or on error.
 */
function getGlobalMaxOnHours(): number | null {
  try {
    const [row] = db
      .select({ globalMaxOnHours: deviceSettings.globalMaxOnHours })
      .from(deviceSettings)
      .limit(1)
      .all()
    return row?.globalMaxOnHours ?? null
  }
  catch {
    return null
  }
}

/** Read poweredOnAt (ms epoch) for a side, or null. */
function getPoweredOnAtMs(side: Side): number | null | undefined {
  try {
    const [row] = db
      .select({ poweredOnAt: deviceState.poweredOnAt })
      .from(deviceState)
      .where(eq(deviceState.side, side))
      .limit(1)
      .all()
    const v = row?.poweredOnAt
    if (!v) return null
    return v instanceof Date ? v.getTime() : (v as number) * 1000
  }
  catch {
    return undefined
  }
}

/**
 * Live presence for a side. Returns:
 *   'occupied'    — a person is in bed with available level sensing
 *   'empty'       — reliably sensed empty (level signal evaluable, not occupied),
 *                   or occupied by a light load only (a pet) — see
 *                   `OccupancyClassification`; a cat must not hold the bed on
 *   'unsensable'  — presence can't be sensed; auto-off must stand down
 */
function presenceState(side: Side): 'occupied' | 'empty' | 'unsensable' {
  try {
    const occ = getOccupancy(side)
    if (!occ.available) return 'unsensable'
    return occ.classification === 'person' ? 'occupied' : 'empty'
  }
  catch {
    // Treat any failure to read presence as unsensable — fail safe.
    return 'unsensable'
  }
}

/** Whether the side has been powered longer than the global wall-clock cap. */
function isGlobalCapExceeded(side: Side, globalMaxOnHours: number | null): boolean {
  if (globalMaxOnHours == null || globalMaxOnHours <= 0) return false
  const poweredOnAtMs = getPoweredOnAtMs(side)
  if (poweredOnAtMs == null) return false
  const msSincePowerOn = Date.now() - poweredOnAtMs
  // Clock-sanity guard: skip the cap if poweredOnAt is in the future
  // (NTP reset, clock drift). The 7-day upper bound protects against a
  // stale row from a pre-2024 clock-seeded migration.
  const suspicious = msSincePowerOn < 0 || msSincePowerOn > 7 * 86_400_000
  return !suspicious && msSincePowerOn > globalMaxOnHours * 3600_000
}

/** Entry arms the timer immediately; otherwise allow one fixed preheat hour. */
function mayStartEmptyCountdown(side: Side): boolean {
  const start = preheatStartedAt[side]
  return occupiedSincePowerOn[side] || (start != null && Date.now() - start >= PREHEAT_GRACE_MS)
}

/** Whether a reliably-empty side has been empty for its full timeout. */
function isEmptyTimeoutElapsed(side: Side, minutes: number): boolean {
  const since = emptySince[side]
  return mayStartEmptyCountdown(side)
    && sessionStartedAt[side] === getPoweredOnAtMs(side)
    && since != null && Date.now() - since >= minutes * 60_000
}

/**
 * Re-check, under the side lock, that the power-off is still warranted: the
 * decision was made before queueing, and the side's state, its settings, or
 * the countdown (restartAutoOffTimers / cancelAutoOffTimer) may have changed
 * while it waited. The global cap fires regardless of presence.
 */
function isStillEligible(side: Side, reason: PowerOffReason): boolean {
  if (isSidePowered(side) !== true || hasActiveRunOnce(side)) return false
  const cfg = getAutoOffConfig()?.[side]
  if (cfg && (cfg.alwaysOn || hasActiveRunOnce(cfg.source))) return false
  if (reason === 'cap') return isGlobalCapExceeded(side, getGlobalMaxOnHours())
  if (!cfg) return false
  return cfg.enabled
    && occupancySource[side] === cfg.source
    && presenceState(cfg.source) === 'empty'
    && isEmptyTimeoutElapsed(side, cfg.minutes)
}

/** Power off a side through the temperature controller. */
async function powerOffSide(side: Side, reason: PowerOffReason): Promise<void> {
  try {
    let eligible = false
    await getTemperatureController().powerOff(side, () => (eligible = isStillEligible(side, reason)))
    if (eligible) {
      console.log(`[auto-off] Powered off ${side} side (no presence detected)`)
    }
    else {
      console.log(`[auto-off] ${side}: power-off skipped, no longer eligible`)
    }
  }
  catch (error) {
    console.error(
      `[auto-off] Failed to power off ${side}:`,
      error instanceof Error ? error.message : error,
    )
  }
}

/**
 * Fire powerOffSide and track the promise so shutdown can await it. A timeout
 * off keeps emptySince until its locked re-check, so a settings change or a
 * cancelled countdown while it is queued still stops it.
 */
function firePowerOff(side: Side, reason: PowerOffReason): void {
  powerOffInFlight.add(side)
  const p = powerOffSide(side, reason).finally(() => {
    clearEmptySince(side)
    powerOffInFlight.delete(side)
    pendingPowerOffs.delete(p)
  })
  pendingPowerOffs.add(p)
}

// ---------------------------------------------------------------------------
// Core poll logic
// ---------------------------------------------------------------------------

function evaluateSide(
  side: Side,
  config: Record<Side, SideConfig>,
  globalMaxOnHours: number | null,
): void {
  const cfg = config[side]

  // A power-off is already queued; it re-checks eligibility once it runs.
  if (powerOffInFlight.has(side)) return

  // Read failures are not session boundaries. Keep entry evidence but require
  // another continuous empty interval once reads recover.
  const powered = isSidePowered(side)
  let startedAt = getPoweredOnAtMs(side)
  if (powered === null || startedAt === undefined) {
    clearEmptySince(side)
    return
  }

  // Side already off — nothing to evaluate for either cap
  if (!powered) {
    // The controller marks the DB off before commanding hardware. A failed
    // write must not erase the entry evidence needed to retry after sync.
    if (!shutdownUnconfirmed[side] && presenceSession.recoveryStartedAt[side] == null) resetPresenceSession(side)
    return
  }

  // Hardware recovery can succeed while its DB mirror fails. Once firmware
  // confirms power, repair the original clock without issuing another command.
  const recoveredAt = presenceSession.recoveryStartedAt[side]
  if (recoveredAt != null) {
    try {
      db.update(deviceState).set({ poweredOnAt: new Date(recoveredAt) }).where(eq(deviceState.side, side)).run()
      startedAt = recoveredAt
      presenceSession.recoveryStartedAt[side] = null
    }
    catch {
      clearEmptySince(side)
      return
    }
  }
  if (presenceSession.identityPending[side] && startedAt != null) {
    sessionStartedAt[side] = startedAt
    presenceSession.identityPending[side] = false
  }

  // Catch off/on cycles between polls too. A new session must observe its
  // own occupant before an empty bed can trigger presence-based shutdown.
  if (sessionStartedAt[side] !== startedAt) {
    if (!shutdownUnconfirmed[side]) resetPresenceSession(side)
    sessionStartedAt[side] = startedAt
  }

  if (occupancySource[side] != null && occupancySource[side] !== cfg.source) {
    occupiedSincePowerOn[side] = false
    clearEmptySince(side)
  }
  occupancySource[side] = cfg.source
  if (preheatStartedAt[side] == null) {
    preheatStartedAt[side] = startedAt != null && startedAt <= Date.now() ? startedAt : Date.now()
  }

  // Record entry even while the timeout is disabled or temporarily exempt.
  const presence = presenceState(cfg.source)
  if (presence === 'occupied') occupiedSincePowerOn[side] = true

  // Run-once and always-on exempt a side from BOTH the per-side timer and
  // the global cap. Run-once is the user's explicit "keep on until X"; the
  // always-on flag is the perpetual-stay-on directive.
  if (hasActiveRunOnce(side) || hasActiveRunOnce(cfg.source) || cfg.alwaysOn) {
    clearEmptySince(side)
    return
  }

  // ── Global wall-clock cap (runs independently of presence) ───────────────
  // If a side has been powered for > globalMaxOnHours, force it off. This is
  // the safety net that fires even when the biometrics pipeline is broken or
  // presence can't be sensed at all.
  if (isGlobalCapExceeded(side, globalMaxOnHours)) {
    console.log(
      `[auto-off] ${side}: global max-on cap exceeded (${globalMaxOnHours}h), powering off`,
    )
    firePowerOff(side, 'cap')
    return
  }

  // ── Per-side presence-based auto-off ─────────────────────────────────────
  // Feature disabled for this side
  if (!cfg.enabled) {
    clearEmptySince(side)
    return
  }

  // Fail-safe: if presence can't be sensed (no fresh capSense2 frame / no
  // calibration), never auto-off on missing data. Reset the countdown so a
  // later loss of signal doesn't carry stale empty time. The global cap above
  // is the only thing that may still power a side off in this state.
  if (presence === 'unsensable') {
    clearEmptySince(side)
    return
  }

  // Live occupant — reset the countdown.
  if (presence === 'occupied') {
    clearEmptySince(side)
    return
  }

  // Preheating is intentional, but a missed bedtime must not wait forever.
  if (!mayStartEmptyCountdown(side)) return

  // presence === 'empty' and reliably sensed. Stamp the first empty observation,
  // then fire once the bed has been continuously empty for the timeout.
  const now = Date.now()
  const since = emptySince[side]
  if (since == null) {
    emptySince[side] = now
    console.log(`[auto-off] ${side}: bed empty, auto-off in ${cfg.minutes}min if still empty`)
    return
  }

  if (isEmptyTimeoutElapsed(side, cfg.minutes)) {
    console.log(
      `[auto-off] ${side}: empty for ${Math.round((now - since) / 1000)}s (past ${cfg.minutes}min timeout), powering off`,
    )
    firePowerOff(side, 'timeout')
  }
}

function poll(): void {
  const config = getAutoOffConfig()
  const globalMaxOnHours = getGlobalMaxOnHours()
  for (const side of SIDES) {
    try {
      if (config) evaluateSide(side, config, globalMaxOnHours)
      else {
        // Unknown presence settings suspend only the presence timer. The cap
        // remains independent and rechecks readable exemptions under the lock.
        clearEmptySince(side)
        if (!powerOffInFlight.has(side) && isSidePowered(side) === true
          && !hasActiveRunOnce(side) && isGlobalCapExceeded(side, globalMaxOnHours)) firePowerOff(side, 'cap')
      }
    }
    catch (error) {
      console.error(
        `[auto-off] Error evaluating ${side}:`,
        error instanceof Error ? error.message : error,
      )
    }
  }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/** Start the auto-off watcher polling loop. */
export function startAutoOffWatcher(): void {
  if (pollHandle) return // already running
  console.log('[auto-off] Watcher started (poll every 30s)')
  poll() // initial evaluation
  pollHandle = setInterval(poll, POLL_INTERVAL_MS)
}

/** Stop the watcher, clear all pending timers, and await in-flight power-offs. */
export async function stopAutoOffWatcher(): Promise<void> {
  if (pollHandle) {
    clearInterval(pollHandle)
    pollHandle = null
  }
  resetPresenceSession('left')
  resetPresenceSession('right')

  // Await any in-flight powerOffSide() calls
  if (pendingPowerOffs.size > 0) {
    console.log(`[auto-off] Waiting for ${pendingPowerOffs.size} in-flight power-off(s)...`)
    await Promise.allSettled([...pendingPowerOffs])
  }

  console.log('[auto-off] Watcher stopped')
}

/**
 * Re-evaluate after a settings change. Resets the empty-since countdown for
 * both sides so a freshly-changed timeout/enable starts clean, then polls.
 * Called when autoOffEnabled / autoOffMinutes / globalMaxOnHours is updated.
 */
export function restartAutoOffTimers(): void {
  // Don't poll if watcher is not running (e.g. in CI)
  if (!pollHandle) return

  clearEmptySince('left')
  clearEmptySince('right')
  poll()
}

/**
 * Cancel the auto-off countdown for a specific side without re-evaluating.
 * Called when a scheduled power-on fires — begin a new preheating window,
 * requiring occupancy or expiration of grace before absence can power it off.
 * The saved power-on time bounds grace; cancelling cannot extend it.
 */
export function cancelAutoOffTimer(side: Side): void {
  if (emptySince[side] != null) {
    console.log(`[auto-off] ${side}: countdown cancelled (scheduled power-on)`)
  }
  resetPresenceSession(side)
}
