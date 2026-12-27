/* eslint-disable @typescript-eslint/no-explicit-any */
import { resetControlDatabase } from '@/src/temperature/tests/databaseFixture'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import type BetterSqlite3 from 'better-sqlite3'
import type { OccupancyResult } from '@/src/lib/occupancy'

// ── Shared mocks ──────────────────────────────────────────────────────────
const setPower = vi.fn(async () => {})
const connect = vi.fn(async () => {})
const setTemperature = vi.fn(async () => {})
const broadcastMutationStatus = vi.fn()
const markSideMutated = vi.fn()

vi.mock('@/src/hardware/dacMonitor.instance', () => ({
  getSharedHardwareClient: () => ({ connect, setPower, setTemperature }),
}))

vi.mock('@/src/streaming/broadcastMutationStatus', () => ({
  broadcastMutationStatus: (...args: unknown[]) => broadcastMutationStatus(...args),
}))

vi.mock('@/src/hardware/deviceStateSync', () => ({
  markSideMutated: (...args: unknown[]) => markSideMutated(...args),
}))

// Live occupancy is the presence source (replaces sleep_records). Per-side
// result is read from this mutable map so each test can shape presence.
let mockOccupancy: Record<'left' | 'right', OccupancyResult>
let occupancyFailure: unknown = null

function occ(occupied: boolean, available: boolean, classification?: OccupancyResult['classification']): OccupancyResult {
  return {
    occupied,
    available,
    classification: classification ?? (occupied ? 'person' : 'none'),
    movement: { active: occupied, peakScore: occupied ? 660 : 0 },
    level: {
      active: occupied,
      deviation: available ? (occupied ? 999 : 0) : null,
      threshold: available ? 500 : null,
      ageMs: available ? 100 : null,
      zoneDeviations: available ? (occupied ? [333, 333, 333] : [0, 0, 0]) : null,
      zones: available ? (occupied ? 3 : 0) : null,
    },
    vitals: { heartRate: null, breathingRate: null, humanRange: null },
  }
}

vi.mock('@/src/lib/occupancy', () => ({
  getOccupancy: (side: 'left' | 'right') => {
    if (occupancyFailure !== null) throw occupancyFailure
    return mockOccupancy[side]
  },
}))

// In-memory primary DB — a real sqlite so `where(side)` actually filters.
vi.mock('@/src/db', async () => {
  const BetterSqlite3 = (await import('better-sqlite3')).default
  const { drizzle } = await import('drizzle-orm/better-sqlite3')
  const schema = await import('@/src/db/schema')
  const primary = new BetterSqlite3(':memory:')
  primary.pragma('foreign_keys = ON')
  return {
    db: drizzle(primary, { schema }),
    sqlite: primary,
    closeDatabase: vi.fn(),
  }
})

import * as dbModule from '@/src/db'
import { markSessionOccupied, presenceSession, capturePresenceSession, restorePresenceSession } from '@/src/services/autoOffPresence'
import { getTemperatureController } from '@/src/temperature/instance'
import { withSideLock } from '@/src/hardware/sideLock'
import {
  startAutoOffWatcher,
  stopAutoOffWatcher,
  restartAutoOffTimers,
  cancelAutoOffTimer,
} from '@/src/services/autoOffWatcher'

const { sqlite } = dbModule as typeof dbModule & { sqlite: BetterSqlite3.Database }

const POLL_MS = 30_000

/** Existing timeout tests start after a person has occupied and left the bed. */
function startAfterBedExit(): void {
  const afterExit = mockOccupancy
  mockOccupancy = { left: occ(true, true), right: occ(true, true) }
  startAutoOffWatcher()
  mockOccupancy = afterExit
  restartAutoOffTimers()
}

function resetSchema(): void {
  resetControlDatabase(sqlite)
  sqlite.exec(`INSERT INTO device_settings (id) VALUES (1);
    INSERT INTO side_settings (side, name, auto_off_enabled, auto_off_minutes)
      VALUES ('left', 'Left', 1, 30), ('right', 'Right', 1, 30);
    INSERT INTO device_state (side, is_powered) VALUES ('left', 0), ('right', 0);`)
}

function setSideOn(side: 'left' | 'right', poweredOnAtMs: number): void {
  ;(sqlite as any)
    .prepare('UPDATE device_state SET is_powered=1, powered_on_at=? WHERE side=?')
    .run(Math.floor(poweredOnAtMs / 1000), side)
}

function setSideSettings(side: 'left' | 'right', patch: Partial<{
  autoOffEnabled: number
  autoOffMinutes: number
  alwaysOn: number
}>): void {
  const current = (sqlite as any)
    .prepare('SELECT * FROM side_settings WHERE side=?')
    .get(side)
  ;(sqlite as any)
    .prepare('UPDATE side_settings SET auto_off_enabled=?, auto_off_minutes=?, always_on=? WHERE side=?')
    .run(
      patch.autoOffEnabled ?? current.auto_off_enabled,
      patch.autoOffMinutes ?? current.auto_off_minutes,
      patch.alwaysOn ?? current.always_on,
      side,
    )
}

function setGlobalCap(hours: number | null): void {
  ;(sqlite as any)
    .prepare('UPDATE device_settings SET global_max_on_hours=? WHERE id=1')
    .run(hours)
}

function insertActiveRunOnce(side: 'left' | 'right'): void {
  ;(sqlite as any)
    .prepare(`
      INSERT INTO run_once_sessions (side, set_points, wake_time, expires_at, status)
      VALUES (?, '[]', '07:00', ?, 'active')
    `)
    .run(side, Math.floor(Date.now() / 1000) + 3600)
}

beforeEach(() => {
  vi.restoreAllMocks()
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-06-01T00:00:00Z'))
  setPower.mockClear()
  connect.mockClear()
  setTemperature.mockClear()
  broadcastMutationStatus.mockClear()
  markSideMutated.mockClear()
  occupancyFailure = null
  resetSchema()
  // Default: left powered now, presence available + empty.
  setSideOn('left', Date.now())
  mockOccupancy = { left: occ(false, true), right: occ(false, true) }
})

