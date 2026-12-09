/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import type BetterSqlite3 from 'better-sqlite3'
import type { DeviceStatus } from '../types'
import { PodVersion } from '../types'

vi.mock('@/src/db', async () => {
  const BetterSqlite3 = (await import('better-sqlite3')).default
  const { drizzle } = await import('drizzle-orm/better-sqlite3')
  const schema = await import('@/src/db/schema')
  const biometricsSchema = await import('@/src/db/biometrics-schema')
  const primary = new BetterSqlite3(':memory:')
  primary.pragma('foreign_keys = ON')
  const bio = new BetterSqlite3(':memory:')
  bio.pragma('foreign_keys = ON')
  return {
    db: drizzle(primary, { schema }),
    biometricsDb: drizzle(bio, { schema: biometricsSchema }),
    sqlite: primary,
    biometricsSqlite: bio,
    closeDatabase: vi.fn(),
    closeBiometricsDatabase: vi.fn(),
  }
})

import * as dbModule from '@/src/db'
import { DeviceStateSync, markSideMutated, _resetMutationStamps, _resetFirmwareSynced, getAlarmState, hasFirmwareSynced } from '../deviceStateSync'

const { sqlite, biometricsSqlite } = dbModule as typeof dbModule & {
  sqlite: BetterSqlite3.Database
  biometricsSqlite: BetterSqlite3.Database
}

function resetSchema(): void {
  ;(sqlite as any).exec(`
    DROP TABLE IF EXISTS device_state;
    CREATE TABLE device_state (
      hardware_deadline INTEGER,
      side TEXT PRIMARY KEY,
      current_temperature REAL,
      target_temperature REAL,
      is_powered INTEGER NOT NULL DEFAULT 0,
      is_alarm_vibrating INTEGER NOT NULL DEFAULT 0,
      water_level TEXT DEFAULT 'unknown',
      powered_on_at INTEGER,
      last_updated INTEGER NOT NULL DEFAULT (unixepoch())
    );
  `)
  ;(biometricsSqlite as any).exec(`
    DROP TABLE IF EXISTS water_level_readings;
    DROP TABLE IF EXISTS flow_readings;
    DROP TABLE IF EXISTS thermal_state;
    DROP TABLE IF EXISTS prime_events;
    CREATE TABLE prime_events (id INTEGER PRIMARY KEY AUTOINCREMENT, timestamp INTEGER NOT NULL);
    CREATE TABLE thermal_state (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      timestamp INTEGER NOT NULL,
      side TEXT NOT NULL,
      is_powered INTEGER NOT NULL,
      target_temp_f REAL,
      current_temp_f REAL
    );
    CREATE TABLE water_level_readings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      timestamp INTEGER NOT NULL,
      level TEXT NOT NULL,
      raw INTEGER,
      calibrated_empty INTEGER,
      calibrated_full INTEGER
    );
    CREATE TABLE flow_readings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      timestamp INTEGER NOT NULL,
      left_flowrate_cd INTEGER,
      right_flowrate_cd INTEGER,
      left_pump_rpm INTEGER NOT NULL,
      right_pump_rpm INTEGER NOT NULL
    );
  `)
}

function seedSide(side: 'left' | 'right', isPowered: boolean, targetTemp: number | null = null): void {
  ;(sqlite as any)
    .prepare(
      `INSERT INTO device_state (side, is_powered, target_temperature, powered_on_at, last_updated)
       VALUES (?, ?, ?, ?, unixepoch())
       ON CONFLICT(side) DO UPDATE SET
         is_powered = excluded.is_powered,
         target_temperature = excluded.target_temperature,
         powered_on_at = excluded.powered_on_at,
         last_updated = unixepoch()`
    )
    .run(side, isPowered ? 1 : 0, targetTemp, isPowered ? Math.floor(Date.now() / 1000) : null)
}

function readSide(side: 'left' | 'right') {
  return (sqlite as any)
    .prepare(`SELECT side, is_powered, target_temperature, current_temperature, powered_on_at FROM device_state WHERE side = ?`)
    .get(side) as { side: string, is_powered: number, target_temperature: number | null, current_temperature: number | null, powered_on_at: number | null } | undefined
}

const status = (overrides: Partial<DeviceStatus['rightSide']> & { side?: 'left' | 'right' } = {}): DeviceStatus => {
  const base: DeviceStatus['rightSide'] = {
    currentTemperature: 75,
    targetTemperature: 75,
    currentLevel: 0,
    targetLevel: 0,
    heatingDuration: 0,
  }
  return {
    leftSide: { ...base, ...(overrides.side === 'left' ? overrides : {}) },
    rightSide: { ...base, ...(overrides.side !== 'left' ? overrides : {}) },
    waterLevel: 'ok',
    isPriming: false,
    podVersion: 'H00' as DeviceStatus['podVersion'],
    sensorLabel: 'test',
  }
}

