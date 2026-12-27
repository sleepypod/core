import { presenceSession, markSessionOccupied, resetPresenceSession } from '@/src/services/autoOffPresence'
vi.mock('@/src/hardware/base/instance', () => ({ getBaseController: vi.fn() }))
/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import type { WakeWindows } from '../wakeWindow'

const hardwareClient = vi.hoisted(() => ({
  connect: vi.fn(async () => {}),
  setTemperature: vi.fn<(side: string, temperature: number) => Promise<void>>(async () => {}),
  setPower: vi.fn<(side: string, powered: boolean) => Promise<void>>(async () => {}),
  setAlarm: vi.fn(async () => {}),
  startPriming: vi.fn(async () => {}),
  sendRaw: vi.fn<(command: string, arg?: string) => Promise<string>>(),
}))
const control = vi.hoisted(() => ({
  reconcileLocked: vi.fn<(side: string) => Promise<void>>(async () => {}),
  reconcile: vi.fn<(side: string) => Promise<{ source: string, blocked: null }>>(async () => ({ source: 'schedule', blocked: null })),
  powerOnLocked: vi.fn(async (side: string, temperature = 75) => hardwareClient.setTemperature(side, temperature)),
  powerOffLocked: vi.fn(async (side: string) => hardwareClient.setPower(side, false)),
}))
vi.mock('@/src/temperature/instance', () => ({ getTemperatureController: () => control }))

const pumpStallMock = vi.hoisted(() => ({
  shouldBlock: vi.fn<(side: 'left' | 'right') => boolean>(() => false),
}))
const writeFileMock = vi.hoisted(() => vi.fn<(path: string, data: string) => Promise<void>>(async () => {}))
const renameMock = vi.hoisted(() => vi.fn<(from: string, to: string) => Promise<void>>(async () => {}))
const execMock = vi.hoisted(() => vi.fn())

vi.mock('@/src/db', () => {
  // Minimal drizzle-shaped stub. Each .select().from(...) is a thenable
  // that resolves to an empty row set on the next microtask. loadSchedules
  // thus produces no jobs but still yields to the event loop, which is what
  // the coalescing tests need.
  const makeQuery = () => {
    const promise: any = {
      async then(resolve: (v: any) => void) {
        await Promise.resolve()
        resolve([])
      },
      where() { return promise },
      limit() { return promise },
    }
    return promise
  }
  const fakeDb = {
    select() {
      return {
        from() {
          return makeQuery()
        },
      }
    },
    update() {
      return { set: () => ({ where: () => ({ run: () => undefined }) }) }
    },
    transaction: (fn: any) => fn({ update: fakeDb.update }),
  }
  return { db: fakeDb }
})

vi.mock('@/src/db/schema', () => {
  // Each "table" is just a tagged object so our fake .from() can distinguish them.
  // The stub DB doesn't actually query them, so the shape doesn't matter beyond the name.
  const make = (name: string) => ({ _: { name } })
  return {
    baseSchedules: make('baseSchedules'),
    temperatureSchedules: make('temperatureSchedules'),
    powerSchedules: make('powerSchedules'),
    alarmSchedules: make('alarmSchedules'),
    deviceSettings: make('deviceSettings'),
    sideSettings: make('sideSettings'),
    runOnceSessions: make('runOnceSessions'),
    deviceState: make('deviceState'),
  }
})

vi.mock('@/src/hardware/dacTransport', () => ({
  sendCommand: vi.fn(async () => ''),
  connectDac: vi.fn(async () => {}),
  isDacConnected: vi.fn(() => true),
}))

vi.mock('@/src/hardware/dacMonitor.instance', async () => {
  const { sendCommand } = await import('@/src/hardware/dacTransport')
  hardwareClient.sendRaw.mockImplementation(async (command: string, arg?: string) => sendCommand(command, arg))
  return {
    getSharedHardwareClient: () => hardwareClient,
  }
})

vi.mock('@/src/streaming/broadcastMutationStatus', () => ({
  broadcastMutationStatus: vi.fn(),
}))

vi.mock('@/src/hardware/pumpStallGuard', () => pumpStallMock)

vi.mock('@/src/services/autoOffWatcher', () => ({
  cancelAutoOffTimer: vi.fn(),
}))

vi.mock('node:fs/promises', () => ({
  writeFile: writeFileMock,
  rename: renameMock,
}))

vi.mock('child_process', () => ({ exec: execMock }))

import { decode as cborDecode } from 'cbor-x'
import { db } from '@/src/db'
import { sendCommand } from '@/src/hardware/dacTransport'
import { HardwareCommand } from '@/src/hardware/types'
import { broadcastMutationStatus } from '@/src/streaming/broadcastMutationStatus'
import { withSideLock } from '@/src/hardware/sideLock'
import { JobManager } from '../jobManager'
import { JobType } from '../types'
import { ALARM_HOLD_AFTER_MIN } from '@/src/temperature/baseline'

/**
 * Count reload cycles by spying on Scheduler.cancelRecurringJobs, which is
 * called exactly once per reload cycle in runReloadCycle (and never by tests
 * directly). This is robust regardless of how many DB selects happen inside
 * each loadSchedules() pass.
 */