afterEach(async () => {
  await stopAutoOffWatcher()
  vi.useRealTimers()
})

describe('autoOffWatcher — live presence', () => {
  it('powers off a side that is reliably empty past the timeout', async () => {
    startAfterBedExit() // poll@0 stamps emptySince
    expect(setPower).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(31 * 60_000)
    expect(setPower).toHaveBeenCalledWith('left', false)
  })

  it('does NOT power off before the timeout elapses', async () => {
    startAfterBedExit()
    await vi.advanceTimersByTimeAsync(20 * 60_000)
    expect(setPower).not.toHaveBeenCalled()
  })

  it('powers off at the exact configured timeout boundary', async () => {
    setSideSettings('left', { autoOffMinutes: 1 })
    startAfterBedExit()

    await vi.advanceTimersByTimeAsync(60_000)

    expect(setPower).toHaveBeenCalledWith('left', false)
  })

  it('logs and publishes the exact successful power-off effects', async () => {
    setSideSettings('left', { autoOffMinutes: 1 })
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    startAfterBedExit()

    await vi.advanceTimersByTimeAsync(60_000)

    expect(connect).toHaveBeenCalledOnce()
    expect(setPower).toHaveBeenCalledWith('left', false)
    expect(markSideMutated).toHaveBeenCalledWith('left')
    expect(broadcastMutationStatus).toHaveBeenCalledWith('left', { targetLevel: 0 })
    expect(log).toHaveBeenCalledWith('[auto-off] Powered off left side (no presence detected)')
    const state = (sqlite as any)
      .prepare('SELECT is_powered, powered_on_at, target_temperature FROM device_state WHERE side=?')
      .get('left')
    expect(state).toEqual({ is_powered: 0, powered_on_at: null, target_temperature: null })
  })

  it('continues publishing after a best-effort DB sync failure', async () => {
    setSideSettings('left', { autoOffMinutes: 1 })
    setPower.mockImplementationOnce(async () => {
      ;(sqlite as any).exec('DROP TABLE device_state')
    })
    startAfterBedExit()

    await vi.advanceTimersByTimeAsync(60_000)

    expect(markSideMutated).toHaveBeenCalledWith('left')
    expect(broadcastMutationStatus).toHaveBeenCalledWith('left', { targetLevel: 0 })
  })

  it('logs hardware failures and does not publish a false off state', async () => {
    setSideSettings('left', { autoOffMinutes: 1 })
    connect.mockRejectedValueOnce(new Error('offline'))
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    startAfterBedExit()

    await vi.advanceTimersByTimeAsync(60_000)

    expect(error).toHaveBeenCalledWith('[auto-off] Failed to power off left:', 'offline')
    expect(broadcastMutationStatus).not.toHaveBeenCalled()
    expect(markSideMutated).toHaveBeenCalledWith('left')
  })

  it('logs the countdown start with the configured timeout', () => {
    setSideSettings('left', { autoOffMinutes: 45 })
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})

    startAfterBedExit()

    expect(log).toHaveBeenCalledWith('[auto-off] left: bed empty, auto-off in 45min if still empty')
  })

  it('logs the elapsed empty seconds when the timeout fires', async () => {
    setSideSettings('left', { autoOffMinutes: 1 })
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    startAfterBedExit()

    await vi.advanceTimersByTimeAsync(60_000)

    expect(log).toHaveBeenCalledWith(
      '[auto-off] left: empty for 60s (past 1min timeout), powering off',
    )
  })

  it('does NOT power off while the bed is occupied, however long', async () => {
    mockOccupancy.left = occ(true, true)
    startAfterBedExit()
    await vi.advanceTimersByTimeAsync(90 * 60_000)
    expect(setPower).not.toHaveBeenCalled()
  })

  it('resets the countdown when the occupant returns mid-timeout', async () => {
    startAfterBedExit()
    await vi.advanceTimersByTimeAsync(20 * 60_000) // empty 20min
    mockOccupancy.left = occ(true, true) // back in bed
    await vi.advanceTimersByTimeAsync(POLL_MS) // poll observes occupied → reset
    mockOccupancy.left = occ(false, true) // leaves again
    await vi.advanceTimersByTimeAsync(20 * 60_000) // only 20min since reset
    expect(setPower).not.toHaveBeenCalled()
  })
})

describe('autoOffWatcher — light loads (pets) read as empty', () => {
  it('powers off when only a light load remains in a sensable bed', async () => {
    mockOccupancy.left = occ(true, true, 'light')
    startAfterBedExit()
    await vi.advanceTimersByTimeAsync(31 * 60_000)
    expect(setPower).toHaveBeenCalledWith('left', false)
  })

  it('keeps counting down when a person leaves and a pet takes their place', async () => {
    mockOccupancy.left = occ(true, true)
    startAfterBedExit()
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    mockOccupancy.left = occ(true, true, 'light')
    await vi.advanceTimersByTimeAsync(31 * 60_000)
    expect(setPower).toHaveBeenCalledWith('left', false)
  })

  it('stands down for movement-only occupancy when the level signal is unsensable', async () => {
    mockOccupancy.left = occ(true, false)
    startAfterBedExit()
    await vi.advanceTimersByTimeAsync(120 * 60_000)
    expect(setPower).not.toHaveBeenCalled()
  })
})

describe('autoOffWatcher — fail-safe on unsensable presence', () => {
  it('does NOT power off when presence sensing is unavailable', async () => {
    mockOccupancy.left = occ(false, false) // empty-looking but unsensable
    startAfterBedExit()
    await vi.advanceTimersByTimeAsync(120 * 60_000)
    expect(setPower).not.toHaveBeenCalled()
  })

  it('regression (sleepypod-core-64): never reaps a just-powered side without calibration', async () => {
    mockOccupancy.left = occ(false, false)
    startAfterBedExit()
    await vi.advanceTimersByTimeAsync(35 * 60_000)
    expect(setPower).not.toHaveBeenCalled()
  })

  it('treats a thrown occupancy read as unsensable', async () => {
    occupancyFailure = new Error('sensor unavailable')
    startAfterBedExit()
    await vi.advanceTimersByTimeAsync(60 * 60_000)
    expect(setPower).not.toHaveBeenCalled()
  })
})