describe('DeviceStateSync — mutation freshness window', () => {
  let sync: DeviceStateSync

  beforeEach(() => {
    resetSchema()
    _resetMutationStamps()
    sync = new DeviceStateSync()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('preserves isPowered=true after setPower mutation when stale poll reports neutral', async () => {
    // Simulate setPower(right, true): mutation writes is_powered=1, target=83
    seedSide('right', true, 83)
    markSideMutated('right')

    // Stale firmware status arrives ~1s later: targetLevel=0, heatingDuration=0,
    // currentLevel=0 — the firmware hasn't picked up the new heat session yet.
    await sync.sync(status({
      side: 'right',
      currentTemperature: 81,
      targetTemperature: 75,
      currentLevel: 0,
      targetLevel: 0,
      heatingDuration: 0,
    }))

    const row = readSide('right')
    expect(row?.is_powered).toBe(1)
    expect(row?.target_temperature).toBe(83)
    expect(row?.powered_on_at).not.toBeNull()
    // Observation field should still update.
    expect(row?.current_temperature).toBe(81)
  })

  it('preserves isPowered=false after power_off when stale poll reports residual heat', async () => {
    seedSide('right', false, null)
    markSideMutated('right')

    // Stale firmware status: still showing currentLevel != 0 because the
    // heater hadn't fully wound down yet.
    await sync.sync(status({
      side: 'right',
      currentTemperature: 82,
      targetTemperature: 0,
      currentLevel: 5,
      targetLevel: 5,
      heatingDuration: 100,
    }))

    const row = readSide('right')
    expect(row?.is_powered).toBe(0)
    expect(row?.target_temperature).toBeNull()
  })

  it('observation fields (currentTemperature, waterLevel) update inside the freshness window', async () => {
    seedSide('right', true, 83)
    markSideMutated('right')

    await sync.sync(status({
      side: 'right',
      currentTemperature: 78,
      targetTemperature: 0,
      currentLevel: 0,
      targetLevel: 0,
      heatingDuration: 0,
    }))

    const row = readSide('right')
    expect(row?.current_temperature).toBe(78)
    // Powered-state fields preserved
    expect(row?.is_powered).toBe(1)
    expect(row?.target_temperature).toBe(83)
  })

  it('after the freshness window expires, sync resumes overwriting powered-state', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-05-02T20:00:00Z'))

    seedSide('right', true, 83)
    markSideMutated('right')

    // First poll within window: skip
    await sync.sync(status({
      side: 'right',
      currentLevel: 0,
      targetLevel: 0,
      heatingDuration: 0,
    }))
    expect(readSide('right')?.is_powered).toBe(1)

    // Advance past freshness window (5s default)
    vi.setSystemTime(new Date('2026-05-02T20:00:06Z'))

    // Second poll, still showing neutral firmware status — should now reconcile
    // since freshness window has expired.
    await sync.sync(status({
      side: 'right',
      currentLevel: 0,
      targetLevel: 0,
      heatingDuration: 0,
    }))

    expect(readSide('right')?.is_powered).toBe(0)
  })

  it('expires mutation freshness at exactly 5000ms', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-05-09T12:00:00Z'))
    seedSide('right', true, 83)
    markSideMutated('right')
    vi.advanceTimersByTime(5_000)

    await sync.sync(status({
      side: 'right',
      currentLevel: 0,
      targetLevel: 0,
      heatingDuration: 0,
    }))

    expect(readSide('right')).toEqual(expect.objectContaining({
      is_powered: 0,
      target_temperature: null,
      powered_on_at: null,
    }))
  })

  it('does not affect the opposite side', async () => {
    seedSide('left', true, 80)
    seedSide('right', false, null)
    markSideMutated('right') // only right is fresh

    // Firmware: left says neutral (stale-looking), right says heating.
    // Without the gate, left would flip to false; with it, right is gated
    // but left is not — left should reconcile to is_powered=false because
    // its currentLevel=0 with no fresh mutation.
    await sync.sync({
      ...status(),
      leftSide: { currentTemperature: 75, targetTemperature: 75, currentLevel: 0, targetLevel: 0, heatingDuration: 0 },
      rightSide: { currentTemperature: 75, targetTemperature: 75, currentLevel: 5, targetLevel: 5, heatingDuration: 100 },
    })

    expect(readSide('left')?.is_powered).toBe(0) // not fresh, reconciled to neutral
    expect(readSide('right')?.is_powered).toBe(0) // fresh, preserved as off
  })

  it('marks the firmware as synced only after a status is mirrored successfully', async () => {
    _resetFirmwareSynced()
    ;(sqlite as any).exec('DROP TABLE device_state')
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      await sync.sync(status({ side: 'right', currentLevel: 5, targetLevel: 5, heatingDuration: 100 }))
      expect(hasFirmwareSynced()).toBe(false)
      resetSchema()
      await sync.sync(status({ side: 'right', currentLevel: 5, targetLevel: 5, heatingDuration: 100 }))
      expect(hasFirmwareSynced()).toBe(true)
    }
    finally { error.mockRestore() }
  })

  it('without any mutation, sync writes the firmware-derived powered state directly', async () => {
    // No mutation marker — normal sync behavior.
    await sync.sync(status({
      side: 'right',
      currentLevel: 5,
      targetLevel: 5,
      heatingDuration: 100,
    }))

    const row = readSide('right')
    expect(row?.is_powered).toBe(1)
  })

  it('preserves null targetTemperature on a fresh power-off (no stale setpoint)', async () => {
    // Caller (auto-off / setPower(false)) wrote isPowered=0, target=null.
    // A stale firmware poll inside the freshness window must not resurrect
    // the previous targetTemperature.
    seedSide('right', false, null)
    markSideMutated('right')

    await sync.sync(status({
      side: 'right',
      currentTemperature: 80,
      targetTemperature: 83, // firmware still reports yesterday's setpoint briefly
      currentLevel: 0,
      targetLevel: 0,
      heatingDuration: 0,
    }))

    const row = readSide('right')
    expect(row?.is_powered).toBe(0)
    expect(row?.target_temperature).toBeNull()
  })

  it('inserts observation fields for a fresh mutation with no prior state row', async () => {
    markSideMutated('right')

    await sync.sync(status({
      side: 'right',
      currentTemperature: 80,
      targetTemperature: 78,
      currentLevel: 5,
      targetLevel: 5,
      heatingDuration: 100,
    }))

    expect(readSide('right')).toEqual(expect.objectContaining({
      current_temperature: 80,
      is_powered: 0,
      powered_on_at: null,
      target_temperature: null,
    }))
  })
})