describe('JobManager.reloadSchedules coalescing', () => {
  let manager: JobManager

  beforeEach(() => {
    manager = new JobManager('UTC')
  })

  afterEach(async () => {
    await manager.shutdown()
  })

  function spyReloadCount(): { count: () => number } {
    const scheduler = manager.getScheduler()
    let n = 0
    const orig = scheduler.cancelRecurringJobs.bind(scheduler)
    scheduler.cancelRecurringJobs = () => {
      n++
      orig()
    }
    return { count: () => n }
  }

  it('runs a follow-up reload when a second caller arrives while one is in flight', async () => {
    const { count } = spyReloadCount()

    const p1 = manager.reloadSchedules()
    const p2 = manager.reloadSchedules()

    await Promise.all([p1, p2])

    // 1 cycle for caller A, 1 follow-up cycle triggered by caller B's pending flag
    expect(count()).toBe(2)
  })

  it('collapses N concurrent callers into exactly 2 cycles', async () => {
    const { count } = spyReloadCount()

    const promises = [
      manager.reloadSchedules(),
      manager.reloadSchedules(),
      manager.reloadSchedules(),
      manager.reloadSchedules(),
      manager.reloadSchedules(),
    ]
    await Promise.all(promises)

    // Exactly 2: the initial cycle + one follow-up for all pending callers
    expect(count()).toBe(2)
  })

  it('a single caller runs exactly one cycle', async () => {
    const { count } = spyReloadCount()
    await manager.reloadSchedules()
    expect(count()).toBe(1)
  })

  it('sequential (non-overlapping) reloads each run a full cycle', async () => {
    const { count } = spyReloadCount()
    await manager.reloadSchedules()
    await manager.reloadSchedules()
    await manager.reloadSchedules()
    expect(count()).toBe(3)
  })

  it('pending-flag drains: late-arriving second caller is not dropped', async () => {
    const { count } = spyReloadCount()

    // Caller A starts and we let its first cycle begin
    const p1 = manager.reloadSchedules()
    // Before p1 resolves, caller B arrives. Its request should trigger a second cycle.
    const p2 = manager.reloadSchedules()

    await p1
    // After p1 resolves, the pending-flag-driven second cycle is also complete,
    // so count should be 2 by the time p1 returns to caller A.
    expect(count()).toBe(2)
    await p2
    expect(count()).toBe(2)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// Misc public-surface tests that don't need a real DB. The stub mock above
// returns empty rows from every select, so DB-driven branches can't be hit
// here — but the in-memory scheduler-side surface (getScheduler, run-once
// scheduling, cancellation, heartbeat lifecycle) can.
// ─────────────────────────────────────────────────────────────────────────────
describe('JobManager public surface (stub DB)', () => {
  let manager: JobManager

  beforeEach(() => {
    manager = new JobManager('UTC', {
      heartbeatIntervalMs: 1_000_000,
      heartbeatStaleMs: 90_000,
    })
  })

  afterEach(async () => {
    vi.useRealTimers()
    await manager.shutdown()
    vi.restoreAllMocks()
  })

  it('getScheduler exposes the underlying Scheduler', () => {
    const sched = manager.getScheduler()
    expect(sched).toBeDefined()
    expect(typeof sched.scheduleJob).toBe('function')
    expect(sched.getTimezone()).toBe('UTC')
    expect(sched.isEnabled()).toBe(true)
  })

  it('logs exact job execution and error event messages', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const scheduler = manager.getScheduler()
    const failure = new Error('event failure')

    scheduler.emit('jobExecuted', 'job-ok', { success: true, timestamp: new Date(0) })
    scheduler.emit('jobExecuted', 'job-failed', {
      success: false,
      error: 'hardware failed',
      timestamp: new Date(0),
    })
    scheduler.emit('jobError', 'job-error', failure)

    expect(log).toHaveBeenCalledWith('Job executed successfully: job-ok')
    expect(error).toHaveBeenCalledWith('Job execution failed: job-failed', 'hardware failed')
    expect(error).toHaveBeenCalledWith('Job error: job-error', failure)
  })

  it('re-registers lifecycle listeners without leaving duplicates behind', () => {
    const scheduler = manager.getScheduler()

    ;(manager as any).setupEventListeners()
    ;(manager as any).setupEventListeners()

    expect(scheduler.listenerCount('jobScheduled')).toBe(1)
    expect(scheduler.listenerCount('jobExecuted')).toBe(1)
    expect(scheduler.listenerCount('jobError')).toBe(1)
  })

  it('logs exact aggregate messages while loading an empty schedule set', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})

    await manager.loadSchedules()

    expect(log).toHaveBeenCalledWith('Loading schedules from database...')
    expect(log).toHaveBeenCalledWith('Loaded 0 scheduled jobs')
  })

  it('does not schedule away transitions at the exact current instant', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-07-20T12:00:00.000Z'))
    const now = new Date().toISOString()

    manager.upsertAwayMode('left', now, now)

    expect(manager.getScheduler().getJob('away-start-left')).toBeUndefined()
    expect(manager.getScheduler().getJob('away-return-left')).toBeUndefined()
    vi.useRealTimers()
  })

  it('scheduleRunOnceSession adds setpoint + cleanup jobs', () => {
    const now = new Date()
    const fmt = (d: Date) =>
      `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`
    const setPointTime = fmt(new Date(now.getTime() + 5 * 60_000))
    const wakeTime = fmt(new Date(now.getTime() + 60 * 60_000))

    manager.scheduleRunOnceSession(123, 'left', [{ time: setPointTime, temperature: 80 }], wakeTime, 'UTC')

    const ids = manager.getScheduler().getJobs().map(j => j.id)
    expect(ids).toContain('runonce-123-0')
    expect(ids).toContain('runonce-cleanup-123')
  })

  it('rescheduling a session with a filtered set-point list leaves no stale jobs', () => {
    // Regression (review 4.13): restoreRunOnceSessions passes a FILTERED
    // list whose indices shift; a surviving runonce-S-2 plus a re-indexed
    // runonce-S-0 could fire the same set point twice.
    const now = new Date()
    const fmt = (d: Date) =>
      `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`
    const t1 = fmt(new Date(now.getTime() + 5 * 60_000))
    const t2 = fmt(new Date(now.getTime() + 10 * 60_000))
    const t3 = fmt(new Date(now.getTime() + 15 * 60_000))
    const wakeTime = fmt(new Date(now.getTime() + 60 * 60_000))

    manager.scheduleRunOnceSession(7, 'left', [
      { time: t1, temperature: 78 },
      { time: t2, temperature: 76 },
      { time: t3, temperature: 74 },
    ], wakeTime, 'UTC')
    expect(manager.getScheduler().getJobs()).toHaveLength(4) // 3 points + cleanup

    // In-process reschedule with the first point filtered out (already fired)
    manager.scheduleRunOnceSession(7, 'left', [
      { time: t2, temperature: 76 },
      { time: t3, temperature: 74 },
    ], wakeTime, 'UTC')

    const jobs = manager.getScheduler().getJobs()
    expect(jobs).toHaveLength(3) // 2 points + cleanup, no leftovers
    const temps = jobs
      .filter(j => j.id.startsWith('runonce-7-'))
      .map(j => j.metadata?.targetTemperature)
      .sort()
    expect(temps).toEqual([74, 76]) // each set point scheduled exactly once
  })

  it('rescheduling one run-once session preserves every unrelated job', () => {
    const now = new Date()
    const fmt = (d: Date) =>
      `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`
    const setPointTime = fmt(new Date(now.getTime() + 10 * 60_000))
    const wakeTime = fmt(new Date(now.getTime() + 60 * 60_000))

    manager.scheduleRunOnceSession(1, 'left', [{ time: setPointTime, temperature: 78 }], wakeTime, 'UTC')
    manager.scheduleRunOnceSession(2, 'right', [{ time: setPointTime, temperature: 80 }], wakeTime, 'UTC')
    manager.scheduleRunOnceSession(1, 'left', [{ time: setPointTime, temperature: 76 }], wakeTime, 'UTC')

    expect(manager.getScheduler().getJob('runonce-2-0')).toBeDefined()
    expect(manager.getScheduler().getJob('runonce-cleanup-2')).toBeDefined()
  })

  it('cancelRunOnceSession removes only run-once jobs scoped to the side', () => {
    const now = new Date()
    const fmt = (d: Date) =>
      `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`
    const setPointTime = fmt(new Date(now.getTime() + 5 * 60_000))
    const wakeTime = fmt(new Date(now.getTime() + 60 * 60_000))

    manager.scheduleRunOnceSession(1, 'left', [{ time: setPointTime, temperature: 80 }], wakeTime, 'UTC')
    manager.scheduleRunOnceSession(2, 'right', [{ time: setPointTime, temperature: 80 }], wakeTime, 'UTC')

    expect(manager.getScheduler().getJobs()).toHaveLength(4)

    manager.cancelRunOnceSession('right')

    const remaining = manager.getScheduler().getJobs()
    expect(remaining.every(j => j.metadata?.side !== 'right')).toBe(true)
    expect(remaining.filter(j => j.metadata?.side === 'left')).toHaveLength(2)
  })

  it('cancelRunOnceSession preserves a same-side recurring job', () => {
    const scheduler = manager.getScheduler()
    scheduler.scheduleJob(
      'left-recurring-temperature',
      JobType.TEMPERATURE,
      '0 8 * * *',
      async () => {},
      { side: 'left' },
    )

    manager.cancelRunOnceSession('left')

    expect(scheduler.getJob('left-recurring-temperature')).toBeDefined()
  })

  it('startHeartbeat / stopHeartbeat are idempotent', () => {
    manager.startHeartbeat()
    manager.startHeartbeat() // second call no-ops
    manager.stopHeartbeat()
    manager.stopHeartbeat() // double-stop is safe
  })

  it('stopHeartbeat clears its timer and permits a fresh timer to start', () => {
    const interval = vi.spyOn(globalThis, 'setInterval')
    const clear = vi.spyOn(globalThis, 'clearInterval')

    manager.startHeartbeat()
    manager.stopHeartbeat()
    manager.startHeartbeat()

    expect(interval).toHaveBeenCalledTimes(2)
    expect(clear).toHaveBeenCalledOnce()
  })

  it('startHeartbeat does not create a second interval on re-entry (kills L258 guard mutant)', () => {
    // Kills `if (this.heartbeatTimer) return` → `if (false) return`. Without
    // the guard, every call would leak a new setInterval and the cleanup in
    // stopHeartbeat would only clear the latest, leaving prior intervals to
    // fire forever.
    const setIntervalSpy = vi.spyOn(global, 'setInterval')
    manager.startHeartbeat()
    const callsAfterFirst = setIntervalSpy.mock.calls.length
    manager.startHeartbeat()
    manager.startHeartbeat()
    expect(setIntervalSpy.mock.calls.length).toBe(callsAfterFirst)
    setIntervalSpy.mockRestore()
  })

  it('checkLiveness returns empty when no jobs are registered', async () => {
    const stale = await manager.checkLiveness()
    expect(stale).toEqual([])
  })

  it('shutdown can be called repeatedly without error', async () => {
    await manager.shutdown()
    await manager.shutdown()
    // afterEach will call once more
  })

  it('shutdown stops the heartbeat, removes listeners, and delegates to Scheduler', async () => {
    const scheduler = manager.getScheduler()
    const clear = vi.spyOn(globalThis, 'clearInterval')
    const shutdown = vi.spyOn(scheduler, 'shutdown').mockResolvedValue()
    manager.startHeartbeat()

    await manager.shutdown()

    expect(clear).toHaveBeenCalledOnce()
    expect(scheduler.listenerCount('jobScheduled')).toBe(0)
    expect(scheduler.listenerCount('jobExecuted')).toBe(0)
    expect(scheduler.listenerCount('jobError')).toBe(0)
    expect(shutdown).toHaveBeenCalledOnce()
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// Heartbeat liveness — pins the staleness arithmetic, RUN_ONCE skip, null
// nextInvocation skip, and the reload-cooldown branch so a node-schedule
// freeze (no fires, no exception) still triggers a recovery reload.
// ─────────────────────────────────────────────────────────────────────────────
describe('JobManager.checkLiveness', () => {
  const STALE_MS = 90_000
  let manager: JobManager

  beforeEach(() => {
    manager = new JobManager('UTC', {
      heartbeatIntervalMs: 1_000_000,
      heartbeatStaleMs: STALE_MS,
    })
  })

  afterEach(async () => {
    await manager.shutdown()
    vi.restoreAllMocks()
  })

  // ScheduledJob shape stripped to what checkLiveness reads (id + type).
  const fakeJob = (id: string, type: JobType): any => ({ id, type, schedule: '', job: {} })

  function stubScheduler(jobs: Array<{ id: string, type: JobType }>, nextAt: (id: string) => Date | null) {
    const scheduler = manager.getScheduler()
    vi.spyOn(scheduler, 'getJobs').mockReturnValue(jobs.map(j => fakeJob(j.id, j.type)))
    vi.spyOn(scheduler, 'getNextInvocation').mockImplementation((id: string) => nextAt(id))
  }

  it('returns empty list and does not reload when all jobs fire in the future', async () => {
    const reloadSpy = vi.spyOn(manager, 'reloadSchedules').mockResolvedValue()
    stubScheduler(
      [{ id: 'temp-1', type: JobType.TEMPERATURE }],
      () => new Date(Date.now() + 60_000),
    )

    expect(await manager.checkLiveness()).toEqual([])
    expect(reloadSpy).not.toHaveBeenCalled()
  })

  it('does NOT mark future jobs stale — arithmetic is `now - staleMs`, not `now + staleMs`', async () => {
    // Kills `now - staleMs` → `now + staleMs` mutator: under the mutation a job
    // ~30s in the future would satisfy `nextMs < now + 90_000` and reload-spam.
    const reloadSpy = vi.spyOn(manager, 'reloadSchedules').mockResolvedValue()
    stubScheduler(
      [{ id: 'temp-1', type: JobType.TEMPERATURE }],
      () => new Date(Date.now() + 30_000),
    )

    expect(await manager.checkLiveness()).toEqual([])
    expect(reloadSpy).not.toHaveBeenCalled()
  })

  it('does NOT mark a job at exactly the staleness boundary — comparison is strict `<`', async () => {
    // Kills `<` → `<=`: at nextMs === now - staleMs, strict `<` is false.
    const fixedNow = 1_700_000_000_000
    vi.spyOn(Date, 'now').mockReturnValue(fixedNow)
    const reloadSpy = vi.spyOn(manager, 'reloadSchedules').mockResolvedValue()
    stubScheduler(
      [{ id: 'temp-1', type: JobType.TEMPERATURE }],
      () => new Date(fixedNow - STALE_MS),
    )

    expect(await manager.checkLiveness()).toEqual([])
    expect(reloadSpy).not.toHaveBeenCalled()
  })

  it('marks a recurring job overdue past the stale window and forces a reload', async () => {
    const reloadSpy = vi.spyOn(manager, 'reloadSchedules').mockResolvedValue()
    stubScheduler(
      [{ id: 'temp-1', type: JobType.TEMPERATURE }],
      () => new Date(Date.now() - STALE_MS - 5_000),
    )

    expect(await manager.checkLiveness()).toEqual(['temp-1'])
    expect(reloadSpy).toHaveBeenCalledTimes(1)
  })

  it('skips RUN_ONCE jobs even when their next invocation is overdue', async () => {
    // Kills mutating the RUN_ONCE guard to a no-op or its conditional to true/false:
    // a one-shot whose Date has passed must NOT be force-reloaded — node-schedule
    // already retires it after firing.
    const reloadSpy = vi.spyOn(manager, 'reloadSchedules').mockResolvedValue()
    stubScheduler(
      [{ id: 'runonce-1-0', type: JobType.RUN_ONCE }],
      () => new Date(Date.now() - STALE_MS - 5_000),
    )

    expect(await manager.checkLiveness()).toEqual([])
    expect(reloadSpy).not.toHaveBeenCalled()
  })

  it('ignores jobs whose getNextInvocation returns null', async () => {
    const reloadSpy = vi.spyOn(manager, 'reloadSchedules').mockResolvedValue()
    stubScheduler(
      [{ id: 'temp-1', type: JobType.TEMPERATURE }],
      () => null,
    )

    expect(await manager.checkLiveness()).toEqual([])
    expect(reloadSpy).not.toHaveBeenCalled()
  })

  it('suppresses follow-up reloads while the cooldown window is open', async () => {
    // Kills `cooldownLeft > 0` → `false` and removing the cooldown branch:
    // a persistent freeze should NOT spin reload on every tick.
    const reloadSpy = vi.spyOn(manager, 'reloadSchedules').mockResolvedValue()
    stubScheduler(
      [{ id: 'temp-1', type: JobType.TEMPERATURE }],
      () => new Date(Date.now() - STALE_MS - 5_000),
    )

    await manager.checkLiveness() // first detection — reloads
    await manager.checkLiveness() // still inside 5-min cooldown
    await manager.checkLiveness()

    expect(reloadSpy).toHaveBeenCalledTimes(1)
  })

  it('returns the stale id list even when suppressed by cooldown', async () => {
    // The function returns `stale` from the cooldown branch (line 296), not [].
    // Mutating that return to `[]` would break health endpoints that read the list.
    vi.spyOn(manager, 'reloadSchedules').mockResolvedValue()
    stubScheduler(
      [{ id: 'temp-1', type: JobType.TEMPERATURE }],
      () => new Date(Date.now() - STALE_MS - 5_000),
    )

    await manager.checkLiveness() // first call sets cooldown
    expect(await manager.checkLiveness()).toEqual(['temp-1'])
  })

  it('uses a strict cooldown boundary and reloads when exactly 300 seconds elapsed', async () => {
    const fixedNow = 1_700_000_000_000
    vi.spyOn(Date, 'now').mockReturnValue(fixedNow)
    const reload = vi.spyOn(manager, 'reloadSchedules').mockResolvedValue()
    stubScheduler(
      [{ id: 'temp-boundary', type: JobType.TEMPERATURE }],
      () => new Date(fixedNow - STALE_MS - 1),
    )
    ;(manager as any).lastHeartbeatReloadAt = fixedNow - 300_000

    expect(await manager.checkLiveness()).toEqual(['temp-boundary'])
    expect(reload).toHaveBeenCalledOnce()
  })

  it('logs the exact cooldown warning with only the first three stale ids', async () => {
    const fixedNow = 1_700_000_000_000
    vi.spyOn(Date, 'now').mockReturnValue(fixedNow)
    vi.spyOn(manager, 'reloadSchedules').mockResolvedValue()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const jobs = ['temp-a', 'temp-b', 'temp-c', 'temp-d']
      .map(id => ({ id, type: JobType.TEMPERATURE }))
    stubScheduler(jobs, () => new Date(fixedNow - STALE_MS - 1))
    ;(manager as any).lastHeartbeatReloadAt = fixedNow - 175_000

    expect(await manager.checkLiveness()).toEqual(['temp-a', 'temp-b', 'temp-c', 'temp-d'])
    expect(warn).toHaveBeenCalledWith(
      '[scheduler] 4 jobs overdue past nextRun by >90000ms '
      + '(examples: temp-a, temp-b, temp-c). Reload cooldown active for 125s.',
    )
  })

  it('logs the exact forced-reload warning and exact reload error', async () => {
    const fixedNow = 1_700_000_000_000
    vi.spyOn(Date, 'now').mockReturnValue(fixedNow)
    vi.spyOn(manager, 'reloadSchedules').mockRejectedValue(new Error('reload boom'))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const jobs = ['temp-a', 'temp-b', 'temp-c', 'temp-d']
      .map(id => ({ id, type: JobType.TEMPERATURE }))
    stubScheduler(jobs, () => new Date(fixedNow - STALE_MS - 1))

    expect(await manager.checkLiveness()).toEqual(['temp-a', 'temp-b', 'temp-c', 'temp-d'])
    expect(warn).toHaveBeenCalledWith(
      '[scheduler] 4 jobs overdue past nextRun by >90000ms '
      + '(examples: temp-a, temp-b, temp-c). Forcing reloadSchedules().',
    )
    expect(error).toHaveBeenCalledWith(
      '[scheduler] heartbeat-triggered reload failed:',
      'reload boom',
    )
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// LED night-mode window — pins the initial-brightness decision when
// scheduleLedNightMode runs at load time. The window math is delicate:
// arithmetic on nowHour/startHour/endHour with non-zero minutes, strict <=
// vs < boundary on start/end, and the same-day vs midnight-crossing branch.
// Each test below was picked to kill a specific mutator class — see the
// inline comments. Drives the private method directly via cast because
// loadSchedules requires DB rows the stub doesn't provide.
// ─────────────────────────────────────────────────────────────────────────────
describe('JobManager.scheduleLedNightMode initial brightness', () => {
  let manager: JobManager

  beforeEach(() => {
    vi.useFakeTimers()
    hardwareClient.connect.mockReset().mockResolvedValue(undefined)
    manager = new JobManager('UTC')
  })

  afterEach(async () => {
    vi.useRealTimers()
    await manager.shutdown()
    vi.restoreAllMocks()
  })

  function run(nowIso: string): {
    sendLed: ReturnType<typeof vi.fn>
    scheduleJob: ReturnType<typeof vi.fn>
  } {
    vi.setSystemTime(new Date(nowIso))
    const sendLed = vi.fn(async () => {})
    ;(manager as any).sendLedBrightness = sendLed
    const scheduleJob = vi.fn(() => ({} as any))
    vi.spyOn(manager.getScheduler(), 'scheduleJob').mockImplementation(scheduleJob as any)
    return { sendLed, scheduleJob }
  }

  async function scheduleAndApply(start: string, end: string, day: number, night: number): Promise<void> {
    vi.spyOn(db, 'select').mockReturnValueOnce({
      from: () => ({
        limit: async () => [{
          ledNightModeEnabled: true,
          ledNightStartTime: start,
          ledNightEndTime: end,
          ledDayBrightness: day,
          ledNightBrightness: night,
        }],
      }),
    } as any)
    ;(manager as any).scheduleLedNightMode(start, end, day, night)
    // Initial brightness now applies after the non-blocking hardware connection.
    await vi.advanceTimersByTimeAsync(0)
  }

  // Same-day window: current time inside, with non-zero minutes on now —
  // kills nowHour * 60 + nowMinute → nowHour * 60 - nowMinute (gives a
  // smaller in-window number that still tests TRUE here) only when end is
  // close to now. So we tighten the window: 22:05-23:05, now=22:30. With
  // the mutation nowMinutes=22*60-30=1290 < startMinutes=1325 → DAY.
  it('night brightness applied when current minute pushes us inside a tight same-day window (kills + → - on nowMinutes)', async () => {
    const { sendLed } = run('2026-01-15T22:30:00Z')
    await scheduleAndApply('22:05', '23:05', 80, 10)
    expect(sendLed).toHaveBeenLastCalledWith(10)
  })

  // Same-day window: current is JUST before start, so a smaller mutated
  // start (22*60-10=1310) would flip it to inside the window → kills the
  // + → - mutation on startMinutes (and / 60).
  it('day brightness when current is just before start — kills + → - on startMinutes', async () => {
    const { sendLed } = run('2026-01-15T22:05:00Z')
    await scheduleAndApply('22:10', '23:00', 80, 10)
    expect(sendLed).toHaveBeenLastCalledWith(80)
  })

  // Same-day window with a non-zero end minute, observed from inside.
  it('night brightness when current is just inside the end of a tight window', async () => {
    const { sendLed } = run('2026-01-15T22:15:00Z')
    await scheduleAndApply('22:00', '22:30', 80, 10)
    expect(sendLed).toHaveBeenLastCalledWith(10)
  })

  // The mutated end (22*60-30=1290) makes this look like a cross-midnight
  // window, incorrectly keeping 22:45 in night mode.
  it('day brightness after a same-day window with a non-zero end minute', async () => {
    const { sendLed } = run('2026-01-15T22:45:00Z')
    await scheduleAndApply('22:00', '22:30', 80, 10)
    expect(sendLed).toHaveBeenLastCalledWith(80)
  })

  // start === end: with the real `<=` we take the same-day branch which
  // can never be true (start..start is empty) → DAY. Mutating `<=` to `<`
  // takes the midnight branch (>= start || < end), which is always true →
  // would flip to NIGHT. Kills `startMinutes <= endMinutes` mutators.
  it('day brightness when start === end (degenerate window) — kills <= → < on the branch selector', async () => {
    const { sendLed } = run('2026-01-15T03:00:00Z')
    await scheduleAndApply('01:00', '01:00', 80, 10)
    expect(sendLed).toHaveBeenLastCalledWith(80)
  })

  // Midnight-crossing window. Current in the "after midnight" portion
  // (03:00 within 22:00-06:00). Mutating `||` → `&&` in the cross-midnight
  // branch flips it to DAY because the >= startMinutes leg is false.
  it('night when current is in the post-midnight portion of a cross-midnight window — kills || → &&', async () => {
    const { sendLed } = run('2026-01-15T03:00:00Z')
    await scheduleAndApply('22:00', '06:00', 80, 10)
    expect(sendLed).toHaveBeenLastCalledWith(10)
  })

  // Midnight-crossing window. Current in the "before midnight" portion
  // (23:00 within 22:00-06:00). Mutating `||` → `&&` flips to DAY because
  // the < endMinutes leg is false.
  it('night when current is in the pre-midnight portion of a cross-midnight window — kills || → &&', async () => {
    const { sendLed } = run('2026-01-15T23:00:00Z')
    await scheduleAndApply('22:00', '06:00', 80, 10)
    expect(sendLed).toHaveBeenLastCalledWith(10)
  })

  it('includes the exact start minute of a cross-midnight window', async () => {
    const { sendLed } = run('2026-01-15T22:00:00Z')
    await scheduleAndApply('22:00', '06:00', 80, 10)
    expect(sendLed).toHaveBeenLastCalledWith(10)
  })

  it('excludes the exact end minute of a cross-midnight window', async () => {
    const { sendLed } = run('2026-01-15T06:00:00Z')
    await scheduleAndApply('22:00', '06:00', 80, 10)
    expect(sendLed).toHaveBeenLastCalledWith(80)
  })

  // Same-day window with current well outside. Mutating `&&` → `||` would
  // flip this to NIGHT because >= startMinutes alone is true.
  it('day when current is past the same-day window — kills && → ||', async () => {
    const { sendLed } = run('2026-01-15T08:00:00Z')
    await scheduleAndApply('01:00', '06:00', 80, 10)
    expect(sendLed).toHaveBeenLastCalledWith(80)
  })

  // Start boundary inclusive: current === start → NIGHT. Mutating
  // `nowMinutes >= startMinutes` to `> startMinutes` (or `< startMinutes`)
  // would flip to DAY.
  it('night at the exact start minute — kills >= → > on the start boundary', async () => {
    const { sendLed } = run('2026-01-15T01:00:00Z')
    await scheduleAndApply('01:00', '06:00', 80, 10)
    expect(sendLed).toHaveBeenLastCalledWith(10)
  })

  // End boundary exclusive: current === end → DAY. Mutating
  // `nowMinutes < endMinutes` to `<= endMinutes` (or `>= endMinutes`)
  // would flip to NIGHT.
  it('day at the exact end minute — kills < → <= on the end boundary', async () => {
    const { sendLed } = run('2026-01-15T06:00:00Z')
    await scheduleAndApply('01:00', '06:00', 80, 10)
    expect(sendLed).toHaveBeenLastCalledWith(80)
  })

  // Cron strings registered for the two recurring jobs. Kills the
  // `${minute} ${hour} * * *` template StringLiteral mutators on lines 517
  // and 525, plus the scheduleJob BlockStatement mutators.
  it('registers led-night-start and led-night-end with correct cron expressions', async () => {
    const { scheduleJob } = run('2026-01-15T12:00:00Z')
    await scheduleAndApply('22:05', '06:45', 80, 10)

    expect(scheduleJob).toHaveBeenCalledWith(
      'led-night-start',
      JobType.LED_BRIGHTNESS,
      '5 22 * * *',
      expect.any(Function),
      { brightness: 10 },
    )
    expect(scheduleJob).toHaveBeenCalledWith(
      'led-night-end',
      JobType.LED_BRIGHTNESS,
      '45 6 * * *',
      expect.any(Function),
      { brightness: 80 },
    )
  })

  // Pin that the registered callbacks actually call sendLedBrightness
  // with the correct per-job brightness. Kills BlockStatement mutators on
  // the two scheduleJob arrow bodies (lines 519-522, 527-530).
  it('scheduled callbacks send the correct brightness for night vs day', async () => {
    const { sendLed, scheduleJob } = run('2026-01-15T12:00:00Z')
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    await scheduleAndApply('22:00', '06:00', 80, 10)

    // Clear the initial-apply call; we want to inspect what the cron
    // handlers do when fired manually.
    sendLed.mockClear()

    const calls = scheduleJob.mock.calls as Array<[string, JobType, string, () => Promise<void>]>
    const startCb = calls.find(c => c[0] === 'led-night-start')?.[3]
    const endCb = calls.find(c => c[0] === 'led-night-end')?.[3]
    if (!startCb || !endCb) throw new Error('expected both led-night-* callbacks registered')

    await startCb()
    expect(sendLed).toHaveBeenLastCalledWith(10) // night → night brightness
    expect(log).toHaveBeenCalledWith('LED night mode: setting brightness to 10')

    await endCb()
    expect(sendLed).toHaveBeenLastCalledWith(80) // morning → day brightness
    expect(log).toHaveBeenCalledWith('LED night mode: setting brightness to 80')
  })

  it.each(['led-night-start', 'led-night-end'])('skips %s when its settings read finishes after shutdown starts', async (jobId) => {
    const { sendLed, scheduleJob } = run('2026-01-15T12:00:00Z')
    await scheduleAndApply('22:00', '06:00', 80, 10)
    sendLed.mockClear()

    let releaseSettings!: (rows: Array<{ ledDayBrightness: number, ledNightBrightness: number }>) => void
    const pendingSettings = new Promise<Array<{ ledDayBrightness: number, ledNightBrightness: number }>>((resolve) => {
      releaseSettings = resolve
    })
    const readSettings = vi.fn(() => pendingSettings)
    vi.spyOn(db, 'select').mockReturnValueOnce({
      from: () => ({ limit: readSettings }),
    } as any)

    const calls = scheduleJob.mock.calls as Array<[string, JobType, string, () => Promise<void>]>
    const callback = calls.find(c => c[0] === jobId)?.[3]
    if (!callback) throw new Error(`expected ${jobId} callback registered`)

    const running = callback()
    expect(readSettings).toHaveBeenCalledOnce()
    const stopping = manager.shutdown()
    releaseSettings([{ ledDayBrightness: 45, ledNightBrightness: 5 }])
    await Promise.all([running, stopping])

    expect(sendLed).not.toHaveBeenCalled()
  })

  it('logs the exact initial-brightness failure and keeps both jobs scheduled', async () => {
    const { sendLed, scheduleJob } = run('2026-01-15T12:00:00Z')
    const failure = new Error('DAC offline')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    sendLed.mockRejectedValueOnce(failure)

    await expect(
      scheduleAndApply('22:00', '06:00', 80, 10),
    ).resolves.toBeUndefined()

    expect(scheduleJob).toHaveBeenCalledTimes(2)
    expect(warn).toHaveBeenCalledWith(
      'LED night mode: failed to apply initial brightness:',
      failure,
    )
  })

  it('registers LED schedules while disconnected and applies current settings when the connection arrives', async () => {
    const { sendLed, scheduleJob } = run('2026-01-15T12:00:00Z')
    let release!: () => void
    hardwareClient.connect.mockImplementationOnce(() => new Promise((resolve) => {
      release = resolve
    }))
    ;(manager as any).scheduleLedNightMode('22:00', '06:00', 80, 10)
    expect(scheduleJob).toHaveBeenCalledTimes(2)
    expect(sendLed).not.toHaveBeenCalled()

    // The user changes brightness before hardware connects. The delayed boot
    // write must read this value instead of replaying the old value of 80.
    vi.spyOn(db, 'select').mockReturnValueOnce({
      from: () => ({ limit: async () => [{ ledNightModeEnabled: false, ledDayBrightness: 45 }] }),
    } as any)
    release()
    await vi.advanceTimersByTimeAsync(0)
    expect(sendLed).toHaveBeenCalledExactlyOnceWith(45)
  })

  it('does not send delayed initial brightness after shutdown', async () => {
    const { sendLed } = run('2026-01-15T12:00:00Z')
    let release!: () => void
    hardwareClient.connect.mockImplementationOnce(() => new Promise((resolve) => {
      release = resolve
    }))
    const apply = vi.spyOn(manager, 'applyCurrentLedBrightness')
    ;(manager as any).scheduleLedNightMode('22:00', '06:00', 80, 10)
    await manager.shutdown()
    release()
    await vi.advanceTimersByTimeAsync(0)
    expect(apply).not.toHaveBeenCalled()
    expect(sendLed).not.toHaveBeenCalled()
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// Incremental upsert / cancel — the API that route handlers call instead of
// reloadSchedules(). Pins:
//   1. Idempotency: upserting the same row twice leaves exactly one job.
//   2. No-wipe: mutating one row's job doesn't touch any other row's job.
//   3. Disabled rows act as cancel: upsertX({enabled:false, ...}) removes the
//      existing job rather than scheduling a disabled-but-armed timer.
//   4. yggdrasil-49 regression: an unrelated upsert at HH:MM:04 (inside an
//      alarm's fire window) does NOT cancel-and-recreate the alarm job, so
//      its `nextInvocation` is not bumped 7 days into the future.
// ─────────────────────────────────────────────────────────────────────────────
describe('JobManager incremental upsert/cancel', () => {
  let manager: JobManager

  // Use a far-future date so weekly cron jobs registered in these tests sit
  // safely in the next-invocation window and won't accidentally fire.
  const baseTemp = {
    id: 1,
    side: 'left' as const,
    dayOfWeek: 'monday' as const,
    time: '22:00',
    temperature: 68,
    enabled: true,
    createdAt: new Date(0),
    updatedAt: new Date(0),
  }
  const basePower = {
    id: 1,
    side: 'left' as const,
    dayOfWeek: 'monday' as const,
    onTime: '22:00',
    offTime: '07:00', endAction: 'turn_off' as const,
    onTemperature: 75,
    enabled: true,
    createdAt: new Date(0),
    updatedAt: new Date(0),
  }
  const baseAlarm = {
    id: 1,
    side: 'left' as const,
    dayOfWeek: 'monday' as const,
    time: '07:00',
    vibrationIntensity: 50,
    vibrationPattern: 'rise' as const,
    duration: 120,
    alarmTemperature: 80,
    wakeWindow: 0,
    snoozeDuration: 300,
    snoozeTaper: 0,
    enabled: true,
    createdAt: new Date(0),
    updatedAt: new Date(0),
  }

  beforeEach(() => {
    manager = new JobManager('UTC', {
      heartbeatIntervalMs: 1_000_000,
      heartbeatStaleMs: 90_000,
    })
  })

  afterEach(async () => {
    await manager.shutdown()
  })

  it('upsertTemperatureJob is idempotent: two calls with the same row leave one job', () => {
    manager.upsertTemperatureJob(baseTemp)
    manager.upsertTemperatureJob(baseTemp)
    const jobs = manager.getScheduler().getJobs().filter(j => j.id === `temp-${baseTemp.id}`)
    expect(jobs).toHaveLength(1)
    expect(jobs[0].type).toBe(JobType.TEMPERATURE)
  })

  it('registers exact metadata for temperature, power, and alarm jobs', () => {
    manager.upsertTemperatureJob(baseTemp)
    manager.upsertPowerJob(basePower)
    manager.upsertAlarmJob(baseAlarm)
    const scheduler = manager.getScheduler()

    expect(scheduler.getJob('temp-1')?.metadata).toEqual({
      scheduleId: 1,
      side: 'left',
      targetTemperature: 68,
    })
    expect(scheduler.getJob('power-on-1')?.metadata).toEqual({
      scheduleId: 1,
      side: 'left',
      targetTemperature: 75,
    })
    expect(scheduler.getJob('power-off-1')?.metadata).toEqual({
      scheduleId: 1,
      side: 'left',
    })
    expect(scheduler.getJob('alarm-1')?.metadata).toEqual({
      scheduleId: 1,
      side: 'left',
      targetTemperature: 80,
    })
  })

  it('registers exact daily prime and reboot cron expressions', () => {
    ;(manager as any).scheduleDailyPriming('14:05')
    ;(manager as any).scheduleDailyReboot('03:07')

    expect(manager.getScheduler().getJob('daily-prime')?.schedule).toBe('5 14 * * *')
    expect(manager.getScheduler().getJob('daily-reboot')?.schedule).toBe('7 3 * * *')
  })

  it('maintain replaces shutdown jobs with power-on only and turn-off restores them', () => {
    manager.upsertPowerJob(basePower)
    manager.upsertPowerJob({ ...basePower, endAction: 'maintain' })
    expect(manager.getScheduler().getJobs().some(j => j.id === 'power-on-1')).toBe(true)
    expect(manager.getScheduler().getJobs().some(j => j.id === 'power-off-1')).toBe(false)
    manager.upsertPowerJob({ ...basePower, endAction: 'turn_off' })
    expect(manager.getScheduler().getJobs().some(j => j.id === 'power-off-1')).toBe(true)
  })

  it('upsertPowerJob schedules both on+off, cancelPowerJob removes both', () => {
    manager.upsertPowerJob(basePower)
    const sched = manager.getScheduler()
    expect(sched.getJob(`power-on-${basePower.id}`)).toBeDefined()
    expect(sched.getJob(`power-off-${basePower.id}`)).toBeDefined()

    manager.cancelPowerJob(basePower.id)
    expect(sched.getJob(`power-on-${basePower.id}`)).toBeUndefined()
    expect(sched.getJob(`power-off-${basePower.id}`)).toBeUndefined()
  })

  it('upsertAlarmJob with enabled=false acts as cancel', () => {
    manager.upsertAlarmJob(baseAlarm)
    expect(manager.getScheduler().getJob(`alarm-${baseAlarm.id}`)).toBeDefined()

    manager.upsertAlarmJob({ ...baseAlarm, enabled: false })
    expect(manager.getScheduler().getJob(`alarm-${baseAlarm.id}`)).toBeUndefined()
  })

  it('upsertTemperatureJob with enabled=false acts as cancel', () => {
    manager.upsertTemperatureJob(baseTemp)
    expect(manager.getScheduler().getJob(`temp-${baseTemp.id}`)).toBeDefined()

    manager.upsertTemperatureJob({ ...baseTemp, enabled: false })
    expect(manager.getScheduler().getJob(`temp-${baseTemp.id}`)).toBeUndefined()
  })

  it('upsertPowerJob with enabled=false acts as cancel of both on+off', () => {
    manager.upsertPowerJob(basePower)
    expect(manager.getScheduler().getJob(`power-on-${basePower.id}`)).toBeDefined()
    expect(manager.getScheduler().getJob(`power-off-${basePower.id}`)).toBeDefined()

    manager.upsertPowerJob({ ...basePower, enabled: false })
    expect(manager.getScheduler().getJob(`power-on-${basePower.id}`)).toBeUndefined()
    expect(manager.getScheduler().getJob(`power-off-${basePower.id}`)).toBeUndefined()
  })

  it('cancelX is a no-op when the job is absent', () => {
    expect(() => manager.cancelTemperatureJob(999)).not.toThrow()
    expect(() => manager.cancelPowerJob(999)).not.toThrow()
    expect(() => manager.cancelAlarmJob(999)).not.toThrow()
  })

  it('no-wipe: upserting one alarm leaves an unrelated temperature job untouched', () => {
    manager.upsertTemperatureJob(baseTemp)
    const tempJobBefore = manager.getScheduler().getJob(`temp-${baseTemp.id}`)
    expect(tempJobBefore).toBeDefined()
    const nextBefore = manager.getScheduler().getNextInvocation(`temp-${baseTemp.id}`)?.getTime()

    // Upsert an unrelated alarm — the temperature job's identity and next-fire
    // time must not move. reloadSchedules() would have cancelled+recreated it.
    manager.upsertAlarmJob(baseAlarm)
    const tempJobAfter = manager.getScheduler().getJob(`temp-${baseTemp.id}`)
    expect(tempJobAfter).toBe(tempJobBefore) // same object identity → not recreated
    expect(manager.getScheduler().getNextInvocation(`temp-${baseTemp.id}`)?.getTime()).toBe(nextBefore)
  })

  it('yggdrasil-49 regression: upserting an unrelated row inside an alarm fire-window does not bump the alarm', () => {
    // Schedule the alarm and remember its next invocation.
    manager.upsertAlarmJob(baseAlarm)
    const alarmJobBefore = manager.getScheduler().getJob(`alarm-${baseAlarm.id}`)
    expect(alarmJobBefore).toBeDefined()
    const nextBefore = manager.getScheduler().getNextInvocation(`alarm-${baseAlarm.id}`)?.getTime()
    expect(nextBefore).toBeDefined()

    // Simulate the mutation landing 4s past the cron minute. With the old
    // reloadSchedules() this would cancel-and-recreate every recurring job;
    // the alarm whose `time` already passed today would skip to next week.
    manager.upsertTemperatureJob({ ...baseTemp, id: 99, temperature: 70 })

    // The alarm's underlying job is the same instance and its nextInvocation
    // hasn't moved. Net effect: the alarm still fires this week.
    const alarmJobAfter = manager.getScheduler().getJob(`alarm-${baseAlarm.id}`)
    expect(alarmJobAfter).toBe(alarmJobBefore)
    expect(manager.getScheduler().getNextInvocation(`alarm-${baseAlarm.id}`)?.getTime()).toBe(nextBefore)
  })

  describe('wake window', () => {
    const windows = () => (manager as unknown as { wakeWindows: WakeWindows }).wakeWindows
    const DAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'] as const
    /** Weekly slot `minutes` from now in UTC (the manager's timezone). */
    const inMinutes = (minutes: number) => {
      const d = new Date(Date.now() + minutes * 60_000)
      return { dayOfWeek: DAYS[d.getUTCDay()], time: `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}` }
    }

    it('schedules a window-opening job that many minutes before the alarm', () => {
      manager.upsertAlarmJob({ ...baseAlarm, wakeWindow: 20 })
      const job = manager.getScheduler().getJob('alarm-window-1')
      expect(job?.type).toBe(JobType.WAKE_WINDOW)
      expect(job?.schedule).toBe('40 6 * * 1')
      expect(job?.metadata).toEqual({ scheduleId: 1, side: 'left' })
    })

    it('opens the window across midnight on the previous day', () => {
      manager.upsertAlarmJob({ ...baseAlarm, time: '00:10', wakeWindow: 20 })
      expect(manager.getScheduler().getJob('alarm-window-1')?.schedule).toBe('50 23 * * 0')
    })

    it('has no window job when the window is off, and drops it when turned off or cancelled', () => {
      manager.upsertAlarmJob(baseAlarm)
      expect(manager.getScheduler().getJob('alarm-window-1')).toBeUndefined()
      manager.upsertAlarmJob({ ...baseAlarm, wakeWindow: 15 })
      expect(manager.getScheduler().getJob('alarm-window-1')).toBeDefined()
      manager.upsertAlarmJob({ ...baseAlarm, wakeWindow: 0 })
      expect(manager.getScheduler().getJob('alarm-window-1')).toBeUndefined()
      manager.upsertAlarmJob({ ...baseAlarm, wakeWindow: 15 })
      manager.cancelAlarmJob(1)
      expect(manager.getScheduler().getJob('alarm-window-1')).toBeUndefined()
      expect(manager.getScheduler().getJob('alarm-1')).toBeUndefined()
    })

    it('starts watching right away when scheduled inside the window', () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {})
      manager.upsertAlarmJob({ ...baseAlarm, ...inMinutes(5), wakeWindow: 10 })
      expect(windows().isOpen(1)).toBe(true)
      manager.cancelAlarmJob(1)
      expect(windows().isOpen(1)).toBe(false)
    })

    it('does not watch before the window opens', () => {
      manager.upsertAlarmJob({ ...baseAlarm, ...inMinutes(30), wakeWindow: 10 })
      expect(windows().isOpen(1)).toBe(false)
    })

    it('stops watching when the window is turned off', () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {})
      manager.upsertAlarmJob({ ...baseAlarm, ...inMinutes(5), wakeWindow: 10 })
      manager.upsertAlarmJob({ ...baseAlarm, ...inMinutes(5), wakeWindow: 0 })
      expect(windows().isOpen(1)).toBe(false)
    })

    it('does not open a window without an upcoming alarm invocation', () => {
      vi.spyOn(manager.getScheduler(), 'getNextInvocation').mockReturnValue(null)
      const open = vi.spyOn(windows(), 'open')
      manager.upsertAlarmJob({ ...baseAlarm, wakeWindow: 20 })
      expect(open).not.toHaveBeenCalled()
      expect(windows().isOpen(baseAlarm.id)).toBe(false)
    })

    it('the window-opening job watches the alarm and wires its early-fire callback', async () => {
      const schedule = vi.spyOn(manager.getScheduler(), 'scheduleJob')
      const next = vi.spyOn(manager.getScheduler(), 'getNextInvocation')
        .mockReturnValue(new Date(Date.now() + 30 * 60_000))
      const open = vi.spyOn(windows(), 'open').mockImplementation(() => {})
      const run = vi.spyOn(manager, 'runAlarmJob').mockResolvedValue()
      const alarm = { ...baseAlarm, wakeWindow: 20 }
      manager.upsertAlarmJob(alarm)
      expect(open).not.toHaveBeenCalled()
      const due = new Date(Date.now() + 20 * 60_000)
      next.mockReturnValue(due)
      const callback = schedule.mock.calls.find(([id]) => id === 'alarm-window-1')?.[3]
      if (!callback) throw new Error('Missing window-opening job')
      await callback()
      expect(open).toHaveBeenCalledExactlyOnceWith(1, 'left', due, 20, expect.any(Function))
      await open.mock.calls[0][4]()
      expect(run).toHaveBeenCalledExactlyOnceWith(alarm)
    })

    it('the registered alarm job runs the set-time early-fire check', async () => {
      const schedule = vi.spyOn(manager.getScheduler(), 'scheduleJob')
      const run = vi.spyOn(manager, 'runScheduledAlarm').mockResolvedValue()
      manager.upsertAlarmJob(baseAlarm)
      const callback = schedule.mock.calls.find(([id]) => id === 'alarm-1')?.[3]
      if (!callback) throw new Error('Missing alarm job')
      await callback()
      expect(run).toHaveBeenCalledExactlyOnceWith(baseAlarm)
    })

    it('the set-time job skips an alarm that already fired early, and fires otherwise', async () => {
      const run = vi.spyOn(manager, 'runAlarmJob').mockResolvedValue()
      vi.spyOn(console, 'log').mockImplementation(() => {})
      const claim = vi.spyOn(windows(), 'claim').mockReturnValueOnce(true)
      await manager.runScheduledAlarm(baseAlarm)
      expect(claim).toHaveBeenCalledWith(1)
      expect(run).not.toHaveBeenCalled()
      await manager.runScheduledAlarm(baseAlarm)
      expect(run).toHaveBeenCalledWith(baseAlarm)
    })
  })

  it('alarm CRUD via incremental helpers completes well under the 200ms unit-test budget', () => {
    const start = performance.now()
    for (let i = 0; i < 50; i++) {
      manager.upsertAlarmJob({ ...baseAlarm, id: i, time: '07:00' })
    }
    for (let i = 0; i < 50; i++) {
      manager.cancelAlarmJob(i)
    }
    const elapsed = performance.now() - start
    // 100 ops well under 200ms — incremental work is O(1) per call, no DB scan.
    expect(elapsed).toBeLessThan(200)
  })

  it('upsertRebootJob with rebootDaily=false cancels any existing daily-reboot job', () => {
    manager.upsertRebootJob(true, '03:00')
    expect(manager.getScheduler().getJob('daily-reboot')).toBeDefined()
    manager.upsertRebootJob(false, '03:00')
    expect(manager.getScheduler().getJob('daily-reboot')).toBeUndefined()
  })

  it('upsertPrimeJob (re)schedules all three prime-related jobs together', () => {
    manager.upsertPrimeJob(true, '14:00')
    const sched = manager.getScheduler()
    expect(sched.getJob('daily-prime')).toBeDefined()
    expect(sched.getJob('prime-prereboot')).toBeDefined()
    expect(sched.getJob('pre-prime-calibration')).toBeDefined()

    manager.cancelPrimeJob()
    expect(sched.getJob('daily-prime')).toBeUndefined()
    expect(sched.getJob('prime-prereboot')).toBeUndefined()
    expect(sched.getJob('pre-prime-calibration')).toBeUndefined()
  })

  it('upsertPrimeJob with primePodDaily=false cancels any existing prime jobs', () => {
    manager.upsertPrimeJob(true, '14:00')
    manager.upsertPrimeJob(false, '14:00')
    const sched = manager.getScheduler()
    expect(sched.getJob('daily-prime')).toBeUndefined()
    expect(sched.getJob('prime-prereboot')).toBeUndefined()
    expect(sched.getJob('pre-prime-calibration')).toBeUndefined()
  })

  it('upsertLedNightMode applies day brightness immediately when disabled (200ms LED budget)', async () => {
    const sendLed = vi.fn(async () => {})
    ;(manager as any).sendLedBrightness = sendLed

    // First enable so jobs exist.
    await manager.upsertLedNightMode(true, '22:00', '06:00', 80, 10)
    expect(manager.getScheduler().getJob('led-night-start')).toBeDefined()

    // Now disable — jobs cancelled, day brightness restored on the hardware.
    sendLed.mockClear()
    const start = performance.now()
    await manager.upsertLedNightMode(false, '22:00', '06:00', 80, 10)
    const elapsed = performance.now() - start
    expect(manager.getScheduler().getJob('led-night-start')).toBeUndefined()
    expect(manager.getScheduler().getJob('led-night-end')).toBeUndefined()
    expect(sendLed).toHaveBeenCalledWith(80)
    expect(elapsed).toBeLessThan(200)
  })

  it('upsertLedNightMode swallows sendLedBrightness failure on disable so the route still succeeds', async () => {
    const sendLed = vi.fn(async () => {
      throw new Error('DAC not connected')
    })
    ;(manager as any).sendLedBrightness = sendLed
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    await expect(
      manager.upsertLedNightMode(false, '22:00', '06:00', 80, 10)
    ).resolves.toBeUndefined()
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('LED night mode'),
      expect.any(Error),
    )
    warn.mockRestore()
  })

  it('upsertLedNightMode with enabled=true but null times is a no-op (cancel without day-brightness restore)', async () => {
    const sendLed = vi.fn(async () => {})
    ;(manager as any).sendLedBrightness = sendLed

    await manager.upsertLedNightMode(true, '22:00', '06:00', 80, 10)
    sendLed.mockClear()

    // enabled=true so the `if (!enabled)` restore branch must NOT fire — but the
    // outer guard still cancels the cron jobs because times are null.
    await manager.upsertLedNightMode(true, null, '06:00', 80, 10)
    expect(manager.getScheduler().getJob('led-night-start')).toBeUndefined()
    expect(manager.getScheduler().getJob('led-night-end')).toBeUndefined()
    expect(sendLed).not.toHaveBeenCalled()
  })

  it('upsertAwayMode schedules away-start and away-return when values are non-null', () => {
    const future = new Date(Date.now() + 7 * 86_400_000).toISOString()
    const later = new Date(Date.now() + 8 * 86_400_000).toISOString()
    manager.upsertAwayMode('left', future, later)
    expect(manager.getScheduler().getJob('away-start-left')).toBeDefined()
    expect(manager.getScheduler().getJob('away-return-left')).toBeDefined()
  })

  it.each([
    ['start only', 'left', 7, null, 'away-start-left'],
    ['return only', 'right', null, 8, 'away-return-right'],
  ] as const)('upsertAwayMode schedules a %s window', (_label, side, startDays, returnDays, expectedId) => {
    const date = (days: number | null) => days == null
      ? null
      : new Date(Date.now() + days * 86_400_000).toISOString()

    manager.upsertAwayMode(side, date(startDays), date(returnDays))

    expect(manager.getScheduler().getJob(expectedId)).toBeDefined()
  })

  it('upsertAwayMode cancels existing jobs when both inputs are null', () => {
    const future = new Date(Date.now() + 7 * 86_400_000).toISOString()
    const later = new Date(Date.now() + 8 * 86_400_000).toISOString()
    manager.upsertAwayMode('left', future, later)
    manager.upsertAwayMode('left', null, null)
    expect(manager.getScheduler().getJob('away-start-left')).toBeUndefined()
    expect(manager.getScheduler().getJob('away-return-left')).toBeUndefined()
  })
})
// ─────────────────────────────────────────────────────────────────────────────
// sendLedBrightness CBOR wire format. Frank's SetSettings (cmd 8) silently
// ignores unknown keys — so the test pins the exact key ("lb") and value the
// firmware actually consumes. Belt-and-suspenders: the key-bytes regex (`626c62`)
// pins the wire key name independent of cbor-x's map-header encoding; the
// decode round-trip is the authoritative structural check.
// ─────────────────────────────────────────────────────────────────────────────
describe('JobManager.sendLedBrightness CBOR payload', () => {
  let manager: JobManager

  beforeEach(() => {
    manager = new JobManager('UTC')
    ;(sendCommand as ReturnType<typeof vi.fn>).mockClear()
  })

  afterEach(async () => {
    await manager.shutdown()
  })

  it('encodes {lb: N} under SET_SETTINGS — not the legacy ledBrightness key', async () => {
    await (manager as any).sendLedBrightness(42)

    expect(sendCommand).toHaveBeenCalledTimes(1)
    const [cmd, hex] = (sendCommand as ReturnType<typeof vi.fn>).mock.calls[0] as [HardwareCommand, string]
    expect(cmd).toBe(HardwareCommand.SET_SETTINGS)

    // Wire format check: the key bytes for "lb" (text2 → 62 6c 62) must be
    // present. The value byte is verified by the decode round-trip below;
    // pinning it with an anchored regex would falsely fail if cbor-x ever
    // emitted an indefinite-length map terminator (`ff`).
    expect(hex).toMatch(/626c62/)

    // Decode round-trip — authoritative source of truth.
    const decoded = cborDecode(Buffer.from(hex, 'hex'))
    expect(decoded).toEqual({ lb: 42 })
    expect(decoded).not.toHaveProperty('ledBrightness')
  })

  it('encodes 0 (full-dim) without ambiguity', async () => {
    await (manager as any).sendLedBrightness(0)
    const [, hex] = (sendCommand as ReturnType<typeof vi.fn>).mock.calls[0] as [HardwareCommand, string]
    const decoded = cborDecode(Buffer.from(hex, 'hex'))
    expect(decoded).toEqual({ lb: 0 })
  })

  it('encodes 100 (full-bright) as a single-byte uint', async () => {
    await (manager as any).sendLedBrightness(100)
    const [, hex] = (sendCommand as ReturnType<typeof vi.fn>).mock.calls[0] as [HardwareCommand, string]
    const decoded = cborDecode(Buffer.from(hex, 'hex'))
    expect(decoded).toEqual({ lb: 100 })
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// computeCurrentLedBrightness — the in-window math is exercised exhaustively
// via scheduleLedNightMode tests above. These cover the branches that path
// doesn't reach: night mode disabled, null start/end (corrupted DB row).
// applyCurrentLedBrightness has its own short check that exits cleanly when
// the device_settings row is missing.
// ─────────────────────────────────────────────────────────────────────────────
describe('JobManager.computeCurrentLedBrightness — out-of-window branches', () => {
  let manager: JobManager

  beforeEach(() => {
    manager = new JobManager('UTC')
  })

  afterEach(async () => {
    await manager.shutdown()
  })

  it('returns day brightness when night mode is disabled', () => {
    const result = (manager as any).computeCurrentLedBrightness(false, '22:00', '06:00', 80, 10)
    expect(result).toBe(80)
  })

  it('returns day brightness when night start time is null (mis-seeded row)', () => {
    const result = (manager as any).computeCurrentLedBrightness(true, null, '06:00', 80, 10)
    expect(result).toBe(80)
  })

  it('returns day brightness when night end time is null', () => {
    const result = (manager as any).computeCurrentLedBrightness(true, '22:00', null, 80, 10)
    expect(result).toBe(80)
  })
})

describe('JobManager.applyCurrentLedBrightness', () => {
  let manager: JobManager

  beforeEach(() => {
    manager = new JobManager('UTC')
    ;(sendCommand as ReturnType<typeof vi.fn>).mockClear()
  })

  afterEach(async () => {
    await manager.shutdown()
  })

  it('is a no-op when device_settings is empty (fresh install)', async () => {
    await manager.applyCurrentLedBrightness()
    expect(sendCommand).not.toHaveBeenCalled()
  })

  it('does not write brightness when a pending settings read finishes after shutdown', async () => {
    let releaseSettings!: (rows: unknown[]) => void
    const settings = new Promise<unknown[]>((resolve) => {
      releaseSettings = resolve
    })
    vi.spyOn(db, 'select').mockReturnValueOnce({
      from: () => ({ limit: () => settings }),
    } as any)
    const applying = manager.applyCurrentLedBrightness()
    await manager.shutdown()
    releaseSettings([{ ledNightModeEnabled: false, ledDayBrightness: 45 }])
    await applying

    expect(sendCommand).not.toHaveBeenCalled()
  })

  it('sends day brightness CBOR when night mode is disabled', async () => {
    vi.spyOn(db, 'select').mockReturnValueOnce({
      from: () => ({
        limit: async () => [{
          ledNightModeEnabled: false,
          ledNightStartTime: '22:00',
          ledNightEndTime: '06:00',
          ledDayBrightness: 75,
          ledNightBrightness: 10,
        }],
      }),
    } as any)
    await manager.applyCurrentLedBrightness()
    expect(sendCommand).toHaveBeenCalledWith(HardwareCommand.SET_SETTINGS, expect.any(String))
    const [, hex] = (sendCommand as ReturnType<typeof vi.fn>).mock.calls[0]
    expect(cborDecode(Buffer.from(hex, 'hex'))).toEqual({ lb: 75 })
  })
})

describe('JobManager.loadSchedules event-loop yielding', () => {
  let manager: JobManager

  beforeEach(() => {
    manager = new JobManager('UTC')
  })

  afterEach(async () => {
    await manager.shutdown()
    vi.restoreAllMocks()
  })

  it('awaits setImmediate every 25 entries so the event loop can service I/O', async () => {
    // Keep elapsed time below the budget to isolate the row-count backstop.
    vi.spyOn(performance, 'now').mockReturnValue(0)
    // 120 rows across four loops require four count-based yields.
    const rows = Array.from({ length: 30 }, (_, i) => ({ id: i + 1, enabled: false }))
    vi.spyOn(db, 'select').mockImplementation((() => ({
      from: () => {
        const q: any = {
          where: () => q,
          limit: () => Promise.resolve([]),
          then: (resolve: (v: any) => void) => resolve(rows),
        }
        return q
      },
    })) as any)

    const setImmediateSpy = vi.spyOn(global, 'setImmediate') as unknown as ReturnType<typeof vi.fn>
    await manager.loadSchedules()
    // The system schedules call also runs but uses .limit, not the looped path.
    expect(setImmediateSpy).toHaveBeenCalledTimes(4)
  })

  it.each([
    ['temperatureSchedules', 12, 1],
    ['alarmSchedules', 12, 1],
    ['powerSchedules', 12, 1],
    ['temperatureSchedules', 3, 3],
  ] as const)('services pending I/O during %s with %dms registrations', async (tableName, registrationMs, firstBatchSize) => {
    let elapsedMs = 0
    vi.spyOn(performance, 'now').mockImplementation(() => elapsedMs)
    const rows = Array.from({ length: 12 }, (_, i) => ({
      id: i + 1, enabled: true, side: 'left', dayOfWeek: 1, time: '22:00', temperature: 75,
      onTime: '22:00', offTime: '07:00', endAction: 'turn_off' as const, onTemperature: 75,
    }))
    vi.spyOn(db, 'select').mockImplementation((() => ({
      from: (table: any) => {
        const query: any = Promise.resolve(table._.name === tableName ? rows : [])
        query.where = () => query
        query.limit = () => query
        return query
      },
    })) as any)
    const register = vi.spyOn(manager.getScheduler(), 'scheduleJob').mockImplementation(() => {
      // A single synchronous cron registration on the Pod can exceed the 8ms
      // budget. Advance a monotonic clock without burning host CPU in the test.
      elapsedMs += registrationMs
      return {} as any
    })
    let registrationsAtIo: number | undefined
    const ioReady = new Promise<void>((resolve) => {
      setImmediate(() => {
        registrationsAtIo = register.mock.calls.length
        resolve()
      })
    })

    await manager.loadSchedules()
    // A fixed 25-row batch never yields for these 12 rows; this callback would
    // still be pending until after the entire schedule load completed.
    expect(registrationsAtIo).toBe(firstBatchSize)
    await ioReady
    expect(register).toHaveBeenCalledTimes(tableName === 'powerSchedules' ? 24 : 12)
  })
})

describe('JobManager residual mutation contracts', () => {
  let manager: JobManager

  const row = {
    enabled: true,
    createdAt: new Date(0),
    updatedAt: new Date(0),
  }

  function queryRows(rows: unknown[]): any {
    const query: any = Promise.resolve(rows)
    query.where = () => query
    query.limit = () => query
    return query
  }

  function required<T>(value: T | undefined, label: string): T {
    if (value === undefined) throw new Error(`Missing captured ${label}`)
    return value
  }

  function mockSelectRows(...results: unknown[][]): ReturnType<typeof vi.spyOn> {
    const select = vi.spyOn(db, 'select') as any
    for (const rows of results) {
      select.mockReturnValueOnce({ from: () => queryRows(rows) })
    }
    return select
  }

  function captureOneTimeJobs(): Map<string, { handler: () => Promise<void>, metadata: unknown }> {
    const captured = new Map<string, { handler: () => Promise<void>, metadata: unknown }>()
    vi.spyOn(manager.getScheduler(), 'scheduleOneTimeJob').mockImplementation((
      id,
      type,
      fireDate,
      handler,
      metadata,
    ) => {
      captured.set(id, { handler, metadata })
      return {
        id,
        type,
        schedule: fireDate.toISOString(),
        job: { cancel: vi.fn() },
        metadata,
      } as any
    })
    return captured
  }

  beforeEach(() => {
    manager = new JobManager('UTC', {
      heartbeatIntervalMs: 1_000_000,
      heartbeatStaleMs: 90_000,
    })
    for (const mock of Object.values(hardwareClient)) mock.mockClear()
    for (const mock of Object.values(control)) mock.mockClear()
    hardwareClient.connect.mockResolvedValue(undefined)
    hardwareClient.setTemperature.mockResolvedValue(undefined)
    hardwareClient.setPower.mockResolvedValue(undefined)
    vi.mocked(broadcastMutationStatus).mockClear()
    pumpStallMock.shouldBlock.mockReset().mockReturnValue(false)
    writeFileMock.mockClear()
    renameMock.mockClear()
    execMock.mockReset()
  })

  afterEach(async () => {
    delete process.env.CALIBRATION_TRIGGER_PATH
    vi.useRealTimers()
    await manager.shutdown()
    vi.restoreAllMocks()
  })

  describe('single-sleeper mirror', () => {
    beforeEach(() => {
      vi.spyOn(manager as any, 'alarmWarmupEnd').mockResolvedValue(null)
    })
    const awayRows = (left: boolean, right: boolean) => [{ side: 'left', awayMode: left }, { side: 'right', awayMode: right }]
    const selectReturns = (...results: unknown[][]) => {
      // Ownership is persistent state and is read again at each write boundary.
      const modes = results.shift() as ReturnType<typeof awayRows>
      vi.spyOn(manager as any, 'awayModes').mockResolvedValue({ ...Object.fromEntries(modes.map(r => [r.side, { awayMode: r.awayMode }])), unusedZoneMode: 'follow' })
      const spy = vi.spyOn(db, 'select')
      for (const rows of results) spy.mockReturnValueOnce({ from: () => queryRows(rows) } as any)
      return spy
    }
    const power = { ...row, id: 21, side: 'left' as const, dayOfWeek: 'monday' as const, onTime: '22:00', offTime: '07:00', endAction: 'turn_off' as const, onTemperature: 79 }

    beforeEach(() => {
      vi.spyOn(manager, 'hasActiveRunOnceSession').mockResolvedValue(false)
    })

    it.each(['off', 'independent', 'follow'] as const)('applies %s zone policy without waking an absent partner', async (unusedZoneMode) => {
      vi.spyOn(manager as any, 'awayModes').mockResolvedValue({ bedMode: 'solo-left', unusedZoneMode })
      await manager.runPowerOnJob(power)
      expect(control.powerOnLocked.mock.calls.map(call => call[0])).toEqual(unusedZoneMode === 'follow' ? ['left', 'right'] : ['left'])
      control.powerOnLocked.mockClear()
      await manager.runPowerOnJob({ ...power, side: 'right' })
      expect(control.powerOnLocked.mock.calls.map(call => call[0])).toEqual(unusedZoneMode === 'independent' ? ['right'] : [])
      await manager.runAlarmJob({ ...row, side: 'right' } as any)
      expect(hardwareClient.setAlarm).not.toHaveBeenCalled()
    })

    it('turns off the unused zone when changing from follow to off and restores its own schedule when independent', async () => {
      const modes = { bedMode: 'solo-left', unusedZoneMode: 'off' }
      vi.spyOn(manager as any, 'awayModes').mockImplementation(async () => modes)
      await manager.applyBedConfiguration()
      expect(control.powerOffLocked).toHaveBeenCalledExactlyOnceWith('right')
      control.powerOffLocked.mockClear()
      control.reconcileLocked.mockClear()
      modes.unusedZoneMode = 'independent'
      await manager.applyBedConfiguration()
      expect(control.powerOffLocked).not.toHaveBeenCalled()
      expect(control.reconcileLocked.mock.calls).toEqual([['left'], ['right']])
    })

    it('keeps auto-off entry evidence when scheduled shutdown cannot connect', async () => {
      resetPresenceSession('left')
      markSessionOccupied('left', Date.now())
      selectReturns(awayRows(false, false))
      hardwareClient.connect.mockRejectedValueOnce(new Error('offline'))
      await expect(manager.runPowerOffJob(power)).rejects.toThrow('offline')
      expect(control.powerOffLocked).not.toHaveBeenCalled()
      expect(presenceSession.shutdownUnconfirmed.left).toBe(true)
      expect(presenceSession.occupiedSincePowerOn.left).toBe(true)
      resetPresenceSession('left')
    })

    it('powers the away side on and off with the sleeper\'s schedule', async () => {
      selectReturns(awayRows(false, true))
      await manager.runPowerOnJob(power)
      expect(control.powerOnLocked.mock.calls).toEqual([['left', 79], ['right', 79]])
      selectReturns(awayRows(false, true))
      await manager.runPowerOffJob(power)
      expect(control.powerOffLocked.mock.calls).toEqual([['left'], ['right']])
    })

    it('does not re-power the mirror after a both-away shutdown overtakes the scheduled write', async () => {
      const modes = { unusedZoneMode: 'follow', left: { awayMode: false }, right: { awayMode: true } }
      vi.spyOn(manager as any, 'awayModes').mockImplementation(async () => modes)
      let releaseOn!: () => void
      let startedOn!: () => void
      const started = new Promise<void>((resolve) => {
        startedOn = resolve
      })
      const paused = new Promise<void>((resolve) => {
        releaseOn = resolve
      })
      control.powerOnLocked.mockImplementationOnce(async () => {
        startedOn()
        await paused
      })
      const powerOn = manager.runPowerOnJob(power)
      await started
      modes.left.awayMode = true
      const shutdown = manager.applyAwayMode('left')
      releaseOn()
      await Promise.all([powerOn, shutdown])
      expect(control.powerOffLocked.mock.calls).toEqual([['left'], ['right']])
      expect(control.powerOnLocked.mock.calls).toEqual([['left', 79]])
    })

    it.each([new Error('settings unavailable'), 'settings unavailable'])('falls back to the schedule side when ownership cannot be read (%s)', async (failure) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      vi.spyOn(manager as any, 'awayModes').mockRejectedValue(failure)
      await manager.runPowerOnJob({ ...power, onTemperature: null as unknown as number })
      expect(control.powerOnLocked).toHaveBeenCalledExactlyOnceWith('left', 75)
      expect(warn).toHaveBeenCalledWith('[jobManager] could not read away mode for left:', 'settings unavailable')
    })

    it.each([
      { source: 'schedule', blocked: 'pump-stall', reason: 'pump-stall' },
      { source: 'manual', blocked: null, reason: 'manual' },
      { source: null, blocked: null, reason: 'no target' },
    ])('reports why a mirrored temperature row is deferred ($reason)', async ({ source, blocked, reason }) => {
      const log = vi.spyOn(console, 'log').mockImplementation(() => {})
      control.reconcile.mockResolvedValueOnce({ source, blocked } as any)
      selectReturns(awayRows(false, true))
      await manager.runTemperatureJob({ ...row, id: 23, side: 'left', dayOfWeek: 'monday', time: '22:20', temperature: 68 })
      expect(log).toHaveBeenCalledWith(`[jobManager] temperature schedule 23 deferred: ${reason}`)
      expect(control.reconcile.mock.calls).toEqual([['left'], ['right']])
    })

    it('drives only the row\'s own side when nobody is away', async () => {
      selectReturns(awayRows(false, false))
      await manager.runPowerOnJob(power)
      expect(control.powerOnLocked.mock.calls).toEqual([['left', 79]])
    })

    it('ignores an away side\'s own rows so they cannot fight the sleeper\'s mirror', async () => {
      const log = vi.spyOn(console, 'log').mockImplementation(() => {})
      const ownOff = { ...power, id: 22, side: 'right' as const, onTime: '21:00', offTime: '05:00' }
      // Right is away and mirrors left: right's own 05:00 off row must not
      // power the mirror off, and its own on row must not power it on.
      selectReturns(awayRows(false, true))
      await manager.runPowerOffJob(ownOff)
      selectReturns(awayRows(false, true))
      await manager.runPowerOnJob(ownOff)
      // Both away: neither side's rows do anything.
      selectReturns(awayRows(true, true))
      await manager.runPowerOnJob(power)
      selectReturns(awayRows(true, true))
      await manager.runPowerOffJob(ownOff)
      expect(control.powerOnLocked).not.toHaveBeenCalled()
      expect(control.powerOffLocked).not.toHaveBeenCalled()
      expect(log).toHaveBeenCalledWith('[jobManager] right is away; its own schedule rows are inactive')
      expect(log).toHaveBeenCalledWith('[jobManager] left is away; its own schedule rows are inactive')
    })

    it('reconciles the mirror on the sleeper\'s temperature rows and skips the away side\'s own', async () => {
      vi.spyOn(console, 'log').mockImplementation(() => {})
      const temp = { ...row, id: 23, side: 'left' as const, dayOfWeek: 'monday' as const, time: '22:20', temperature: 68 }
      selectReturns(awayRows(false, true))
      await manager.runTemperatureJob(temp)
      expect(control.reconcile.mock.calls).toEqual([['left'], ['right']])
      control.reconcile.mockClear()
      selectReturns(awayRows(false, true))
      await manager.runTemperatureJob({ ...temp, id: 24, side: 'right' })
      expect(control.reconcile).not.toHaveBeenCalled()
    })

    it('keeps an away side\'s alarms silent', async () => {
      vi.spyOn(console, 'log').mockImplementation(() => {})
      selectReturns(awayRows(false, true))
      await manager.runAlarmJob({
        ...row,
        id: 25,
        wakeWindow: 0,
        snoozeDuration: 300,
        snoozeTaper: 0,
        side: 'right',
        dayOfWeek: 'monday',
        time: '06:30',
        alarmTemperature: 88,
        vibrationIntensity: 50,
        vibrationPattern: 'rise',
        duration: 30,
      })
      expect(hardwareClient.setAlarm).not.toHaveBeenCalled()
      expect(control.reconcileLocked).not.toHaveBeenCalled()
    })

    it('still drives the mirror when the sleeper\'s side throws, then reports the failure', async () => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => {})
      const failure = new Error('DAC timeout')
      control.powerOffLocked.mockRejectedValueOnce(failure)
      selectReturns(awayRows(false, true))
      await expect(manager.runPowerOffJob(power)).rejects.toBe(failure)
      expect(control.powerOffLocked.mock.calls).toEqual([['left'], ['right']])
      expect(error).toHaveBeenCalledWith('[jobManager] power-off-21 failed for left:', 'DAC timeout')
    })

    it('brings the away side on at the sleeper\'s target when away mode starts', async () => {
      vi.spyOn(manager as any, 'isSidePowered').mockResolvedValue(true)
      selectReturns(awayRows(true, false), [{ target: 72 }])
      await manager.syncMirroredSide('left')
      expect(control.powerOnLocked.mock.calls).toEqual([['left', 72]])
      expect(control.powerOffLocked).not.toHaveBeenCalled()
    })

    it('turns the away side off when the sleeper\'s side is off', async () => {
      vi.spyOn(manager as any, 'isSidePowered').mockResolvedValue(false)
      selectReturns(awayRows(false, true))
      await manager.syncMirroredSide('right')
      expect(control.powerOffLocked.mock.calls).toEqual([['right']])
      expect(control.powerOnLocked).not.toHaveBeenCalled()
    })

    it('powers off the side that was mirroring when the second side goes away', async () => {
      // Left went away first and has been mirroring right; now right goes
      // away too. Nothing else ever turns left off, so this must.
      selectReturns(awayRows(true, true))
      await manager.syncMirroredSide('right')
      expect(control.powerOffLocked.mock.calls).toEqual([['left']])
      expect(control.powerOnLocked).not.toHaveBeenCalled()
    })

    it('does nothing when neither side is away', async () => {
      selectReturns(awayRows(false, false))
      await manager.syncMirroredSide('left')
      expect(control.powerOnLocked).not.toHaveBeenCalled()
      expect(control.powerOffLocked).not.toHaveBeenCalled()
    })

    it.each([['left', 'right'], ['right', 'left']] as const)('cannot revive %s after %s shuts down while sync waits', async (away, sleeper) => {
      vi.spyOn(manager as any, 'awayModes').mockResolvedValue({
        unusedZoneMode: 'follow', [away]: { awayMode: true }, [sleeper]: { awayMode: false },
      })
      let powered = true
      vi.spyOn(manager as any, 'isSidePowered').mockImplementation(async () => powered)
      let release!: () => void
      control.powerOffLocked.mockImplementationOnce(async () => {
        await new Promise<void>((resolve) => {
          release = resolve
        })
        powered = false
      })
      const shutdown = manager.runPowerOffJob({ ...power, side: sleeper })
      await vi.waitFor(() => expect(control.powerOffLocked).toHaveBeenCalledWith(sleeper))
      const sync = manager.syncMirroredSide(away)
      // The sleeper is still powered, but shutdown owns its lock.
      for (let i = 0; i < 10; i++) await Promise.resolve()
      release()
      await Promise.all([sync, shutdown])
      expect(control.powerOnLocked).not.toHaveBeenCalled()
    })

    it('holds the sleeper lock until the mirror write finishes', async () => {
      vi.spyOn(manager as any, 'awayModes').mockResolvedValue({ unusedZoneMode: 'follow', left: { awayMode: false }, right: { awayMode: true } })
      vi.spyOn(manager as any, 'isSidePowered').mockResolvedValue(true)
      let release!: () => void
      control.powerOnLocked.mockImplementationOnce(() => new Promise<void>((resolve) => {
        release = resolve
      }))
      const sync = manager.syncMirroredSide('right')
      await vi.waitFor(() => expect(control.powerOnLocked).toHaveBeenCalled())
      const shutdown = manager.runPowerOffJob(power)
      for (let i = 0; i < 10; i++) await Promise.resolve()
      expect(control.powerOffLocked).not.toHaveBeenCalled()
      release()
      await Promise.all([sync, shutdown])
      expect(control.powerOffLocked.mock.calls).toEqual([['left'], ['right']])
    })

    it.each(['left', 'right'] as const)('completes both-away shutdown when %s goes away in Settings', async (side) => {
      selectReturns(awayRows(true, true))
      await manager.applyAwayMode(side)
      expect(control.powerOffLocked.mock.calls).toEqual([['left'], ['right']])
      expect(control.powerOnLocked).not.toHaveBeenCalled()
    })

    it('attempts the newly-away shutdown even if the former mirror fails', async () => {
      const failure = new Error('mirror offline')
      control.powerOffLocked.mockRejectedValueOnce(failure)
      selectReturns(awayRows(true, true))
      await expect(manager.applyAwayMode('right')).rejects.toBe(failure)
      expect(control.powerOffLocked.mock.calls).toEqual([['left'], ['right']])
    })

    it('rechecks away ownership after waiting for both locks', async () => {
      let modes = { unusedZoneMode: 'follow', left: { awayMode: true }, right: { awayMode: false } }
      vi.spyOn(manager as any, 'awayModes').mockImplementation(async () => modes)
      vi.spyOn(manager as any, 'isSidePowered').mockResolvedValue(true)
      let release!: () => void
      const held = withSideLock('left', () => new Promise<void>((resolve) => {
        release = resolve
      }))
      await Promise.resolve()
      const sync = manager.applyAwayMode('left')
      for (let i = 0; i < 10; i++) await Promise.resolve()
      modes = { unusedZoneMode: 'follow', left: { awayMode: true }, right: { awayMode: true } }
      release()
      await Promise.all([held, sync])
      expect(control.powerOnLocked).not.toHaveBeenCalled()
      expect(control.powerOffLocked.mock.calls).toEqual([['left'], ['right']])
    })

    it.each([{ targetRows: [] }, { targetRows: [{ target: null }] }])('uses the default mirror temperature without a saved target ($targetRows)', async ({ targetRows }) => {
      vi.spyOn(manager as any, 'isSidePowered').mockResolvedValue(true)
      selectReturns(awayRows(false, true), targetRows)
      await manager.syncMirroredSide('right')
      expect(control.powerOnLocked).toHaveBeenCalledExactlyOnceWith('right', 75)
    })

    it('preserves non-Error hardware failures while attempting the mirror', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {})
      control.powerOffLocked.mockRejectedValueOnce('offline')
      selectReturns(awayRows(false, true))
      await expect(manager.runPowerOffJob(power)).rejects.toBe('offline')
      expect(control.powerOffLocked.mock.calls).toEqual([['left'], ['right']])
    })

    it('respects the pump-stall guard on the away side', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      vi.spyOn(manager as any, 'isSidePowered').mockResolvedValue(true)
      pumpStallMock.shouldBlock.mockImplementation(side => side === 'right')
      selectReturns(awayRows(false, true), [{ target: 80 }])
      await manager.syncMirroredSide('right')
      expect(control.powerOnLocked).not.toHaveBeenCalled()
      expect(warn).toHaveBeenCalledWith('[jobManager] single-sleeper mirror: pump stall guard blocks right')
    })
  })

  describe('power-off during an alarm warm-up', () => {
    const power = { ...row, id: 31, side: 'left' as const, dayOfWeek: 'monday' as const, onTime: '22:00', offTime: '07:30', endAction: 'turn_off' as const, onTemperature: 80 }
    const alarmRow = { id: 5, side: 'left', enabled: true, duration: 120, wakeWindow: 0 }

    beforeEach(() => {
      vi.spyOn(manager as any, 'awayModes').mockResolvedValue({})
      vi.useFakeTimers()
      vi.setSystemTime(new Date('2026-10-01T11:30:00.000Z'))
      vi.spyOn(manager, 'hasActiveRunOnceSession').mockResolvedValue(false)
      vi.spyOn(console, 'log').mockImplementation(() => {})
    })

    const alarmIn = (minutes: number, wakeWindow = 0) => {
      vi.spyOn(db, 'select').mockReturnValueOnce({ from: () => queryRows([{ ...alarmRow, wakeWindow }]) } as any)
      vi.spyOn(manager.getScheduler(), 'getNextInvocation').mockImplementation(id =>
        id === 'alarm-5' ? new Date(Date.now() + minutes * 60_000) : null)
    }

    it('does not defer an independent unused zone for an absent sleeper alarm', async () => {
      vi.spyOn(manager as any, 'awayModes').mockResolvedValue({ bedMode: 'solo-right', unusedZoneMode: 'independent' })
      const captured = captureOneTimeJobs()
      alarmIn(10)
      await manager.runPowerOffJob(power)
      expect(control.powerOffLocked).toHaveBeenCalledExactlyOnceWith('left')
      expect(captured.has('power-off-after-alarm-left')).toBe(false)
    })

    it('keeps the active sleeper deferred shutdown when partner-away configuration changes', async () => {
      const captured = captureOneTimeJobs()
      alarmIn(10)
      await manager.runPowerOffJob(power)
      vi.spyOn(manager as any, 'awayModes').mockResolvedValue({ left: { awayMode: false }, right: { awayMode: true }, unusedZoneMode: 'off' })
      await manager.applyBedConfiguration()
      control.powerOffLocked.mockClear()
      await required(captured.get('power-off-after-alarm-left'), 'held power-off').handler()
      expect(control.powerOffLocked).toHaveBeenCalledExactlyOnceWith('left')
    })

    it('holds the power-off until the alarm has finished, then powers off', async () => {
      const captured = captureOneTimeJobs()
      const schedule = vi.mocked(manager.getScheduler().scheduleOneTimeJob)
      alarmIn(10)
      await manager.runPowerOffJob(power)
      expect(control.powerOffLocked).not.toHaveBeenCalled()
      const [id, type, fireDate] = schedule.mock.calls[0]
      expect(id).toBe('power-off-after-alarm-left')
      expect(type).toBe(JobType.POWER_OFF)
      // Alarm in 10 min + 120 s vibration + the 15 min temperature hold.
      expect(fireDate.getTime()).toBe(Date.now() + 10 * 60_000 + 120_000 + ALARM_HOLD_AFTER_MIN * 60_000)
      await required(captured.get('power-off-after-alarm-left'), 'held power-off').handler()
      expect(control.powerOffLocked).toHaveBeenCalledWith('left')
    })

    it('holds both mirrored sides for the sleeper alarm and shuts both down afterward', async () => {
      const captured = captureOneTimeJobs()
      vi.spyOn(manager as any, 'awayModes').mockResolvedValue({ unusedZoneMode: 'follow', left: { awayMode: false }, right: { awayMode: true } })
      alarmIn(10)
      await manager.runPowerOffJob(power)
      expect(control.powerOffLocked).not.toHaveBeenCalled()
      await required(captured.get('power-off-after-alarm-left'), 'held power-off').handler()
      expect(control.powerOffLocked.mock.calls).toEqual([['left'], ['right']])
    })

    it('preserves explicit mirror power-on without cancelling the sleeper deferred shutdown', async () => {
      const captured = captureOneTimeJobs()
      vi.spyOn(manager as any, 'awayModes').mockResolvedValue({ unusedZoneMode: 'follow', left: { awayMode: false }, right: { awayMode: true } })
      alarmIn(10)
      await manager.runPowerOffJob(power)
      // The device and HomeKit power-on paths release held shutdowns for the addressed side.
      manager.releaseHeldPowerOff('right')
      await required(captured.get('power-off-after-alarm-left'), 'held power-off').handler()
      expect(control.powerOffLocked.mock.calls).toEqual([['left']])

      // This override only invalidates the old hold, not the next recurring power-off.
      control.powerOffLocked.mockClear()
      vi.spyOn(manager as any, 'alarmWarmupEnd').mockResolvedValue(null)
      await manager.runPowerOffJob(power)
      expect(control.powerOffLocked.mock.calls).toEqual([['left'], ['right']])
    })

    it('leaves a maintained schedule on without holding a shutdown for the alarm', async () => {
      const schedule = vi.spyOn(manager.getScheduler(), 'scheduleOneTimeJob')
      const warmup = vi.spyOn(manager as any, 'alarmWarmupEnd')
      await manager.runPowerOffJob({ ...power, endAction: 'maintain' })
      expect(warmup).not.toHaveBeenCalled()
      expect(schedule).not.toHaveBeenCalled()
      expect(control.powerOffLocked).not.toHaveBeenCalled()
    })

    it('does not hold an away side own power-off for its hidden alarm', async () => {
      const schedule = vi.spyOn(manager.getScheduler(), 'scheduleOneTimeJob')
      vi.spyOn(manager as any, 'awayModes').mockResolvedValue({ unusedZoneMode: 'follow', left: { awayMode: true }, right: { awayMode: false } })
      alarmIn(10)
      await manager.runPowerOffJob(power)
      expect(schedule).not.toHaveBeenCalled()
      expect(control.powerOffLocked).not.toHaveBeenCalled()
    })

    it('rechecks ownership when a held power-off fires after both sides go away', async () => {
      const captured = captureOneTimeJobs()
      const modes = vi.spyOn(manager as any, 'awayModes').mockResolvedValue({ unusedZoneMode: 'follow', left: { awayMode: false }, right: { awayMode: true } })
      alarmIn(10)
      await manager.runPowerOffJob(power)
      modes.mockResolvedValue({ unusedZoneMode: 'follow', left: { awayMode: true }, right: { awayMode: true } })
      await required(captured.get('power-off-after-alarm-left'), 'held power-off').handler()
      expect(control.powerOffLocked).not.toHaveBeenCalled()
    })

    it('powers off at once when the alarm is beyond its warm-up', async () => {
      const schedule = vi.spyOn(manager.getScheduler(), 'scheduleOneTimeJob')
      alarmIn(31)
      await manager.runPowerOffJob(power)
      expect(schedule).not.toHaveBeenCalled()
      expect(control.powerOffLocked).toHaveBeenCalledWith('left')
    })

    it('holds power until the last overlapping alarm finishes, regardless of row order', async () => {
      const captured = captureOneTimeJobs()
      vi.spyOn(db, 'select').mockReturnValueOnce({ from: () => queryRows([
        { ...alarmRow, id: 5, duration: 120 },
        { ...alarmRow, id: 6, duration: 180 },
        { ...alarmRow, id: 7, duration: 60 },
      ]) } as any)
      vi.spyOn(manager.getScheduler(), 'getNextInvocation').mockImplementation(id =>
        new Date(Date.now() + (id === 'alarm-6' ? 20 : 10) * 60_000))
      await manager.runPowerOffJob(power)
      const schedule = vi.mocked(manager.getScheduler().scheduleOneTimeJob)
      expect(schedule.mock.calls[0][2].getTime()).toBe(Date.now() + 20 * 60_000 + 180_000 + ALARM_HOLD_AFTER_MIN * 60_000)
      expect(control.powerOffLocked).not.toHaveBeenCalled()
      await required(captured.get('power-off-after-alarm-left'), 'held power-off').handler()
      expect(control.powerOffLocked).toHaveBeenCalledExactlyOnceWith('left')
    })

    it('uses the wake window as the warm-up when longer', async () => {
      captureOneTimeJobs()
      alarmIn(40, 45)
      await manager.runPowerOffJob(power)
      expect(control.powerOffLocked).not.toHaveBeenCalled()
    })

    it('ignores alarms with no upcoming run', async () => {
      vi.spyOn(db, 'select').mockReturnValueOnce({ from: () => queryRows([alarmRow]) } as any)
      vi.spyOn(manager.getScheduler(), 'getNextInvocation').mockReturnValue(null)
      await manager.runPowerOffJob(power)
      expect(control.powerOffLocked).toHaveBeenCalledWith('left')
    })

    describe('a held power-off is released', () => {
      const heldJob = () => manager.getScheduler().getJob('power-off-after-alarm-left')

      beforeEach(async () => {
        alarmIn(10)
        await manager.runPowerOffJob(power)
        expect(heldJob()?.metadata).toEqual({ scheduleId: 31, side: 'left' })
      })

      it('by the scheduled power-on, so the bed stays on after the alarm', async () => {
        await manager.runPowerOnJob(power)
        expect(control.powerOnLocked).toHaveBeenCalledWith('left', 80)
        expect(heldJob()).toBeUndefined()
      })

      it('when the curve switches to maintain temperature', () => {
        manager.upsertPowerJob({ ...power, endAction: 'maintain' })
        expect(heldJob()).toBeUndefined()
        expect(control.powerOffLocked).not.toHaveBeenCalled()
        expect(manager.getScheduler().getJob('power-off-31')).toBeUndefined()
      })

      it('by an explicit power-on on that side only', () => {
        manager.releaseHeldPowerOff('right')
        expect(heldJob()).toBeDefined()
        manager.releaseHeldPowerOff('left')
        expect(heldJob()).toBeUndefined()
        expect(control.powerOffLocked).not.toHaveBeenCalled()
      })

      it('when its power schedule is disabled, not another one', () => {
        manager.cancelPowerJob(32)
        expect(heldJob()).toBeDefined()
        manager.cancelPowerJob(31)
        expect(heldJob()).toBeUndefined()
      })
    })
  })

  it('logs every recurring-job skip and the alarm vibration-only branch exactly', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.spyOn(manager, 'hasActiveRunOnceSession')
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(true)
      .mockResolvedValue(false)

    await manager.runTemperatureJob({
      ...row,
      id: 11,
      side: 'left',
      dayOfWeek: 'monday',
      time: '08:00',
      temperature: 78,
    })
    await manager.runPowerOnJob({
      ...row,
      id: 12,
      side: 'right',
      dayOfWeek: 'monday',
      onTime: '22:00',
      offTime: '07:00', endAction: 'turn_off' as const,
      onTemperature: 80,
    })
    await manager.runPowerOffJob({
      ...row,
      id: 13,
      side: 'left',
      dayOfWeek: 'monday',
      onTime: '22:00',
      offTime: '07:00', endAction: 'turn_off' as const,
      onTemperature: 80,
    })
    await manager.runTemperatureJob({
      ...row,
      id: 14,
      side: 'right',
      dayOfWeek: 'monday',
      time: '08:00',
      temperature: 76,
    })
    await manager.runAlarmJob({
      ...row,
      id: 15,
      side: 'right',
      dayOfWeek: 'monday',
      time: '06:30',
      alarmTemperature: 88,
      wakeWindow: 0,
      snoozeDuration: 300,
      snoozeTaper: 0,
      vibrationIntensity: 50,
      vibrationPattern: 'rise',
      duration: 30,
    })

    expect(control.reconcile).toHaveBeenCalledWith('left')
    expect(log).toHaveBeenCalledWith(
      'Skipping recurring power-on job — run-once session active for right',
    )
    expect(log).toHaveBeenCalledWith(
      'Skipping recurring power-off job — run-once session active for left',
    )
    expect(control.reconcile).toHaveBeenCalledWith('right')
    expect(log).toHaveBeenCalledWith(
      'Alarm job alarm-15 — right not powered; skipping temperature, firing vibration only',
    )
  })

  it('skips energizing temp and power-on jobs while the pump stall guard blocks the side', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(manager, 'hasActiveRunOnceSession').mockResolvedValue(false)
    vi.spyOn(manager as any, 'isSidePowered').mockResolvedValue(true)
    pumpStallMock.shouldBlock.mockReturnValue(true)

    await manager.runTemperatureJob({
      ...row,
      id: 41,
      side: 'left',
      dayOfWeek: 'monday',
      time: '08:00',
      temperature: 78,
    })
    await manager.runPowerOnJob({
      ...row,
      id: 42,
      side: 'right',
      dayOfWeek: 'monday',
      onTime: '22:00',
      offTime: '07:00', endAction: 'turn_off' as const,
      onTemperature: 80,
    })

    expect(hardwareClient.setTemperature).not.toHaveBeenCalled()
    expect(hardwareClient.setPower).not.toHaveBeenCalled()
    expect(broadcastMutationStatus).not.toHaveBeenCalled()
    expect(control.reconcile).toHaveBeenCalledWith('left')
    expect(warn).toHaveBeenCalledWith('[jobManager] skipped power-on power-on-42: pump stall guard blocks right')
  })

  it('fires alarm vibration but skips its temperature while the guard blocks the side', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(manager as any, 'isSidePowered').mockResolvedValue(true)
    pumpStallMock.shouldBlock.mockReturnValue(true)

    await manager.runAlarmJob({
      ...row,
      id: 43,
      side: 'right',
      dayOfWeek: 'monday',
      time: '06:30',
      alarmTemperature: 88,
      wakeWindow: 0,
      snoozeDuration: 300,
      snoozeTaper: 0,
      vibrationIntensity: 50,
      vibrationPattern: 'rise',
      duration: 30,
    })

    expect(hardwareClient.setTemperature).not.toHaveBeenCalled()
    expect(hardwareClient.setAlarm).toHaveBeenCalledWith('right', {
      vibrationIntensity: 50,
      vibrationPattern: 'rise',
      duration: 30,
      snoozeDuration: 300,
      snoozeTaper: 0,
    })
    expect(warn).toHaveBeenCalledWith(
      '[jobManager] skipped alarm temperature alarm-43: pump stall guard blocks right; firing vibration only',
    )
    expect(broadcastMutationStatus).toHaveBeenCalledWith('right', { isAlarmVibrating: true })
  })

  it('rings a single sleeper\'s alarm on both sides, linked so either side stops it', async () => {
    const { getActiveAlarmConfig, suspendActiveAlarms } = await import('@/src/hardware/alarmState')
    vi.spyOn(manager as any, 'isSidePowered').mockResolvedValue(false)
    vi.spyOn(manager as any, 'awayModes').mockResolvedValue({ bedMode: 'solo-left', unusedZoneMode: 'follow' })
    try {
      await manager.runAlarmJob({
        ...row, id: 45, side: 'left', dayOfWeek: 'monday', time: '06:50', alarmTemperature: 80,
        wakeWindow: 0, snoozeDuration: 120, snoozeTaper: 50, vibrationIntensity: 100, vibrationPattern: 'rise', duration: 120,
      })
      // Both sides carry one occurrence id, so stopping it stops only this alarm.
      const linkId = (hardwareClient.setAlarm.mock.calls as unknown as [string, { linkId?: string }][])[0][1].linkId
      expect(linkId).toEqual(expect.any(String))
      const vibration = { vibrationIntensity: 100, vibrationPattern: 'rise', duration: 120, snoozeDuration: 120, snoozeTaper: 50, ownerSide: 'left', linkId }
      expect(hardwareClient.setAlarm.mock.calls).toEqual([
        ['left', { ...vibration, linkedSide: 'right' }],
        ['right', { ...vibration, linkedSide: 'left' }],
      ])
      expect(getActiveAlarmConfig('right')).toEqual({ ...vibration, linkedSide: 'left' })
      expect(broadcastMutationStatus).toHaveBeenCalledWith('right', { isAlarmVibrating: true })
    }
    finally {
      suspendActiveAlarms()
    }
  })

  it('does not ring the other side when the alarm was stopped while waiting for its lock', async () => {
    const { getActiveAlarmConfig, markAlarmEnded, suspendActiveAlarms } = await import('@/src/hardware/alarmState')
    vi.spyOn(manager as any, 'isSidePowered').mockResolvedValue(false)
    vi.spyOn(manager as any, 'awayModes').mockResolvedValue({ bedMode: 'solo-left', unusedZoneMode: 'follow' })
    let release!: () => void
    const lockHeld = withSideLock('right', () => new Promise<void>((resolve) => {
      release = resolve
    }))
    try {
      const run = manager.runAlarmJob({
        ...row, id: 47, side: 'left', dayOfWeek: 'monday', time: '06:50', alarmTemperature: 80,
        wakeWindow: 0, snoozeDuration: 120, snoozeTaper: 50, vibrationIntensity: 100, vibrationPattern: 'rise', duration: 120,
      })
      // The sleeper's side rang, then a Stop ended it before the other side's lock freed.
      await vi.waitFor(() => expect(getActiveAlarmConfig('left')).not.toBeNull())
      await markAlarmEnded('left')
      release()
      await lockHeld
      await run
      expect(hardwareClient.setAlarm).toHaveBeenCalledTimes(1)
    }
    finally {
      suspendActiveAlarms()
    }
  })

  it('keeps a two-sleeper alarm on its own side', async () => {
    vi.spyOn(manager as any, 'isSidePowered').mockResolvedValue(false)
    vi.spyOn(manager as any, 'awayModes').mockResolvedValue({ bedMode: 'two' })
    const { suspendActiveAlarms } = await import('@/src/hardware/alarmState')
    try {
      await manager.runAlarmJob({
        ...row, id: 46, side: 'left', dayOfWeek: 'monday', time: '06:50', alarmTemperature: 80,
        wakeWindow: 0, snoozeDuration: 300, snoozeTaper: 0, vibrationIntensity: 100, vibrationPattern: 'rise', duration: 120,
      })
      expect(hardwareClient.setAlarm).toHaveBeenCalledTimes(1)
      expect(hardwareClient.setAlarm).toHaveBeenCalledWith('left', expect.not.objectContaining({ linkedSide: expect.anything() }))
    }
    finally {
      suspendActiveAlarms()
    }
  })

  it('records a scheduled alarm as vibrating, with its settings, so a tap can snooze it', async () => {
    const { getActiveAlarmConfig, suspendActiveAlarms } = await import('@/src/hardware/alarmState')
    vi.spyOn(manager as any, 'isSidePowered').mockResolvedValue(false)
    try {
      await manager.runAlarmJob({
        ...row,
        id: 44,
        side: 'left',
        dayOfWeek: 'monday',
        time: '06:50',
        alarmTemperature: 80,
        wakeWindow: 0,
        snoozeDuration: 300,
        snoozeTaper: 0,
        vibrationIntensity: 100,
        vibrationPattern: 'rise',
        duration: 120,
      })
      expect(getActiveAlarmConfig('left')).toEqual({ vibrationIntensity: 100, vibrationPattern: 'rise', duration: 120, snoozeDuration: 300, snoozeTaper: 0 })
    }
    finally {
      suspendActiveAlarms()
    }
  })

  it('skips away-return power-on while the guard blocks the side but still clears awayMode', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-07-20T12:00:00.000Z'))
    const captured = captureOneTimeJobs()
    const updates: Array<Record<string, unknown>> = []
    vi.spyOn(db, 'transaction').mockImplementation(((callback: any) => callback({
      update: () => ({
        set: (values: Record<string, unknown>) => {
          updates.push(values)
          return { where: () => ({ run: vi.fn() }) }
        },
      }),
    })) as any)
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    pumpStallMock.shouldBlock.mockReturnValue(true)

    ;(manager as any).scheduleAwayMode('left', null, new Date(Date.now() + 60_000).toISOString())
    await required(captured.get('away-return-left'), 'away-return-left').handler()

    expect(updates[0]).toMatchObject({ awayMode: false })
    expect(hardwareClient.setPower).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledWith('[jobManager] skipped away-return power-on: pump stall guard blocks left')
  })

  it('re-checks the guard inside the side lock — a trip while away-return is queued blocks the power-on', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-07-20T12:00:00.000Z'))
    const captured = captureOneTimeJobs()
    vi.spyOn(db, 'transaction').mockImplementation(((callback: any) => callback({
      update: () => ({ set: () => ({ where: () => ({ run: vi.fn() }) }) }),
    })) as any)
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    pumpStallMock.shouldBlock.mockReturnValue(false)

    ;(manager as any).scheduleAwayMode('left', null, new Date(Date.now() + 60_000).toISOString())

    // Hold the real side lock, start the job so its power-on queues behind us,
    // trip the guard, then release: the queued write must observe the trip.
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const lockHeld = withSideLock('left', () => gate)
    const jobRun = required(captured.get('away-return-left'), 'away-return-left').handler()
    pumpStallMock.shouldBlock.mockReturnValue(true)
    release()
    await lockHeld
    await jobRun

    expect(hardwareClient.setPower).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledWith('[jobManager] skipped away-return power-on: pump stall guard blocks left')
  })

  it('away-start powers off under the side lock, marking the side off in the DB first', async () => {
    vi.spyOn(manager as any, 'awayModes').mockResolvedValue({ left: { awayMode: true }, right: { awayMode: false }, unusedZoneMode: 'off' })
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-07-20T12:00:00.000Z'))
    const captured = captureOneTimeJobs()
    vi.spyOn(db, 'transaction').mockImplementation(((callback: any) => callback({
      update: () => ({ set: () => ({ where: () => ({ run: vi.fn() }) }) }),
    })) as any)
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const order: string[] = []
    const stateSets: Array<Record<string, unknown>> = []
    vi.spyOn(db, 'update').mockImplementation((() => ({
      set: (values: Record<string, unknown>) => {
        order.push('db-off')
        stateSets.push(values)
        return { where: () => ({ run: () => undefined }) }
      },
    })) as any)
    hardwareClient.setPower.mockImplementation(async () => {
      order.push('hw-off')
    })

    ;(manager as any).scheduleAwayMode('left', new Date(Date.now() + 60_000).toISOString(), null)

    // Hold the real side lock: the power-off AND its DB mark must queue
    // behind it rather than running unlocked.
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const lockHeld = withSideLock('left', () => gate)
    const jobRun = required(captured.get('away-start-left'), 'away-start-left').handler()
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    expect(order).toHaveLength(0)
    release()
    await lockHeld
    await jobRun

    // Same protocol as runPowerOffJob: DB marked off before the hardware
    // command so temp/alarm jobs queued behind observe isPowered=false.
    expect(order).toEqual(['db-off', 'hw-off'])
    expect(stateSets[0]).toMatchObject({ isPowered: false, poweredOnAt: null, targetTemperature: null })
    expect(broadcastMutationStatus).toHaveBeenCalledWith('left', { targetLevel: 0 })
  })

  it('away-start mirrors the sleeper instead of powering off when the other side is home', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-07-20T12:00:00.000Z'))
    const captured = captureOneTimeJobs()
    vi.spyOn(db, 'transaction').mockImplementation(((callback: any) => callback({
      update: () => ({ set: () => ({ where: () => ({ run: vi.fn() }) }) }),
    })) as any)
    vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.spyOn(manager as any, 'awayModes').mockResolvedValue({ unusedZoneMode: 'follow', left: { awayMode: true }, right: { awayMode: false } })
    vi.spyOn(manager as any, 'isSidePowered').mockResolvedValue(true)
    ;(manager as any).scheduleAwayMode('left', new Date(Date.now() + 60_000).toISOString(), null)
    await required(captured.get('away-start-left'), 'away-start-left').handler()
    expect(control.powerOnLocked).toHaveBeenCalledExactlyOnceWith('left', 75)
    expect(hardwareClient.setPower).not.toHaveBeenCalled()
    expect(control.powerOffLocked).not.toHaveBeenCalled()
  })

  it('away-start with the other side already away powers off both: this side and its former mirror', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-07-20T12:00:00.000Z'))
    const captured = captureOneTimeJobs()
    vi.spyOn(db, 'transaction').mockImplementation(((callback: any) => callback({
      update: () => ({ set: () => ({ where: () => ({ run: vi.fn() }) }) }),
    })) as any)
    vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.spyOn(manager, 'hasActiveRunOnceSession').mockResolvedValue(false)
    const bothAway = [{ side: 'left', awayMode: true }, { side: 'right', awayMode: true }]
    vi.spyOn(db, 'select').mockImplementation((() => ({ from: () => queryRows(bothAway) })) as any)
    ;(manager as any).scheduleAwayMode('left', new Date(Date.now() + 60_000).toISOString(), null)
    await required(captured.get('away-start-left'), 'away-start-left').handler()
    expect(control.powerOffLocked.mock.calls).toEqual([['left'], ['right']])
  })

  it('blocks a power-on job whose trip lands while it is queued on the side lock', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(manager, 'hasActiveRunOnceSession').mockResolvedValue(false)

    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const lockHeld = withSideLock('right', () => gate)
    const jobRun = manager.runPowerOnJob({
      ...row,
      id: 44,
      side: 'right',
      dayOfWeek: 'monday',
      onTime: '22:00',
      offTime: '07:00', endAction: 'turn_off' as const,
      onTemperature: 80,
    })
    // Let the job pass its gates and queue on the held lock while the guard
    // is still healthy — only an in-lock check can observe the flip below.
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    pumpStallMock.shouldBlock.mockReturnValue(true)
    release()
    await lockHeld
    await jobRun

    expect(hardwareClient.setPower).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledWith('[jobManager] skipped power-on power-on-44: pump stall guard blocks right')
  })

  it('blocks a temperature job whose trip lands while it is queued on the side lock', async () => {
    vi.spyOn(manager, 'hasActiveRunOnceSession').mockResolvedValue(false)
    vi.spyOn(manager as any, 'isSidePowered').mockResolvedValue(true)

    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const lockHeld = withSideLock('left', () => gate)
    const jobRun = manager.runTemperatureJob({
      ...row,
      id: 45,
      side: 'left',
      dayOfWeek: 'monday',
      time: '08:00',
      temperature: 78,
    })
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    pumpStallMock.shouldBlock.mockReturnValue(true)
    release()
    await lockHeld
    await jobRun

    expect(hardwareClient.setTemperature).not.toHaveBeenCalled()
    expect(control.reconcile).toHaveBeenCalledWith('left')
  })

  it('skips a run-once set point while the guard blocks the side', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-07-20T12:00:00.000Z'))
    const captured = captureOneTimeJobs()
    pumpStallMock.shouldBlock.mockReturnValue(true)

    manager.scheduleRunOnceSession(78, 'left', [{ time: '12:10', temperature: 78 }], '13:00', 'UTC')
    await required(captured.get('runonce-78-0'), 'runonce-78-0').handler()

    expect(hardwareClient.setTemperature).not.toHaveBeenCalled()
    expect(broadcastMutationStatus).not.toHaveBeenCalled()
    expect(control.reconcile).toHaveBeenCalledWith('left')
  })

  it('pins away-mode state writes, payloads, metadata, logs, and failure warnings', async () => {
    const modes = { left: { awayMode: true }, right: { awayMode: false }, unusedZoneMode: 'off' }
    vi.spyOn(manager as any, 'awayModes').mockImplementation(async () => modes)
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-07-20T12:00:00.000Z'))
    const captured = captureOneTimeJobs()
    const updates: Array<Record<string, unknown>> = []
    vi.spyOn(db, 'transaction').mockImplementation(((callback: any) => callback({
      update: () => ({
        set: (values: Record<string, unknown>) => {
          updates.push(values)
          return { where: () => ({ run: vi.fn() }) }
        },
      }),
    })) as any)
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const futureStart = new Date(Date.now() + 60_000).toISOString()
    const futureReturn = new Date(Date.now() + 120_000).toISOString()

    ;(manager as any).scheduleAwayMode('left', futureStart, futureReturn)

    expect(captured.get('away-start-left')?.metadata).toEqual({ side: 'left' })
    expect(captured.get('away-return-left')?.metadata).toEqual({ side: 'left' })
    await required(captured.get('away-start-left'), 'away-start-left').handler()
    expect(updates[0]).toMatchObject({ awayMode: true })
    expect(log).toHaveBeenCalledWith('Away mode: activating for left')
    expect(hardwareClient.setPower).toHaveBeenCalledWith('left', false)
    expect(broadcastMutationStatus).toHaveBeenCalledWith('left', { targetLevel: 0 })

    modes.left.awayMode = false
    await required(captured.get('away-return-left'), 'away-return-left').handler()
    expect(updates[1]).toMatchObject({ awayMode: false })
    expect(log).toHaveBeenCalledWith('Away mode: deactivating for left')
    expect(control.powerOnLocked).toHaveBeenCalledWith('left')

    const startFailure = new Error('off failed')
    hardwareClient.setPower.mockRejectedValueOnce(startFailure)
    modes.left.awayMode = true
    await expect(required(captured.get('away-start-left'), 'away-start-left').handler()).rejects.toBe(startFailure)

    const returnFailure = new Error('on failed')
    hardwareClient.setTemperature.mockRejectedValueOnce(returnFailure)
    modes.left.awayMode = false
    await required(captured.get('away-return-left'), 'away-return-left').handler()
    expect(warn).toHaveBeenCalledWith('[awayMode] Failed to power on left:', returnFailure)
  })

  it('pins reboot, pre-prime, and calibration handler effects and exact logs', async () => {
    vi.useFakeTimers()
    const now = new Date('2026-07-20T12:34:56.789Z')
    vi.setSystemTime(now)
    const handlers = new Map<string, () => Promise<void>>()
    vi.spyOn(manager.getScheduler(), 'scheduleJob').mockImplementation((
      id,
      type,
      schedule,
      handler,
      metadata,
    ) => {
      handlers.set(id, handler)
      return { id, type, schedule, handler, metadata, job: { cancel: vi.fn() } } as any
    })
    const reboot = vi.spyOn(manager as any, 'executeReboot').mockResolvedValue(undefined)
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})

    ;(manager as any).scheduleDailyReboot('03:00')
    ;(manager as any).schedulePrimePreReboot('14:00')
    ;(manager as any).schedulePrePrimeCalibration('14:00')
    await required(handlers.get('daily-reboot'), 'daily-reboot')()
    await required(handlers.get('prime-prereboot'), 'prime-prereboot')()
    await required(handlers.get('pre-prime-calibration'), 'pre-prime-calibration')()

    expect(reboot).toHaveBeenCalledTimes(2)
    expect(log).toHaveBeenCalledWith('Executing daily system reboot...')
    expect(log).toHaveBeenCalledWith('Executing pre-prime system reboot...')
    expect(log).toHaveBeenCalledWith('Triggering pre-prime sensor calibration...')
    expect(log).toHaveBeenCalledWith(
      'Calibration trigger written — calibrator module will process within 10s',
    )
    const [tmpPath, payload] = writeFileMock.mock.calls[0]
    const target = `/persistent/sleepypod-data/.calibrate-trigger.${now.getTime()}`
    expect(tmpPath).toBe(`${target}.tmp`)
    expect(renameMock).toHaveBeenCalledWith(`${target}.tmp`, target)
    expect(JSON.parse(payload as string)).toEqual({
      side: 'all',
      sensor_type: 'all',
      source: 'scheduled',
      ts: Math.floor(now.getTime() / 1000),
    })

    reboot.mockRestore()
    const failure = new Error('permission denied')
    let rebootCommand = ''
    execMock.mockImplementationOnce((command: string, callback: (error: Error) => void) => {
      rebootCommand = command
      callback(failure)
    })
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    await expect((manager as any).executeReboot()).rejects.toBe(failure)
    // Must sudo — User=sleepypod cannot reboot directly (see executeReboot).
    expect(rebootCommand).toBe('sudo -n systemctl reboot')
    expect(error).toHaveBeenCalledWith('Reboot command failed:', 'permission denied')
  })

  it('pins run-once setpoint payloads and cleanup metadata', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-07-20T12:00:00.000Z'))
    const captured = captureOneTimeJobs()

    manager.scheduleRunOnceSession(
      77,
      'left',
      [{ time: '12:10', temperature: 78 }],
      '13:00',
      'UTC',
    )

    expect(captured.get('runonce-cleanup-77')?.metadata).toEqual({
      sessionId: 77,
      side: 'left',
      cleanup: true,
    })
    await required(captured.get('runonce-77-0'), 'runonce-77-0').handler()
    expect(control.reconcile).toHaveBeenCalledWith('left')
  })

  it('logs exact cancelled and missing cleanup statuses without powering off', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-07-20T12:00:00.000Z'))
    const captured = captureOneTimeJobs()
    manager.scheduleRunOnceSession(21, 'left', [], '13:00', 'UTC')
    manager.scheduleRunOnceSession(22, 'right', [], '13:00', 'UTC')
    mockSelectRows([{ status: 'cancelled' }], [])
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})

    await required(captured.get('runonce-cleanup-21'), 'runonce-cleanup-21').handler()
    await required(captured.get('runonce-cleanup-22'), 'runonce-cleanup-22').handler()

    expect(log).toHaveBeenCalledWith('Run-once cleanup 21 skipped — status is cancelled')
    expect(log).toHaveBeenCalledWith('Run-once cleanup 22 skipped — status is missing')
    expect(hardwareClient.setPower).not.toHaveBeenCalled()
  })

  it('pins successful cleanup payload and completion log', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-07-20T12:00:00.000Z'))
    const captured = captureOneTimeJobs()
    manager.scheduleRunOnceSession(31, 'right', [], '13:00', 'UTC')
    mockSelectRows([{ status: 'active' }])
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})

    await required(captured.get('runonce-cleanup-31'), 'runonce-cleanup-31').handler()

    expect(hardwareClient.setPower).toHaveBeenCalledWith('right', false)
    expect(broadcastMutationStatus).toHaveBeenCalledWith('right', { targetLevel: 0 })
    expect(log).toHaveBeenCalledWith('Run-once session 31 completed — right powered off')
  })

  it('logs the exact cleanup hardware warning and still completes', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-07-20T12:00:00.000Z'))
    const captured = captureOneTimeJobs()
    manager.scheduleRunOnceSession(32, 'left', [], '13:00', 'UTC')
    mockSelectRows([{ status: 'active' }])
    const failure = new Error('wake power failed')
    hardwareClient.setPower.mockRejectedValueOnce(failure)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    await expect(
      required(captured.get('runonce-cleanup-32'), 'runonce-cleanup-32').handler(),
    ).resolves.toBeUndefined()

    expect(warn).toHaveBeenCalledWith(
      '[runOnce] Failed to power off left at wake:',
      failure,
    )
  })

  it('expires a session at the exact boundary with exact payload and log', async () => {
    vi.useFakeTimers()
    const now = new Date('2026-07-20T12:00:00.000Z')
    vi.setSystemTime(now)
    mockSelectRows([{
      id: 41,
      side: 'left',
      expiresAt: now,
    }], [])
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})

    await (manager as any).loadRunOnceSessions()

    expect(hardwareClient.setPower).toHaveBeenCalledWith('left', false)
    expect(broadcastMutationStatus).toHaveBeenCalledWith('left', { targetLevel: 0 })
    expect(log).toHaveBeenCalledWith('Expired run-once session 41 — left powered off')
  })

  it('logs the exact malformed-setPoints recovery message', async () => {
    mockSelectRows([], [{
      id: 42,
      side: 'right',
      setPoints: 'not-json',
    }])
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    await (manager as any).loadRunOnceSessions()

    expect(warn).toHaveBeenCalledWith(
      '[runOnce] Malformed setPoints for session 42, marking completed',
    )
  })

  it('restores the persisted timezone and logs the exact remaining count', async () => {
    const session = {
      id: 51,
      side: 'left',
      setPoints: '[]',
      startedAt: new Date('2026-07-20T08:00:00.000Z'),
      wakeTime: '13:00',
    }
    mockSelectRows([], [session], [{ timezone: 'UTC' }])
    const schedule = vi.spyOn(manager, 'scheduleRunOnceSession').mockImplementation(() => {})
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})

    await (manager as any).loadRunOnceSessions()

    expect(schedule).toHaveBeenCalledWith(51, 'left', [], '13:00', 'UTC')
    expect(log).toHaveBeenCalledWith(
      'Restored run-once session 51 for left (0/0 points remaining)',
    )
  })

  it('uses the default timezone when device settings are absent', async () => {
    const session = {
      id: 52,
      side: 'right',
      setPoints: '[]',
      startedAt: new Date('2026-07-20T08:00:00.000Z'),
      wakeTime: '13:00',
    }
    mockSelectRows([], [session], [])
    const schedule = vi.spyOn(manager, 'scheduleRunOnceSession').mockImplementation(() => {})

    await expect((manager as any).loadRunOnceSessions()).resolves.toBeUndefined()

    expect(schedule).toHaveBeenCalledWith(
      52,
      'right',
      [],
      '13:00',
      'America/Los_Angeles',
    )
  })

  it('restores only points strictly later than now', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-07-20T12:00:00.000Z'))
    const session = {
      id: 53,
      side: 'left',
      setPoints: JSON.stringify([
        { time: '09:00', temperature: 80 },
        { time: '12:00', temperature: 78 },
        { time: '13:00', temperature: 76 },
      ]),
      startedAt: new Date('2026-07-20T08:00:00.000Z'),
      wakeTime: '14:00',
    }
    mockSelectRows([], [session], [{ timezone: 'UTC' }])
    const schedule = vi.spyOn(manager, 'scheduleRunOnceSession').mockImplementation(() => {})

    await (manager as any).loadRunOnceSessions()

    expect(schedule).toHaveBeenCalledWith(
      53,
      'left',
      [{ time: '13:00', temperature: 76 }],
      '14:00',
      'UTC',
    )
  })
})