describe('autoOffWatcher — exemptions', () => {
  it('skips a side that is already off', async () => {
    ;(sqlite as any).prepare('UPDATE device_state SET is_powered=0, powered_on_at=NULL WHERE side=?').run('left')
    startAfterBedExit()
    await vi.advanceTimersByTimeAsync(60 * 60_000)
    expect(setPower).not.toHaveBeenCalled()
  })

  it('skips alwaysOn sides', async () => {
    setSideSettings('left', { alwaysOn: 1 })
    startAfterBedExit()
    await vi.advanceTimersByTimeAsync(60 * 60_000)
    expect(setPower).not.toHaveBeenCalled()
  })

  it('skips sides with an active run-once session', async () => {
    insertActiveRunOnce('left')
    startAfterBedExit()
    await vi.advanceTimersByTimeAsync(60 * 60_000)
    expect(setPower).not.toHaveBeenCalled()
  })

  it('does not run the per-side timer when autoOffEnabled is false', async () => {
    setSideSettings('left', { autoOffEnabled: 0 })
    startAfterBedExit()
    await vi.advanceTimersByTimeAsync(60 * 60_000)
    expect(setPower).not.toHaveBeenCalled()
  })
})

describe('autoOffWatcher — unreadable state falls back to standing down', () => {
  it('treats a side with no device_state row as unpowered', async () => {
    ;(sqlite as any).prepare('DELETE FROM device_state WHERE side=?').run('left')
    startAfterBedExit()
    await vi.advanceTimersByTimeAsync(60 * 60_000)
    expect(setPower).not.toHaveBeenCalled()
  })

  it('treats an unreadable device_state table as unpowered', async () => {
    ;(sqlite as any).exec('DROP TABLE device_state')
    startAfterBedExit()
    await vi.advanceTimersByTimeAsync(60 * 60_000)
    expect(setPower).not.toHaveBeenCalled()
  })

  it('does not exempt a side when the run-once table is unreadable', async () => {
    ;(sqlite as any).exec('DROP TABLE run_once_sessions')
    startAfterBedExit()
    await vi.advanceTimersByTimeAsync(31 * 60_000)
    expect(setPower).toHaveBeenCalledWith('left', false)
  })

  it('leaves auto-off disabled for a side with no settings row', async () => {
    ;(sqlite as any).exec('DELETE FROM side_settings')
    startAfterBedExit()
    await vi.advanceTimersByTimeAsync(60 * 60_000)
    expect(setPower).not.toHaveBeenCalled()
  })

  it('does not treat a side with no settings row as always-on', async () => {
    ;(sqlite as any).exec('DELETE FROM side_settings')
    setGlobalCap(1)
    setSideOn('left', Date.now() - 2 * 3600_000)

    startAfterBedExit()
    await stopAutoOffWatcher()

    expect(setPower).toHaveBeenCalledWith('left', false)
  })
})

describe('autoOffWatcher — per-side config lookup', () => {
  function seedSideSettings(first: 'left' | 'right', enabledSide: 'left' | 'right'): void {
    const second = first === 'left' ? 'right' : 'left'
    ;(sqlite as any).exec('DELETE FROM side_settings')
    for (const side of [first, second]) {
      ;(sqlite as any)
        .prepare(`
          INSERT INTO side_settings (side, name, auto_off_enabled, auto_off_minutes)
          VALUES (?, ?, ?, 30)
        `)
        .run(side, side, side === enabledSide ? 1 : 0)
    }
  }

  it('reads left config from the left row even when right is stored first', async () => {
    seedSideSettings('right', 'left')

    startAfterBedExit()
    await vi.advanceTimersByTimeAsync(31 * 60_000)

    expect(setPower).toHaveBeenCalledWith('left', false)
  })

  it('reads right config from the right row, not the first row', async () => {
    seedSideSettings('left', 'right')
    setSideOn('right', Date.now())

    startAfterBedExit()
    await vi.advanceTimersByTimeAsync(31 * 60_000)

    expect(setPower).toHaveBeenCalledWith('right', false)
    expect(setPower).toHaveBeenCalledTimes(1)
  })
})