function readWaterLevels() {
  return (biometricsSqlite as any)
    .prepare(`SELECT id, timestamp, level FROM water_level_readings ORDER BY id ASC`)
    .all() as Array<{ id: number, timestamp: number, level: string }>
}

function readFlowReadings() {
  return (biometricsSqlite as any)
    .prepare(`SELECT id, timestamp, left_flowrate_cd, right_flowrate_cd, left_pump_rpm, right_pump_rpm FROM flow_readings ORDER BY id ASC`)
    .all() as Array<{
    id: number
    timestamp: number
    left_flowrate_cd: number | null
    right_flowrate_cd: number | null
    left_pump_rpm: number
    right_pump_rpm: number
  }>
}

function setAlarmVibrating(side: 'left' | 'right', isAlarmVibrating: boolean): void {
  ;(sqlite as any)
    .prepare(
      `INSERT INTO device_state (side, is_alarm_vibrating, last_updated)
       VALUES (?, ?, unixepoch())
       ON CONFLICT(side) DO UPDATE SET is_alarm_vibrating = excluded.is_alarm_vibrating, last_updated = unixepoch()`
    )
    .run(side, isAlarmVibrating ? 1 : 0)
}

describe('DeviceStateSync — power transition stamps poweredOnAt', () => {
  let sync: DeviceStateSync

  beforeEach(() => {
    resetSchema()
    _resetMutationStamps()
    sync = new DeviceStateSync()
  })

  it('OFF→ON stamps poweredOnAt when no mutation gate is active', async () => {
    seedSide('right', false, null)

    await sync.sync(status({
      side: 'right',
      currentLevel: 5,
      targetLevel: 5,
      heatingDuration: 100,
    }))

    const row = readSide('right')
    expect(row?.is_powered).toBe(1)
    expect(row?.powered_on_at).not.toBeNull()
  })

  it('ON→OFF clears poweredOnAt', async () => {
    seedSide('right', true, 80)

    await sync.sync(status({
      side: 'right',
      currentLevel: 0,
      targetLevel: 0,
      heatingDuration: 0,
    }))

    const row = readSide('right')
    expect(row?.is_powered).toBe(0)
    expect(row?.powered_on_at).toBeNull()
  })

  it('leaves poweredOnAt null across a stable OFF→OFF poll', async () => {
    seedSide('right', false, null)

    await sync.sync(status({ side: 'right', currentLevel: 0, targetLevel: 0, heatingDuration: 0 }))

    expect(readSide('right')?.powered_on_at).toBeNull()
  })

  it('preserves poweredOnAt across a stable ON→ON poll', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-05-09T12:00:00Z'))
    seedSide('right', true, 80)
    const before = readSide('right')?.powered_on_at
    vi.advanceTimersByTime(10_000)

    await sync.sync(status({ side: 'right', currentLevel: 5, targetLevel: 5, heatingDuration: 100 }))

    expect(readSide('right')?.powered_on_at).toBe(before)
    vi.useRealTimers()
  })

  it('initial sync with no prior row treats wasPowered as false', async () => {
    // No seed; row absent
    await sync.sync(status({
      side: 'right',
      currentLevel: 5,
      targetLevel: 5,
      heatingDuration: 100,
    }))

    const row = readSide('right')
    expect(row?.is_powered).toBe(1)
    expect(row?.powered_on_at).not.toBeNull()
  })

  it('catches db errors thrown from upsertSide and logs', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    // Drop device_state table so the transaction throws
    ;(sqlite as any).exec(`DROP TABLE device_state`)

    await expect(
      sync.sync(status({
        side: 'right',
        currentLevel: 5,
        targetLevel: 5,
        heatingDuration: 100,
      }))
    ).resolves.toBeUndefined()

    expect(errSpy).toHaveBeenCalled()
    const msg = errSpy.mock.calls[0]?.[0]
    expect(String(msg)).toContain('failed to write device_state')
    errSpy.mockRestore()
  })
})