describe('autoOffWatcher — global wall-clock cap', () => {
  it('fires even when presence is unsensable', async () => {
    setGlobalCap(8)
    mockOccupancy.left = occ(false, false)
    setSideOn('left', Date.now() - 9 * 3600_000) // 9h ago, past 8h cap
    startAfterBedExit()
    await vi.advanceTimersByTimeAsync(POLL_MS)
    expect(setPower).toHaveBeenCalledWith('left', false)
  })

  it('does not fire before the cap is exceeded', async () => {
    setGlobalCap(8)
    mockOccupancy.left = occ(true, true) // occupied → per-side path won't fire
    setSideOn('left', Date.now() - 2 * 3600_000) // 2h ago
    startAfterBedExit()
    await vi.advanceTimersByTimeAsync(POLL_MS)
    expect(setPower).not.toHaveBeenCalled()
  })

  it('does not fire at the exact cap boundary because the limit is strictly exceeded', async () => {
    setGlobalCap(8)
    mockOccupancy.left = occ(true, true)
    setSideOn('left', Date.now() - 8 * 3600_000)

    startAfterBedExit()
    await vi.advanceTimersByTimeAsync(0)

    expect(setPower).not.toHaveBeenCalled()
  })

  it('fires one second beyond the global cap and logs the exact reason', async () => {
    setGlobalCap(8)
    mockOccupancy.left = occ(true, true)
    setSideOn('left', Date.now() - 8 * 3600_000 - 1_000)
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})

    startAfterBedExit()
    await stopAutoOffWatcher()

    expect(setPower).toHaveBeenCalledWith('left', false)
    expect(log).toHaveBeenCalledWith(
      '[auto-off] left: global max-on cap exceeded (8h), powering off',
    )
  })

  it('disables the global cap when it is null', async () => {
    setGlobalCap(null)
    mockOccupancy.left = occ(true, true)
    setSideOn('left', Date.now() - 48 * 3600_000)

    startAfterBedExit()
    await vi.advanceTimersByTimeAsync(0)

    expect(setPower).not.toHaveBeenCalled()
  })

  it('disables the global cap when it is zero', async () => {
    setGlobalCap(0)
    mockOccupancy.left = occ(true, true)
    setSideOn('left', Date.now() - 48 * 3600_000)

    startAfterBedExit()
    await vi.advanceTimersByTimeAsync(0)

    expect(setPower).not.toHaveBeenCalled()
  })

  it('disables the global cap when it is negative', async () => {
    setGlobalCap(-1)
    mockOccupancy.left = occ(true, true)
    setSideOn('left', Date.now() - 48 * 3600_000)

    startAfterBedExit()
    await vi.advanceTimersByTimeAsync(0)

    expect(setPower).not.toHaveBeenCalled()
  })

  it('accepts exactly seven days of elapsed time as sane', async () => {
    setGlobalCap(1)
    mockOccupancy.left = occ(true, true)
    setSideOn('left', Date.now() - 7 * 86_400_000)

    startAfterBedExit()
    await stopAutoOffWatcher()

    expect(setPower).toHaveBeenCalledWith('left', false)
  })

  it('rejects elapsed time beyond seven days as suspicious', async () => {
    setGlobalCap(1)
    mockOccupancy.left = occ(true, true)
    setSideOn('left', Date.now() - 7 * 86_400_000 - 1_000)

    startAfterBedExit()
    await vi.advanceTimersByTimeAsync(0)

    expect(setPower).not.toHaveBeenCalled()
  })

  it('treats a future powered_on_at as suspicious and skips', async () => {
    setGlobalCap(8)
    mockOccupancy.left = occ(true, true)
    setSideOn('left', Date.now() + 3600_000) // 1h in the future
    startAfterBedExit()
    await vi.advanceTimersByTimeAsync(POLL_MS)
    expect(setPower).not.toHaveBeenCalled()
  })
})

describe('autoOffWatcher — power-off queued behind the side lock', () => {
  function holdSideLock(side: 'left' | 'right'): { release: () => void, held: Promise<void> } {
    let release: () => void = () => {}
    const held = withSideLock(side, () => new Promise<void>((resolve) => {
      release = resolve
    }))
    return { release: () => release(), held }
  }

  it('queues one global-cap power-off however many polls pass while the lock is held', async () => {
    setGlobalCap(8)
    mockOccupancy.left = occ(true, true)
    setSideOn('left', Date.now() - 9 * 3600_000)
    const lock = holdSideLock('left')
    await vi.advanceTimersByTimeAsync(0)

    startAfterBedExit()
    await vi.advanceTimersByTimeAsync(5 * POLL_MS)
    expect(setPower).not.toHaveBeenCalled()

    lock.release()
    await lock.held
    await vi.advanceTimersByTimeAsync(0)

    expect(setPower).toHaveBeenCalledOnce()
    expect(setPower).toHaveBeenCalledWith('left', false)
  })

  it('skips a timeout power-off when the occupant returns while it is queued', async () => {
    setSideSettings('left', { autoOffMinutes: 1 })
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const lock = holdSideLock('left')
    await vi.advanceTimersByTimeAsync(0)

    startAfterBedExit()
    await vi.advanceTimersByTimeAsync(60_000)
    mockOccupancy.left = occ(true, true)

    lock.release()
    await lock.held
    await vi.advanceTimersByTimeAsync(0)

    expect(setPower).not.toHaveBeenCalled()
    expect(broadcastMutationStatus).not.toHaveBeenCalled()
    expect(log).toHaveBeenCalledWith('[auto-off] left: power-off skipped, no longer eligible')
    expect(log).not.toHaveBeenCalledWith('[auto-off] Powered off left side (no presence detected)')
    const state = (sqlite as any).prepare('SELECT is_powered FROM device_state WHERE side=?').get('left')
    expect(state).toEqual({ is_powered: 1 })
  })

  it('skips a queued power-off when the lock holder already turned the side off', async () => {
    setSideSettings('left', { autoOffMinutes: 1 })
    const lock = holdSideLock('left')
    await vi.advanceTimersByTimeAsync(0)

    startAfterBedExit()
    await vi.advanceTimersByTimeAsync(60_000)
    ;(sqlite as any).prepare('UPDATE device_state SET is_powered=0 WHERE side=?').run('left')

    lock.release()
    await lock.held
    await vi.advanceTimersByTimeAsync(0)

    expect(setPower).not.toHaveBeenCalled()
  })

  it('skips a queued global-cap power-off when the cap is disabled while it waits', async () => {
    setGlobalCap(8)
    mockOccupancy.left = occ(true, true)
    setSideOn('left', Date.now() - 9 * 3600_000)
    const lock = holdSideLock('left')
    await vi.advanceTimersByTimeAsync(0)

    startAfterBedExit()
    await vi.advanceTimersByTimeAsync(0)
    setGlobalCap(null)

    lock.release()
    await lock.held
    await vi.advanceTimersByTimeAsync(0)

    expect(setPower).not.toHaveBeenCalled()
  })

  it('skips a queued timeout power-off when the timeout is raised while it waits', async () => {
    setSideSettings('left', { autoOffMinutes: 1 })
    const lock = holdSideLock('left')
    await vi.advanceTimersByTimeAsync(0)

    startAfterBedExit()
    await vi.advanceTimersByTimeAsync(60_000)
    setSideSettings('left', { autoOffMinutes: 30 })

    lock.release()
    await lock.held
    await vi.advanceTimersByTimeAsync(0)

    expect(setPower).not.toHaveBeenCalled()
  })

  it('skips a queued timeout power-off when its countdown is cancelled while it waits', async () => {
    setSideSettings('left', { autoOffMinutes: 1 })
    const lock = holdSideLock('left')
    await vi.advanceTimersByTimeAsync(0)

    startAfterBedExit()
    await vi.advanceTimersByTimeAsync(60_000)
    cancelAutoOffTimer('left')

    lock.release()
    await lock.held
    await vi.advanceTimersByTimeAsync(0)

    expect(setPower).not.toHaveBeenCalled()
  })

  it('restarts the countdown after a skipped power-off instead of retrying on the next poll', async () => {
    setSideSettings('left', { autoOffMinutes: 1 })
    const lock = holdSideLock('left')
    await vi.advanceTimersByTimeAsync(0)

    startAfterBedExit()
    await vi.advanceTimersByTimeAsync(60_000)
    mockOccupancy.left = occ(true, true)
    lock.release()
    await lock.held
    await vi.advanceTimersByTimeAsync(0)
    mockOccupancy.left = occ(false, true)

    await vi.advanceTimersByTimeAsync(POLL_MS)
    expect(setPower).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(setPower).toHaveBeenCalledWith('left', false)
  })

  it('does not re-check presence for a queued global-cap power-off', async () => {
    setGlobalCap(8)
    mockOccupancy.left = occ(false, false)
    setSideOn('left', Date.now() - 9 * 3600_000)
    const lock = holdSideLock('left')
    await vi.advanceTimersByTimeAsync(0)

    startAfterBedExit()
    await vi.advanceTimersByTimeAsync(0)
    mockOccupancy.left = occ(true, true)

    lock.release()
    await lock.held
    await vi.advanceTimersByTimeAsync(0)

    expect(setPower).toHaveBeenCalledWith('left', false)
  })
})

describe('autoOffWatcher — lifecycle', () => {
  it('startAutoOffWatcher is idempotent', async () => {
    const interval = vi.spyOn(globalThis, 'setInterval')
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    startAfterBedExit()
    startAfterBedExit() // no-op
    expect(interval).toHaveBeenCalledOnce()
    expect(log.mock.calls.filter(call => call[0] === '[auto-off] Watcher started (poll every 30s)')).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(31 * 60_000)
    expect(setPower).toHaveBeenCalledTimes(1)
  })

  it('stopAutoOffWatcher is safe when never started', async () => {
    const clear = vi.spyOn(globalThis, 'clearInterval')
    await expect(stopAutoOffWatcher()).resolves.toBeUndefined()
    expect(clear).not.toHaveBeenCalled()
  })

  it('restartAutoOffTimers does nothing if watcher is not running', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    expect(() => restartAutoOffTimers()).not.toThrow()
    expect(log).not.toHaveBeenCalled() // no poll ran, so no countdown was stamped
    expect(setPower).not.toHaveBeenCalled()
  })

  it('restartAutoOffTimers resets the countdown so it starts fresh', async () => {
    startAfterBedExit()
    await vi.advanceTimersByTimeAsync(20 * 60_000) // empty 20min
    restartAutoOffTimers() // resets emptySince
    await vi.advanceTimersByTimeAsync(20 * 60_000) // only 20min since reset
    expect(setPower).not.toHaveBeenCalled()
  })

  it('stop waits for an in-flight power-off and logs its exact count', async () => {
    setSideSettings('left', { autoOffMinutes: 1 })
    let release: () => void = () => {}
    setPower.mockImplementationOnce(() => new Promise<void>((resolve) => {
      release = resolve
    }))
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    startAfterBedExit()
    await vi.advanceTimersByTimeAsync(60_000)

    let stopped = false
    const stop = stopAutoOffWatcher().then(() => {
      stopped = true
    })
    await Promise.resolve()
    await Promise.resolve()
    expect(stopped).toBe(false)
    expect(log).toHaveBeenCalledWith('[auto-off] Waiting for 1 in-flight power-off(s)...')

    release()
    await stop
    expect(stopped).toBe(true)
    expect(log).toHaveBeenCalledWith('[auto-off] Watcher stopped')
  })

  it('does not announce a wait once a power-off has settled', async () => {
    setSideSettings('left', { autoOffMinutes: 1 })
    startAfterBedExit()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(setPower).toHaveBeenCalledWith('left', false)

    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    await stopAutoOffWatcher()

    expect(log).toHaveBeenCalledWith('[auto-off] Watcher stopped')
    expect(log).not.toHaveBeenCalledWith(expect.stringContaining('in-flight power-off'))
  })

  it('isolates and names an unexpected per-side evaluation error', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(Date, 'now').mockImplementationOnce(() => {
      throw new Error('clock failed')
    })

    startAfterBedExit()

    expect(error).toHaveBeenCalledWith('[auto-off] Error evaluating left:', 'clock failed')
  })
})

describe('autoOffWatcher — cancelAutoOffTimer', () => {
  it('resets a pending countdown so a later empty period starts fresh', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    startAfterBedExit()
    await vi.advanceTimersByTimeAsync(20 * 60_000)
    cancelAutoOffTimer('left') // scheduled power-on aborts the countdown
    expect(log).toHaveBeenCalledWith('[auto-off] left: countdown cancelled (scheduled power-on)')
    await vi.advanceTimersByTimeAsync(20 * 60_000)
    expect(setPower).not.toHaveBeenCalled()
  })

  it('is a no-op when no countdown is set', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    expect(() => cancelAutoOffTimer('right')).not.toThrow()
    expect(log).not.toHaveBeenCalled()
  })
})