describe('DeviceStateSync — getAlarmState', () => {
  beforeEach(() => {
    resetSchema()
    _resetMutationStamps()
  })

  it('returns isAlarmVibrating per side from DB', () => {
    setAlarmVibrating('left', true)
    setAlarmVibrating('right', false)

    expect(getAlarmState()).toEqual({ left: true, right: false })
  })

  it('maps each alarm side correctly regardless of database row order', () => {
    setAlarmVibrating('right', true)
    setAlarmVibrating('left', false)

    expect(getAlarmState()).toEqual({ left: false, right: true })
  })

  it('defaults to false for sides not yet present in DB', () => {
    // No rows present at all
    expect(getAlarmState()).toEqual({ left: false, right: false })
  })

  it('falls back to {left:false,right:false} on DB error', () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    ;(sqlite as any).exec(`DROP TABLE device_state`)

    expect(getAlarmState()).toEqual({ left: false, right: false })
    expect(errSpy).toHaveBeenCalledWith(
      'getAlarmState: failed to read alarm state from DB, falling back to false:',
      expect.any(String),
    )
    errSpy.mockRestore()
  })
})

describe('DeviceStateSync — recordWaterLevel', () => {
  let sync: DeviceStateSync

  beforeEach(() => {
    resetSchema()
    _resetMutationStamps()
    sync = new DeviceStateSync()
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-05-09T12:00:00Z'))
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('writes ok on first sync, then rate-limits within 60s', async () => {
    await sync.sync(status({ side: 'right' }))
    expect(readWaterLevels().length).toBe(1)
    expect(readWaterLevels()[0]?.level).toBe('ok')

    // Within 60s window — no new write.
    vi.setSystemTime(new Date('2026-05-09T12:00:30Z'))
    await sync.sync(status({ side: 'right' }))
    expect(readWaterLevels().length).toBe(1)

    // At exactly 60s — writes again.
    vi.setSystemTime(new Date('2026-05-09T12:01:00Z'))
    await sync.sync(status({ side: 'right' }))
    expect(readWaterLevels().length).toBe(2)
  })

  it('writes "low" when waterLevel is "low"', async () => {
    const s = status({ side: 'right' })
    s.waterLevel = 'low'
    await sync.sync(s)
    const rows = readWaterLevels()
    expect(rows[0]?.level).toBe('low')
  })

  it('logs and continues when biometricsDb write fails', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    ;(biometricsSqlite as any).exec(`DROP TABLE water_level_readings`)

    await expect(sync.sync(status({ side: 'right' }))).resolves.toBeUndefined()
    expect(errSpy).toHaveBeenCalled()
    const msg = String(errSpy.mock.calls[0]?.[0] ?? '')
    expect(msg).toContain('failed to write water level')
    errSpy.mockRestore()
  })
})

describe('DeviceStateSync — recordFlowData', () => {
  let sync: DeviceStateSync

  beforeEach(() => {
    resetSchema()
    _resetMutationStamps()
    sync = new DeviceStateSync()
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-05-09T12:00:00Z'))
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  function frzHealthFrame(opts: {
    leftRpm?: number
    rightRpm?: number
    leftFlow?: number | null
    rightFlow?: number | null
  } = {}): Record<string, unknown> {
    const left: any = { pump: { rpm: opts.leftRpm ?? 100 }, temps: {} }
    const right: any = { pump: { rpm: opts.rightRpm ?? 100 }, temps: {} }
    if (opts.leftFlow !== null && opts.leftFlow !== undefined) left.temps.flowrate = opts.leftFlow
    if (opts.rightFlow !== null && opts.rightFlow !== undefined) right.temps.flowrate = opts.rightFlow
    return { left, right }
  }

  it('ignores frames missing pump/temps fields (e.g. piezo, capSense)', () => {
    sync.recordFlowData({ piezo: { samples: [] } })
    sync.recordFlowData({ left: { foo: 1 }, right: { bar: 2 } })
    sync.recordFlowData({ left: null, right: null })
    expect(readFlowReadings().length).toBe(0)
  })

  it('writes a row on the first frame and rate-limits writes within 60s', () => {
    sync.recordFlowData(frzHealthFrame({ leftFlow: 1.23, rightFlow: 1.21 }))
    expect(readFlowReadings().length).toBe(1)
    const row = readFlowReadings()[0]
    expect(row?.left_flowrate_cd).toBe(123)
    expect(row?.right_flowrate_cd).toBe(121)

    // Same minute → no second write
    vi.setSystemTime(new Date('2026-05-09T12:00:30Z'))
    sync.recordFlowData(frzHealthFrame({ leftFlow: 1.5, rightFlow: 1.5 }))
    expect(readFlowReadings().length).toBe(1)

    // At exactly 60s → writes again
    vi.setSystemTime(new Date('2026-05-09T12:01:00Z'))
    sync.recordFlowData(frzHealthFrame({ leftFlow: 1.5, rightFlow: 1.5 }))
    expect(readFlowReadings().length).toBe(2)
  })

  it('persists null flowrate when frame omits temps.flowrate', () => {
    sync.recordFlowData(frzHealthFrame({ leftFlow: null, rightFlow: null }))
    const row = readFlowReadings()[0]
    expect(row?.left_flowrate_cd).toBeNull()
    expect(row?.right_flowrate_cd).toBeNull()
  })

  it('writes RPM with null flowrate when frame has no temps key at all', () => {
    sync.recordFlowData({
      left: { pump: { rpm: 150 } },
      right: { pump: { rpm: 175 } },
    })
    const row = readFlowReadings()[0]
    expect(row?.left_pump_rpm).toBe(150)
    expect(row?.right_pump_rpm).toBe(175)
    expect(row?.left_flowrate_cd).toBeNull()
    expect(row?.right_flowrate_cd).toBeNull()
  })

  it('ignores frames where pump is null or rpm is not a finite number', () => {
    sync.recordFlowData({ left: { pump: null }, right: { pump: { rpm: 100 } } })
    sync.recordFlowData({ left: { pump: { rpm: 100 } }, right: { pump: null } })
    sync.recordFlowData({ left: { pump: { rpm: 'fast' } }, right: { pump: { rpm: 100 } } })
    sync.recordFlowData({ left: { pump: { rpm: Number.NaN } }, right: { pump: { rpm: 100 } } })
    sync.recordFlowData({ left: { pump: {} }, right: { pump: { rpm: 100 } } })
    expect(readFlowReadings().length).toBe(0)
  })

  it('logs and swallows when biometricsDb flow write fails', () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    ;(biometricsSqlite as any).exec(`DROP TABLE flow_readings`)

    sync.recordFlowData(frzHealthFrame({ leftFlow: 1.0, rightFlow: 1.0 }))
    expect(errSpy).toHaveBeenCalled()
    const msg = String(errSpy.mock.calls[0]?.[0] ?? '')
    expect(msg).toContain('failed to write flow readings')
    errSpy.mockRestore()
  })

  it('warns and swallows when the pump stall guard lookup fails', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    // device_state is the source for runStallGuard's lookup. Dropping it
    // forces the inner db.select().all() to throw.
    ;(sqlite as any).exec(`DROP TABLE device_state`)

    sync.recordFlowData(frzHealthFrame({ leftFlow: 1.0, rightFlow: 1.0 }))
    // runStallGuard is fire-and-forget; let its microtask settle.
    await Promise.resolve()
    await Promise.resolve()

    const warned = (warnSpy.mock.calls as unknown[][])
      .map(args => String(args[0] ?? ''))
      .some(m => m.includes('pump stall guard call failed'))
    expect(warned).toBe(true)
    warnSpy.mockRestore()
  })

  it('logs raw value when runStallGuard catches a non-Error throw', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const origSelect = (dbModule.db as any).select.bind(dbModule.db)
    ;(dbModule.db as any).select = () => {
      throw 'string-boom'
    }

    sync.recordFlowData(frzHealthFrame({ leftFlow: 1.0, rightFlow: 1.0 }))
    await Promise.resolve()
    await Promise.resolve()

    const matched = (warnSpy.mock.calls as unknown[][]).find(args =>
      String(args[0] ?? '').includes('pump stall guard call failed')
      && args[1] === 'string-boom',
    )
    expect(matched).toBeTruthy()
    ;(dbModule.db as any).select = origSelect
    warnSpy.mockRestore()
  })
})

describe('DeviceStateSync — flow anomaly detection', () => {
  let sync: DeviceStateSync
  let warnSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    resetSchema()
    _resetMutationStamps()
    sync = new DeviceStateSync()
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-05-09T12:00:00Z'))
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    warnSpy.mockRestore()
    vi.useRealTimers()
  })

  function frame(opts: {
    leftRpm?: number
    rightRpm?: number
    leftFlow?: number | null
    rightFlow?: number | null
  } = {}): Record<string, unknown> {
    const left: any = { pump: { rpm: opts.leftRpm ?? 0 }, temps: {} }
    const right: any = { pump: { rpm: opts.rightRpm ?? 0 }, temps: {} }
    if (opts.leftFlow !== null && opts.leftFlow !== undefined) left.temps.flowrate = opts.leftFlow
    if (opts.rightFlow !== null && opts.rightFlow !== undefined) right.temps.flowrate = opts.rightFlow
    return { left, right }
  }

  function anomalyTypes(): string[] {
    return (warnSpy.mock.calls as unknown[][])
      .map((c: unknown[]) => String(c[0] ?? ''))
      .map((s: string) => {
        const m = s.match(/\[FlowAnomaly\] (\w+)/)
        return m ? m[1] : ''
      })
      .filter(Boolean)
  }

  it('warns when pump runs but flowrate is missing (left + right)', () => {
    sync.recordFlowData(frame({ leftRpm: 100, leftFlow: null, rightRpm: 200, rightFlow: null }))
    const types = anomalyTypes()
    expect(types).toContain('left_flowrate_missing')
    expect(types).toContain('right_flowrate_missing')
    expect(warnSpy).toHaveBeenCalledWith('[FlowAnomaly] left_flowrate_missing: Left pump running at 100 RPM but flowrate unavailable')
    expect(warnSpy).toHaveBeenCalledWith('[FlowAnomaly] right_flowrate_missing: Right pump running at 200 RPM but flowrate unavailable')
  })

  it('warns for missing flow at exactly 50 RPM on either side but not at 49 RPM', () => {
    sync.recordFlowData(frame({ leftRpm: 49, leftFlow: null, rightRpm: 49, rightFlow: null }))
    expect(anomalyTypes()).not.toContain('left_flowrate_missing')
    expect(anomalyTypes()).not.toContain('right_flowrate_missing')

    sync.recordFlowData(frame({ leftRpm: 50, leftFlow: null, rightRpm: 50, rightFlow: null }))
    expect(anomalyTypes()).toContain('left_flowrate_missing')
    expect(anomalyTypes()).toContain('right_flowrate_missing')
  })

  it('warns when pump runs but flowrate is near zero', () => {
    sync.recordFlowData(frame({ leftRpm: 50, leftFlow: 0.01, rightRpm: 50, rightFlow: 0.02 }))
    const types = anomalyTypes()
    expect(types).toContain('left_pump_no_flow')
    expect(types).toContain('right_pump_no_flow')
    expect(warnSpy).toHaveBeenCalledWith('[FlowAnomaly] left_pump_no_flow: Left pump running at 50 RPM but flowrate near zero (1 cd)')
    expect(warnSpy).toHaveBeenCalledWith('[FlowAnomaly] right_pump_no_flow: Right pump running at 50 RPM but flowrate near zero (2 cd)')
  })

  it('treats exactly 5cd as non-zero flow on both sides', () => {
    sync.recordFlowData(frame({ leftRpm: 50, leftFlow: 0.05, rightRpm: 50, rightFlow: -0.05 }))
    expect(anomalyTypes()).not.toContain('left_pump_no_flow')
    expect(anomalyTypes()).not.toContain('right_pump_no_flow')
  })

  it('does NOT warn no-flow when pump is below RPM minimum', () => {
    sync.recordFlowData(frame({ leftRpm: 10, leftFlow: 0.0, rightRpm: 10, rightFlow: 0.0 }))
    expect(anomalyTypes()).not.toContain('left_pump_no_flow')
    expect(anomalyTypes()).not.toContain('right_pump_no_flow')
  })

  it('warns when left/right flow asymmetry exceeds threshold (and both above near-zero)', () => {
    // 5.0 vs 1.0 → 500cd vs 100cd, diff 400 > 300 threshold
    sync.recordFlowData(frame({ leftRpm: 100, leftFlow: 5.0, rightRpm: 100, rightFlow: 1.0 }))
    expect(anomalyTypes()).toContain('flow_asymmetry')
    expect(warnSpy).toHaveBeenCalledWith('[FlowAnomaly] flow_asymmetry: Left/right flowrate diverged: 500 vs 100 cd')
  })

  it('does not warn for exactly 300cd divergence or equal high flows', () => {
    sync.recordFlowData(frame({ leftRpm: 100, leftFlow: 4.0, rightRpm: 100, rightFlow: 1.0 }))
    sync.recordFlowData(frame({ leftRpm: 100, leftFlow: 2.0, rightRpm: 100, rightFlow: 2.0 }))
    expect(anomalyTypes()).not.toContain('flow_asymmetry')
  })

  it('requires each side to exceed 5cd before reporting asymmetry', () => {
    sync.recordFlowData(frame({ leftRpm: 100, leftFlow: 4.0, rightRpm: 100, rightFlow: 0.05 }))
    expect(anomalyTypes()).not.toContain('flow_asymmetry')
  })

  it('requires the left side to exceed, not merely equal, the 5cd asymmetry floor', () => {
    sync.recordFlowData(frame({ leftRpm: 100, leftFlow: 0.05, rightRpm: 100, rightFlow: 4.0 }))
    expect(anomalyTypes()).not.toContain('flow_asymmetry')
  })

  it('does NOT warn asymmetry when one side is near-zero', () => {
    sync.recordFlowData(frame({ leftRpm: 100, leftFlow: 5.0, rightRpm: 100, rightFlow: 0.0 }))
    // The asymmetry guard requires BOTH sides above near-zero; near-zero left is filtered
    expect(anomalyTypes()).not.toContain('flow_asymmetry')
  })

  it('warns on sudden flowrate spikes between consecutive frames', () => {
    // First frame primes prevFlow; cooldown blocks duplicate types so use distinct anomalies.
    sync.recordFlowData(frame({ leftRpm: 100, leftFlow: 1.0, rightRpm: 100, rightFlow: 1.0 }))
    // Second frame: jump by > 5.0 (500cd) — passes FLOWRATE_SUDDEN_CHANGE_CD = 500
    sync.recordFlowData(frame({ leftRpm: 100, leftFlow: 7.0, rightRpm: 100, rightFlow: 7.0 }))
    const types = anomalyTypes()
    expect(types).toContain('left_flow_spike')
    expect(types).toContain('right_flow_spike')
    expect(warnSpy).toHaveBeenCalledWith('[FlowAnomaly] left_flow_spike: Left flowrate sudden change: 100 -> 700 cd (delta 600)')
    expect(warnSpy).toHaveBeenCalledWith('[FlowAnomaly] right_flow_spike: Right flowrate sudden change: 100 -> 700 cd (delta 600)')
  })

  it('does not report an exact 500cd delta on either side', () => {
    sync.recordFlowData(frame({ leftRpm: 100, leftFlow: 1.0, rightRpm: 100, rightFlow: 1.0 }))
    sync.recordFlowData(frame({ leftRpm: 100, leftFlow: 6.0, rightRpm: 100, rightFlow: 6.0 }))
    expect(anomalyTypes()).not.toContain('left_flow_spike')
    expect(anomalyTypes()).not.toContain('right_flow_spike')
  })

  it('rate-limits repeated anomaly warnings of the same type', () => {
    sync.recordFlowData(frame({ leftRpm: 100, leftFlow: null, rightRpm: 0, rightFlow: 0.5 }))
    const before = anomalyTypes().filter(t => t === 'left_flowrate_missing').length
    expect(before).toBe(1)
    // Second emission within cooldown window
    sync.recordFlowData(frame({ leftRpm: 100, leftFlow: null, rightRpm: 0, rightFlow: 0.5 }))
    const after = anomalyTypes().filter(t => t === 'left_flowrate_missing').length
    expect(after).toBe(1)
  })

  it('emits the warning again after the cooldown window expires', () => {
    sync.recordFlowData(frame({ leftRpm: 100, leftFlow: null, rightRpm: 0, rightFlow: 0.5 }))
    expect(anomalyTypes().filter(t => t === 'left_flowrate_missing').length).toBe(1)
    // Advance past the 5-min cooldown
    vi.setSystemTime(new Date('2026-05-09T12:06:00Z'))
    sync.recordFlowData(frame({ leftRpm: 100, leftFlow: null, rightRpm: 0, rightFlow: 0.5 }))
    expect(anomalyTypes().filter(t => t === 'left_flowrate_missing').length).toBe(2)
  })

  it('emits a repeated warning at the exact five-minute cooldown boundary', () => {
    sync.recordFlowData(frame({ leftRpm: 100, leftFlow: null, rightRpm: 0, rightFlow: 0.5 }))
    vi.setSystemTime(new Date('2026-05-09T12:05:00Z'))
    sync.recordFlowData(frame({ leftRpm: 100, leftFlow: null, rightRpm: 0, rightFlow: 0.5 }))

    expect(anomalyTypes().filter(type => type === 'left_flowrate_missing')).toHaveLength(2)
  })
})