describe('autoOffWatcher — preheating waits for a per-side occupant', () => {
  it('keeps an empty preheating side on past its timeout, then shuts down after entry and exit', async () => {
    setSideSettings('left', { autoOffMinutes: 10 })
    startAutoOffWatcher()
    await vi.advanceTimersByTimeAsync(60 * 60_000)
    expect(setPower).not.toHaveBeenCalled()

    mockOccupancy.left = occ(true, true)
    await vi.advanceTimersByTimeAsync(POLL_MS)
    mockOccupancy.left = occ(false, true)
    await vi.advanceTimersByTimeAsync(POLL_MS)
    await vi.advanceTimersByTimeAsync(10 * 60_000 - 1)
    expect(setPower).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(setPower).toHaveBeenCalledWith('left', false)
  })

  it('does not arm the other side when only one person enters and leaves', async () => {
    setSideOn('right', Date.now())
    mockOccupancy.left = occ(true, true)
    startAutoOffWatcher()
    mockOccupancy.left = occ(false, true)
    await vi.advanceTimersByTimeAsync(60 * 60_000)
    expect(setPower.mock.calls).toEqual([['left', false]])
  })

  it('gives a pet-only bed grace, then shuts down if no person arrives', async () => {
    mockOccupancy.left = occ(true, true, 'light')
    startAutoOffWatcher()
    await vi.advanceTimersByTimeAsync(60 * 60_000)
    mockOccupancy.left = occ(false, true)
    await vi.advanceTimersByTimeAsync(60 * 60_000)
    expect(setPower).toHaveBeenCalledWith('left', false)
  })

  it('forgets previous occupancy after a power cycle between polls', async () => {
    startAfterBedExit()
    await vi.advanceTimersByTimeAsync(20 * 60_000)
    setSideOn('left', Date.now()) // off/on between polls changes powered_on_at
    await vi.advanceTimersByTimeAsync(60 * 60_000)
    expect(setPower).not.toHaveBeenCalled()
  })

  it('forgets previous occupancy when a scheduled power-on cancels the timer', async () => {
    startAfterBedExit()
    await vi.advanceTimersByTimeAsync(20 * 60_000)
    cancelAutoOffTimer('left')
    await vi.advanceTimersByTimeAsync(60 * 60_000)
    expect(setPower).not.toHaveBeenCalled()
  })

  it('rejects a stale timeout queued before a new powered session', async () => {
    setSideSettings('left', { autoOffMinutes: 1 })
    startAfterBedExit()
    let release: () => void = () => {}
    const held = withSideLock('left', () => new Promise<void>((resolve) => {
      release = resolve
    }))
    await vi.advanceTimersByTimeAsync(60_000)
    setSideOn('left', Date.now())
    release()
    await held
    await vi.advanceTimersByTimeAsync(0)
    expect(setPower).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    expect(setPower).not.toHaveBeenCalled()
  })

  it('stands down after a watcher restart until someone is observed again', async () => {
    startAfterBedExit()
    await vi.advanceTimersByTimeAsync(20 * 60_000)
    await stopAutoOffWatcher()
    startAutoOffWatcher()
    await vi.advanceTimersByTimeAsync(60 * 60_000)
    expect(setPower).not.toHaveBeenCalled()
  })

  it('still enforces the global cap before anyone enters', async () => {
    setGlobalCap(1)
    startAutoOffWatcher()
    await vi.advanceTimersByTimeAsync(61 * 60_000)
    expect(setPower).toHaveBeenCalledWith('left', false)
  })

  it('requires a new full empty interval after sensing becomes available again', async () => {
    setSideSettings('left', { autoOffMinutes: 10 })
    startAfterBedExit()
    await vi.advanceTimersByTimeAsync(9 * 60_000)
    mockOccupancy.left = occ(false, false)
    await vi.advanceTimersByTimeAsync(20 * 60_000)
    mockOccupancy.left = occ(false, true)
    await vi.advanceTimersByTimeAsync(POLL_MS)
    await vi.advanceTimersByTimeAsync(10 * 60_000 - 1)
    expect(setPower).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(setPower).toHaveBeenCalledWith('left', false)
  })
})

describe('autoOffWatcher — review regressions', () => {
  it.each(['disabled', 'always-on', 'run-once'] as const)(
    'remembers an occupant while %s exempts the timer',
    async (exemption) => {
      setSideSettings('left', { autoOffMinutes: 1 })
      if (exemption === 'disabled') setSideSettings('left', { autoOffEnabled: 0 })
      if (exemption === 'always-on') setSideSettings('left', { alwaysOn: 1 })
      if (exemption === 'run-once') insertActiveRunOnce('left')
      mockOccupancy.left = occ(true, true)
      startAutoOffWatcher()
      mockOccupancy.left = occ(false, true)
      await vi.advanceTimersByTimeAsync(2 * 60_000)
      expect(setPower).not.toHaveBeenCalled()

      setSideSettings('left', { autoOffEnabled: 1, alwaysOn: 0 })
      sqlite.exec('DELETE FROM run_once_sessions')
      restartAutoOffTimers()
      await vi.advanceTimersByTimeAsync(60_000)
      expect(setPower).toHaveBeenCalledWith('left', false)
    },
  )

  it('does not arm preheating from movement retained before level sensing recovers', async () => {
    mockOccupancy.left = occ(true, false)
    startAutoOffWatcher()
    await vi.advanceTimersByTimeAsync(POLL_MS)
    mockOccupancy.left = occ(false, true)
    await vi.advanceTimersByTimeAsync(60 * 60_000)
    expect(setPower).not.toHaveBeenCalled()
  })

  it('resets occupancy for a successful off/on cycle within the same stored second', async () => {
    startAfterBedExit()
    const controller = getTemperatureController()
    await controller.powerOff('left')
    await controller.setManual('left', 80)
    expect(sqlite.prepare('SELECT powered_on_at FROM device_state WHERE side = ?').get('left'))
      .toEqual({ powered_on_at: Math.floor(Date.now() / 1000) })
    setPower.mockClear()
    await vi.advanceTimersByTimeAsync(60 * 60_000)
    expect(setPower).not.toHaveBeenCalled()
  })

  it.each(['connect', 'command'] as const)('retries an empty-bed shutdown after a %s failure and firmware resync', async (failure) => {
    setSideSettings('left', { autoOffMinutes: 1 })
    if (failure === 'connect') connect.mockRejectedValueOnce(new Error('offline'))
    else setPower.mockRejectedValueOnce(new Error('write failed'))
    startAfterBedExit()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(sqlite.prepare('SELECT is_powered FROM device_state WHERE side = ?').get('left'))
      .toEqual({ is_powered: 0 })
    // Poll sees the optimistic DB-off before firmware reports the still-on bed.
    await vi.advanceTimersByTimeAsync(POLL_MS)
    setSideOn('left', Date.now())
    setPower.mockClear()
    await vi.advanceTimersByTimeAsync(2 * 60_000)
    expect(setPower).toHaveBeenCalledExactlyOnceWith('left', false)
  })

  it('does not carry failed-shutdown evidence into a subsequent explicit power-on', async () => {
    setSideSettings('left', { autoOffMinutes: 1 })
    setPower.mockRejectedValueOnce(new Error('write failed'))
    startAfterBedExit()
    await vi.advanceTimersByTimeAsync(60_000)
    setSideOn('left', Date.now()) // firmware sync restores on before the user acts
    await getTemperatureController().setManual('left', 80)
    setPower.mockClear()
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    expect(setPower).not.toHaveBeenCalled()
  })
})

describe('autoOffWatcher — bounded preheat grace', () => {
  it('starts the existing 10-minute countdown after one hour without an occupant', async () => {
    setSideSettings('left', { autoOffMinutes: 10 })
    startAutoOffWatcher()
    await vi.advanceTimersByTimeAsync(70 * 60_000 - 1)
    expect(setPower).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(setPower).toHaveBeenCalledExactlyOnceWith('left', false)
  })

  it('uses the original power-on time after a restart during preheating', async () => {
    setSideSettings('left', { autoOffMinutes: 10 })
    startAutoOffWatcher()
    await vi.advanceTimersByTimeAsync(50 * 60_000)
    await stopAutoOffWatcher()
    startAutoOffWatcher()
    await vi.advanceTimersByTimeAsync(20 * 60_000)
    expect(setPower).toHaveBeenCalledWith('left', false)
  })

  it('restarts the empty countdown after a restart past the grace period', async () => {
    setSideSettings('left', { autoOffMinutes: 10 })
    setSideOn('left', Date.now() - 2 * 3600_000)
    startAutoOffWatcher()
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(setPower).toHaveBeenCalledWith('left', false)
  })

  it('does not extend grace when a temperature adjustment refreshes the target', async () => {
    setSideSettings('left', { autoOffMinutes: 10 })
    startAutoOffWatcher()
    await vi.advanceTimersByTimeAsync(50 * 60_000)
    await getTemperatureController().setManual('left', 80)
    await vi.advanceTimersByTimeAsync(20 * 60_000)
    expect(setPower).toHaveBeenCalledWith('left', false)
  })

  it('does not turn unavailable presence into an empty reading after grace', async () => {
    setSideSettings('left', { autoOffMinutes: 10 })
    mockOccupancy.left = occ(false, false)
    startAutoOffWatcher()
    await vi.advanceTimersByTimeAsync(120 * 60_000)
    expect(setPower).not.toHaveBeenCalled()
    mockOccupancy.left = occ(false, true)
    await vi.advanceTimersByTimeAsync(POLL_MS + 10 * 60_000)
    expect(setPower).toHaveBeenCalledWith('left', false)
  })

  it.each(['is_powered', 'powered_on_at'])('preserves entry evidence after a failed %s read', async (field) => {
    setSideSettings('left', { autoOffMinutes: 1 })
    startAfterBedExit()
    const prepare = sqlite.prepare.bind(sqlite)
    const spy = vi.spyOn(sqlite, 'prepare').mockImplementation((sql: string) => {
      if (sql.includes('device_state') && sql.includes(field) && sql.startsWith('select')) throw new Error('busy')
      return prepare(sql)
    })
    await vi.advanceTimersByTimeAsync(POLL_MS)
    spy.mockRestore()
    await vi.advanceTimersByTimeAsync(POLL_MS + 60_000)
    expect(setPower).toHaveBeenCalledWith('left', false)
  })

  it('times out a brief auto-on occupant who leaves before the next watcher poll', async () => {
    setSideSettings('left', { autoOffMinutes: 1 })
    markSessionOccupied('left', Date.now())
    startAutoOffWatcher()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(setPower).toHaveBeenCalledWith('left', false)
  })

  it('uses the sleeper occupancy and timeout for a followed zone with auto-off disabled', async () => {
    sqlite.exec('UPDATE device_settings SET bed_mode=\'solo-left\', unused_zone_mode=\'follow\'')
    setSideSettings('left', { autoOffMinutes: 1 })
    setSideSettings('right', { autoOffEnabled: 0 })
    setSideOn('right', Date.now())
    mockOccupancy.left = occ(true, true)
    startAutoOffWatcher()
    await vi.advanceTimersByTimeAsync(80 * 60_000)
    expect(setPower).not.toHaveBeenCalled()
    mockOccupancy.left = occ(false, true)
    await vi.advanceTimersByTimeAsync(POLL_MS + 60_000)
    expect(setPower).toHaveBeenCalledWith('left', false)
    expect(setPower).toHaveBeenCalledWith('right', false)
  })

  it('gives independent zones their own occupancy and timeout policy', async () => {
    sqlite.exec('UPDATE device_settings SET bed_mode=\'solo-left\', unused_zone_mode=\'independent\'')
    setSideSettings('left', { autoOffMinutes: 1 })
    setSideSettings('right', { autoOffEnabled: 0 })
    setSideOn('right', Date.now())
    mockOccupancy.left = occ(true, true)
    startAutoOffWatcher()
    mockOccupancy.left = occ(false, true)
    await vi.advanceTimersByTimeAsync(80 * 60_000)
    expect(setPower.mock.calls).toEqual([['left', false]])
  })
})