describe('DeviceStateSync — sync targetTemperature behaviour without mutation', () => {
  let sync: DeviceStateSync

  beforeEach(() => {
    resetSchema()
    _resetMutationStamps()
    sync = new DeviceStateSync()
  })

  it('clears targetTemperature when durationExpired and no mutation is active', async () => {
    seedSide('right', true, 83)

    await sync.sync(status({
      side: 'right',
      targetTemperature: 83,
      currentLevel: 5,
      targetLevel: 0,
      heatingDuration: 0,
    }))

    const row = readSide('right')
    expect(row?.target_temperature).toBeNull()
    expect(row?.is_powered).toBe(0)
  })

  it('writes targetTemperature from firmware when actively heating', async () => {
    await sync.sync(status({
      side: 'right',
      targetTemperature: 78,
      currentLevel: 5,
      targetLevel: 5,
      heatingDuration: 100,
    }))

    const row = readSide('right')
    expect(row?.target_temperature).toBe(78)
    expect(row?.is_powered).toBe(1)
  })

  it('reads a neutral target as off even while the firmware countdown and current level remain', async () => {
    // An explicit power-off only sets level 0; the firmware keeps its heat
    // session countdown running and currentLevel wobbles while the water
    // equalizes. That must not read as powered.
    await sync.sync(status({
      side: 'right',
      targetTemperature: 78,
      currentLevel: 5,
      targetLevel: 0,
      heatingDuration: 100,
    }))

    expect(readSide('right')).toEqual(expect.objectContaining({
      is_powered: 0,
      target_temperature: null,
      powered_on_at: null,
    }))
  })

  it('turns a powered side off on a neutral-target poll after a restart, with no mutation marker', async () => {
    // Pod 88, 2026-09-30: after the scheduled off, the mirror flipped on/off
    // every 10–20 s on currentLevel alone; a service restart then lost the
    // controller's in-memory off flag, read one "on" poll as a live session
    // and re-energized the side for 8 h at the stale schedule target.
    seedSide('right', true, 80)

    await sync.sync(status({
      side: 'right',
      currentLevel: -10,
      targetLevel: 0,
      heatingDuration: 27_900,
    }))

    expect(readSide('right')).toEqual(expect.objectContaining({
      is_powered: 0,
      target_temperature: null,
      powered_on_at: null,
    }))
  })

  it('reads a side on from its target while the measured level crosses zero', async () => {
    // currentLevel is measured, not commanded: it passes through 0 on the
    // way to a target across neutral. That is still an active session.
    await sync.sync(status({
      side: 'right',
      targetTemperature: 78,
      currentLevel: 0,
      targetLevel: 5,
      heatingDuration: 100,
    }))

    expect(readSide('right')).toEqual(expect.objectContaining({
      is_powered: 1,
      target_temperature: 78,
    }))
    expect(readSide('right')?.powered_on_at).not.toBeNull()
  })

  describe('a non-neutral target with no countdown', () => {
    // What the firmware reports right after it boots: its last target,
    // restored without a running timer.
    const retained = status({ side: 'right', targetTemperature: 90, currentLevel: 0, targetLevel: 27, heatingDuration: 0 })

    it('keeps a side that was off off, across repeated polls (the reboot before the daily prime)', async () => {
      seedSide('right', false, null)

      await sync.sync(retained)
      await sync.sync(retained)

      expect(readSide('right')).toEqual(expect.objectContaining({
        is_powered: 0,
        target_temperature: null,
        powered_on_at: null,
      }))
    })

    it('reads a side with no saved state as off', async () => {
      await sync.sync(retained)

      expect(readSide('right')).toEqual(expect.objectContaining({ is_powered: 0, target_temperature: null }))
    })

    it('keeps a side that was on on, with the firmware target (firmware without a countdown)', async () => {
      seedSide('right', true, 85)
      const before = readSide('right')?.powered_on_at

      await sync.sync(retained)

      expect(readSide('right')).toEqual(expect.objectContaining({
        is_powered: 1,
        target_temperature: 90,
        powered_on_at: before,
      }))
    })

    it('reads a side on once a countdown runs, then keeps it on when the countdown reads zero', async () => {
      seedSide('right', false, null)
      await sync.sync(retained)

      await sync.sync(status({ side: 'right', targetTemperature: 90, targetLevel: 27, heatingDuration: 28_800 }))
      expect(readSide('right')?.is_powered).toBe(1)
      expect(readSide('right')?.powered_on_at).not.toBeNull()

      // A zero without a confirmed expiry (e.g. the first poll after a
      // restart) is not proof the session ended.
      const restarted = new DeviceStateSync()
      await restarted.sync(retained)
      expect(readSide('right')?.is_powered).toBe(1)
    })

    it('still turns the side off on a neutral target', async () => {
      seedSide('right', true, 85)
      await sync.sync(retained)

      await sync.sync(status({ side: 'right', targetLevel: 0, heatingDuration: 0 }))

      expect(readSide('right')).toEqual(expect.objectContaining({ is_powered: 0, target_temperature: null, powered_on_at: null }))
    })
  })

  it('podVersion field on status payload is irrelevant to upsert', async () => {
    const s = status({ side: 'right', currentLevel: 5, targetLevel: 5, heatingDuration: 100 })
    // Sanity that mocked enum is wired up through types
    s.podVersion = PodVersion.POD_4
    await sync.sync(s)
    expect(readSide('right')?.is_powered).toBe(1)
  })
})