describe('autoOffWatcher — review regressions', () => {
  it('enforces the global cap through a failed presence-config read and locked recheck', async () => {
    setGlobalCap(1)
    setSideOn('left', Date.now() - 2 * 3600_000)
    const prepare = sqlite.prepare.bind(sqlite)
    vi.spyOn(sqlite, 'prepare').mockImplementation((sql: string) => {
      if (sql.startsWith('select') && sql.includes('side_settings')) throw new Error('busy')
      return prepare(sql)
    })
    startAutoOffWatcher()
    await vi.advanceTimersByTimeAsync(POLL_MS)
    expect(setPower).toHaveBeenCalledExactlyOnceWith('left', false)
  })

  it('suppresses presence shutdown while its settings cannot be read', async () => {
    setSideSettings('left', { autoOffMinutes: 1 })
    startAfterBedExit()
    const prepare = sqlite.prepare.bind(sqlite)
    const spy = vi.spyOn(sqlite, 'prepare').mockImplementation((sql: string) => {
      if (sql.startsWith('select') && sql.includes('side_settings')) throw new Error('busy')
      return prepare(sql)
    })
    await vi.advanceTimersByTimeAsync(2 * 60_000)
    expect(setPower).not.toHaveBeenCalled()
    spy.mockRestore()
    await vi.advanceTimersByTimeAsync(POLL_MS + 60_000)
    expect(setPower).toHaveBeenCalledWith('left', false)
  })

  it('binds a brief auto-on occupant after its timestamp read recovers', async () => {
    setSideSettings('left', { autoOffMinutes: 1 })
    markSessionOccupied('left', null)
    const prepare = sqlite.prepare.bind(sqlite)
    const spy = vi.spyOn(sqlite, 'prepare').mockImplementation((sql: string) => {
      if (sql.startsWith('select') && sql.includes('powered_on_at')) throw new Error('busy')
      return prepare(sql)
    })
    startAutoOffWatcher()
    await vi.advanceTimersByTimeAsync(POLL_MS)
    spy.mockRestore()
    await vi.advanceTimersByTimeAsync(POLL_MS + 60_000)
    expect(setPower).toHaveBeenCalledWith('left', false)
  })

  it('waits for a non-null timestamp before binding auto-on evidence', async () => {
    setSideSettings('left', { autoOffMinutes: 1 })
    markSessionOccupied('left', null)
    sqlite.exec('UPDATE device_state SET powered_on_at=NULL WHERE side=\'left\'')
    startAutoOffWatcher()
    expect(presenceSession.identityPending.left).toBe(true)
    setSideOn('left', Date.now())
    await vi.advanceTimersByTimeAsync(POLL_MS + 60_000)
    expect(setPower).toHaveBeenCalledWith('left', false)
  })

  it('does not repair an old recovery after an explicit off/on cycle', async () => {
    const original = Date.now() - 90 * 60_000
    markSessionOccupied('left', original)
    presenceSession.recoveryStartedAt.left = original
    await getTemperatureController().powerOff('left')
    await withSideLock('left', () => getTemperatureController().powerOnLocked('left', 72))
    startAutoOffWatcher()
    expect(presenceSession.recoveryStartedAt.left).toBeNull()
    expect(presenceSession.occupiedSincePowerOn.left).toBe(false)
    expect(sqlite.prepare('SELECT powered_on_at FROM device_state WHERE side=\'left\'').get())
      .toEqual({ powered_on_at: Date.now() / 1000 })
  })

  it('discards recovered entry evidence when the occupancy source changes during a stall', async () => {
    setSideSettings('left', { autoOffMinutes: 1 })
    setSideOn('right', Date.now())
    markSessionOccupied('right', Date.now())
    const snapshot = capturePresenceSession('right', Date.now())
    sqlite.exec('UPDATE device_settings SET bed_mode=\'solo-left\', unused_zone_mode=\'follow\'')
    restorePresenceSession('right', snapshot, Date.now())
    startAutoOffWatcher()
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    expect(setPower).not.toHaveBeenCalled()
  })

  it.each([true, false])('repairs a failed recovery mirror without granting new grace (occupied=%s)', async (occupied) => {
    setSideSettings('left', { autoOffMinutes: 1 })
    const original = Date.now() - 90 * 60_000
    if (occupied) markSessionOccupied('left', original)
    const snapshot = capturePresenceSession('left', original)
    restorePresenceSession('left', snapshot, original)
    presenceSession.recoveryStartedAt.left = original
    sqlite.exec('UPDATE device_state SET is_powered=0, powered_on_at=NULL WHERE side=\'left\'')
    startAutoOffWatcher()
    await vi.advanceTimersByTimeAsync(POLL_MS)
    expect(presenceSession.recoveryStartedAt.left).toBe(original)
    setSideOn('left', Date.now()) // firmware resync assigns a fresh clock
    const prepare = sqlite.prepare.bind(sqlite)
    const spy = vi.spyOn(sqlite, 'prepare').mockImplementation((sql: string) => {
      if (sql.startsWith('update') && sql.includes('powered_on_at')) throw new Error('busy')
      return prepare(sql)
    })
    await vi.advanceTimersByTimeAsync(POLL_MS)
    expect(presenceSession.recoveryStartedAt.left).toBe(original)
    spy.mockRestore()
    await vi.advanceTimersByTimeAsync(POLL_MS)
    expect(presenceSession.recoveryStartedAt.left).toBeNull()
    expect(sqlite.prepare('SELECT powered_on_at FROM device_state WHERE side=\'left\'').get())
      .toEqual({ powered_on_at: original / 1000 })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(setPower).toHaveBeenCalledExactlyOnceWith('left', false)
  })
})