describe('DeviceStateSync — thermal_state history', () => {
  let sync: DeviceStateSync
  const rows = (side: 'left' | 'right') => (biometricsSqlite as any)
    .prepare('SELECT timestamp, is_powered, target_temp_f, current_temp_f FROM thermal_state WHERE side = ? ORDER BY id')
    .all(side) as Array<{ timestamp: number, is_powered: number, target_temp_f: number | null, current_temp_f: number | null }>

  beforeEach(() => {
    resetSchema()
    _resetMutationStamps()
    sync = new DeviceStateSync()
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-09-28T12:00:00Z'))
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('samples once a minute while power is unchanged', async () => {
    const on = status({ side: 'left', currentLevel: 20, targetLevel: 20, heatingDuration: 3600, currentTemperature: 78, targetTemperature: 80 })
    await sync.sync(on)
    vi.advanceTimersByTime(30_000)
    await sync.sync(on)
    expect(rows('left')).toHaveLength(1)
    vi.advanceTimersByTime(31_000)
    await sync.sync(on)
    const left = rows('left')
    expect(left).toHaveLength(2)
    expect(left[0]).toMatchObject({ is_powered: 1, target_temp_f: 80, current_temp_f: 78 })
  })

  it('writes straight away on a power transition and nulls temps while off', async () => {
    await sync.sync(status({ side: 'left', currentLevel: 20, targetLevel: 20, heatingDuration: 3600, targetTemperature: 80 }))
    vi.advanceTimersByTime(5_000)
    await sync.sync(status({ side: 'left' }))
    const left = rows('left')
    expect(left.map(r => r.is_powered)).toEqual([1, 0])
    expect(left[1]).toMatchObject({ target_temp_f: null, current_temp_f: null })
  })
})

describe('DeviceStateSync — thermal_state after a reboot', () => {
  beforeEach(() => {
    resetSchema()
    _resetMutationStamps()
  })

  it('records a side that was off as off when the firmware boots with its last target', async () => {
    seedSide('left', false, null)
    await new DeviceStateSync().sync(status({ side: 'left', targetTemperature: 90, targetLevel: 27, heatingDuration: 0 }))

    const rows = (biometricsSqlite as any)
      .prepare('SELECT is_powered, target_temp_f FROM thermal_state WHERE side = ? ORDER BY id')
      .all('left')
    expect(rows).toEqual([{ is_powered: 0, target_temp_f: null }])
  })
})

describe('DeviceStateSync — prime history', () => {
  beforeEach(() => {
    resetSchema()
    _resetMutationStamps()
  })

  it('records a prime_events row when priming finishes', async () => {
    const sync = new DeviceStateSync()
    await sync.sync({ ...status(), isPriming: true })
    await sync.sync({ ...status(), isPriming: true })
    expect((biometricsSqlite as any).prepare('SELECT COUNT(*) AS n FROM prime_events').get().n).toBe(0)
    await sync.sync(status())
    expect((biometricsSqlite as any).prepare('SELECT COUNT(*) AS n FROM prime_events').get().n).toBe(1)
  })
})
