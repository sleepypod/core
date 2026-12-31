/**
 * Tests for the MQTT bridge — config resolution, identity helpers, payload
 * parsing. The mqtt npm module is mocked so no real socket is opened at
 * import time or during any test.
 */

/* eslint-disable @typescript-eslint/no-explicit-any */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import os from 'node:os'
import { alarmSchedules, sideSettings } from '@/src/db/schema'
import type * as AlarmStateModule from '@/src/hardware/alarmState'

// Hoisted state shared with the @/src/db mock factory — lets each test stub
// the device_settings row that resolveConfig will read.
const dbMock = vi.hoisted(() => {
  const state: {
    row: any | undefined
    throwOnSelect: boolean
    biometricsRow: any | null
    deviceStateRows: any[]
    /** Rows by table, for awaited `.from(table)` reads other than device_state. */
    tableRows: Map<unknown, any[]>
    bedTempRow: any | null
    throwOnBedTemp: false | true | string
    throwOnDeviceState: false | true | string
    throwOnBiometrics: false | true | string
  } = {
    row: undefined,
    throwOnSelect: false,
    biometricsRow: null,
    deviceStateRows: [],
    tableRows: new Map(),
    bedTempRow: null,
    throwOnBedTemp: false,
    throwOnDeviceState: false,
    throwOnBiometrics: false,
  }
  // The bridge calls db.select() four ways:
  //   1. .from(deviceSettings).limit(1)         — resolveConfig
  //   2. .from(deviceState)                     — publishState (iterable of rows)
  //   3. .from(vitals).where(...).orderBy(...).limit(1) — biometrics fetch
  //   4. .from(bedTemp).orderBy(...).limit(1)   — ambient environment fetch
  // The mock returns a thenable from .from() so case 2 (await of the from()
  // result) iterates state.deviceStateRows; cases 1/3/4 chain through.
  const select = vi.fn(() => ({
    from: vi.fn((table?: unknown) => {
      const fromObj: any = {
        limit: vi.fn(async () => {
          if (state.throwOnSelect) throw new Error('boom')
          return state.row !== undefined ? [state.row] : []
        }),
        where: vi.fn(() => ({
          orderBy: vi.fn(() => ({
            limit: vi.fn(async () => {
              if (state.throwOnBiometrics !== false) {
                throw typeof state.throwOnBiometrics === 'string'
                  ? state.throwOnBiometrics
                  : new Error('biometrics boom')
              }
              return state.biometricsRow ? [state.biometricsRow] : []
            }),
          })),
        })),
        orderBy: vi.fn(() => ({
          limit: vi.fn(async () => {
            if (state.throwOnBedTemp !== false) {
              throw typeof state.throwOnBedTemp === 'string'
                ? state.throwOnBedTemp
                : new Error('bed_temp boom')
            }
            return state.bedTempRow ? [state.bedTempRow] : []
          }),
        })),
        // Make `.from(deviceState)` itself awaitable so `for (const row of
        // sides)` after `await db.select().from(deviceState)` iterates rows.
        then: (resolve: (rows: any[]) => any, reject?: (err: unknown) => any) => {
          if (state.throwOnDeviceState !== false) {
            const err = typeof state.throwOnDeviceState === 'string'
              ? state.throwOnDeviceState
              : new Error('device_state boom')
            if (reject) return reject(err)
            throw err as Error
          }
          return resolve(state.tableRows.get(table) ?? state.deviceStateRows)
        },
      }
      return fromObj
    }),
  }))
  return { state, select }
})

// Fake mqtt client — minimal EventEmitter + spies so lifecycle tests can
// drive 'connect' / 'message' / 'reconnect' / 'close' / 'error' handlers and
// inspect publish / subscribe arguments.
type Listener = (...args: any[]) => void
interface FakeClient {
  connected: boolean
  handlers: Map<string, Listener[]>
  on: ReturnType<typeof vi.fn>
  once: ReturnType<typeof vi.fn>
  publish: ReturnType<typeof vi.fn>
  subscribe: ReturnType<typeof vi.fn>
  end: ReturnType<typeof vi.fn>
  emit: (event: string, ...args: any[]) => void
}

function createFakeClient(): FakeClient {
  const handlers = new Map<string, Listener[]>()
  const register = (event: string, fn: Listener) => {
    const list = handlers.get(event) ?? []
    list.push(fn)
    handlers.set(event, list)
  }
  const client: FakeClient = {
    connected: false,
    handlers,
    on: vi.fn((event: string, fn: Listener) => {
      register(event, fn)
      return client
    }),
    once: vi.fn((event: string, fn: Listener) => {
      register(event, fn)
      return client
    }),
    publish: vi.fn((_t: string, _payload: any, _opts: any, cb?: (err?: Error | null) => void) => {
      if (cb) cb(null)
      return client
    }),
    subscribe: vi.fn((_topic: string, _opts: any, cb?: (err: Error | null) => void) => {
      if (cb) cb(null)
      return client
    }),
    end: vi.fn((_force?: boolean, _opts?: any, cb?: () => void) => {
      client.connected = false
      if (typeof cb === 'function') cb()
      return client
    }),
    emit: (event: string, ...args: any[]) => {
      const list = handlers.get(event)
      if (!list) return
      for (const fn of list) fn(...args)
    },
  }
  return client
}

// Hoisted mqtt mock — tests assign mqttMock.nextClient before triggering a
// connect() so the bridge sees a controllable fake. throwOnConnect lets tests
// exercise the synchronous-throw path in connect().
const mqttMock = vi.hoisted(() => {
  const state: { nextClient: any | null, throwOnConnect: Error | null } = {
    nextClient: null,
    throwOnConnect: null,
  }
  const connect = vi.fn(() => {
    if (state.throwOnConnect) throw state.throwOnConnect
    return state.nextClient
  })
  return { state, connect }
})

vi.mock('mqtt', () => ({
  default: { connect: mqttMock.connect },
  connect: mqttMock.connect,
}))

vi.mock('@/src/db', () => ({
  db: { select: dbMock.select, update: vi.fn() },
  biometricsDb: { select: dbMock.select },
}))

// Hoisted device caller mock — lifecycle tests assert that messages route to
// the right tRPC procedure based on the topic verb.
const deviceMock = vi.hoisted(() => ({
  setTemperature: vi.fn(async () => undefined),
  setPower: vi.fn(async () => undefined),
  setAlarm: vi.fn(async () => undefined),
  clearAlarm: vi.fn(async () => undefined),
  snoozeAlarm: vi.fn(async () => undefined),
  startPriming: vi.fn(async () => undefined),
}))

// Settings and system caller mocks — the away-mode and daily prime / reboot
// commands write through settings, the version state reads system.getVersion.
const settingsMock = vi.hoisted(() => ({
  updateSide: vi.fn<(input: unknown) => Promise<undefined>>(async () => undefined),
  updateDevice: vi.fn<(input: unknown) => Promise<undefined>>(async () => undefined),
}))
const systemMock = vi.hoisted(() => ({
  getVersion: vi.fn<() => Promise<any>>(async () => ({ branch: 'dev', commitHash: 'abc1234', commitTitle: 'title', buildDate: '2026-01-01', version: null })),
  reboot: vi.fn<(input: unknown) => Promise<undefined>>(async () => undefined),
}))

// Bed occupancy per side, as the shared virtual sensor reports it.
const occupancyMock = vi.hoisted(() => ({
  getOccupancy: vi.fn<(side: string) => any>(() => ({ occupied: false, classification: 'none', available: true })),
}))

vi.mock('@/src/lib/occupancy', () => ({
  getOccupancy: occupancyMock.getOccupancy,
}))

// The pod's firmware build hash, as read from /etc/rat_version.
const firmwareMock = vi.hoisted(() => ({
  getFirmwareVersion: vi.fn<() => Promise<string | null>>(async () => null),
}))

vi.mock('@/src/lib/firmwareVersion', () => ({
  getFirmwareVersion: firmwareMock.getFirmwareVersion,
}))

// The alarm ringing on each side, as alarmState tracks it (snooze reads it).
const alarmStateMock = vi.hoisted(() => ({
  getActiveAlarmConfig: vi.fn<(side: string) => any>(() => null),
}))

vi.mock('@/src/hardware/alarmState', async importOriginal => ({
  ...await importOriginal<typeof AlarmStateModule>(),
  getActiveAlarmConfig: alarmStateMock.getActiveAlarmConfig,
}))

// Stub the heavy app-router import — mqttBridge only needs createCaller({}) to
// resolve at module load. Lifecycle tests below additionally exercise command
// dispatch and so need real-looking spies.
vi.mock('@/src/server/routers/app', () => ({
  appRouter: { createCaller: () => ({ device: deviceMock, settings: settingsMock, system: systemMock }) },
}))

// Hoisted onServerFrame mock — lifecycle tests need to capture the frame
// listener so they can assert frame-driven publishes.
const piezoMock = vi.hoisted(() => {
  const state: { listener: ((frame: any) => void) | null } = { listener: null }
  const unsubscribe = vi.fn()
  const onServerFrame = vi.fn((cb: (frame: any) => void) => {
    state.listener = cb
    return unsubscribe
  })
  return { state, onServerFrame, unsubscribe }
})

vi.mock('@/src/streaming/piezoStream', () => ({
  onServerFrame: piezoMock.onServerFrame,
}))

const dacMock = vi.hoisted(() => ({
  getLastStatus: vi.fn<() => any>(() => null),
  getDacMonitorIfRunning: vi.fn<() => any>(() => null),
}))

vi.mock('@/src/hardware/dacMonitor.instance', () => ({
  getDacMonitorIfRunning: dacMock.getDacMonitorIfRunning,
}))

const bridgeModule = await import('../mqttBridge')
const { __test__, getBridgeStatus, startMqttBridge, shutdownMqttBridge, testConnection } = bridgeModule
const { resolveConfig, slugify, deviceId, parsePayload, resolveSideLabels, state: bridgeState } = __test__

const MQTT_ENV_KEYS = [
  'MQTT_ENABLED',
  'MQTT_URL',
  'MQTT_USERNAME',
  'MQTT_PASSWORD',
  'MQTT_TOPIC_PREFIX',
  'MQTT_HA_DISCOVERY',
  'MQTT_TLS',
  'MQTT_TLS_INSECURE',
  'MQTT_DEVICE_ID',
] as const

function clearMqttEnv() {
  for (const k of MQTT_ENV_KEYS) Reflect.deleteProperty(process.env, k)
}

beforeEach(() => {
  clearMqttEnv()
  dbMock.state.row = undefined
  dbMock.state.throwOnSelect = false
  dbMock.state.biometricsRow = null
  dbMock.state.deviceStateRows = []
  dbMock.state.tableRows = new Map<unknown, any[]>([[alarmSchedules, []], [sideSettings, []]])
  dbMock.state.bedTempRow = null
  dbMock.state.throwOnBedTemp = false
  dbMock.state.throwOnDeviceState = false
  dbMock.state.throwOnBiometrics = false
  mqttMock.state.nextClient = null
  mqttMock.state.throwOnConnect = null
  mqttMock.connect.mockClear()
  piezoMock.state.listener = null
  piezoMock.onServerFrame.mockClear()
  piezoMock.unsubscribe.mockClear()
  dacMock.getDacMonitorIfRunning.mockReset().mockReturnValue(null)
  dacMock.getLastStatus.mockReset().mockReturnValue(null)
  deviceMock.setTemperature.mockClear()
  deviceMock.setPower.mockClear()
  deviceMock.setAlarm.mockClear()
  deviceMock.clearAlarm.mockClear()
  deviceMock.snoozeAlarm.mockClear()
  deviceMock.startPriming.mockClear()
  settingsMock.updateSide.mockReset().mockResolvedValue(undefined)
  settingsMock.updateDevice.mockReset().mockResolvedValue(undefined)
  systemMock.getVersion.mockReset().mockResolvedValue({ branch: 'dev', commitHash: 'abc1234', commitTitle: 'title', buildDate: '2026-01-01', version: null })
  systemMock.reboot.mockReset().mockResolvedValue(undefined)
  occupancyMock.getOccupancy.mockReset().mockReturnValue({ occupied: false, classification: 'none', available: true })
  firmwareMock.getFirmwareVersion.mockReset().mockResolvedValue(null)
  alarmStateMock.getActiveAlarmConfig.mockReset().mockReturnValue(null)
})

afterEach(() => {
  clearMqttEnv()
})

// Drive the bridge through startMqttBridge() with a controllable fake client.
// Returns the fake so the test can emit() events / inspect spies.
async function startBridgeWithFake(opts: {
  config?: Partial<{ enabled: boolean, url: string | null, topicPrefix: string, haDiscovery: boolean, tlsEnabled: boolean, tlsInsecure: boolean, username: string | null, password: string | null }>
} = {}): Promise<FakeClient> {
  // Reset bridge module state between tests since startMqttBridge() short-
  // circuits when runState !== 'stopped'.
  bridgeState.client = null
  bridgeState.runState = 'stopped'
  bridgeState.lastError = null
  bridgeState.publishTimer = null
  bridgeState.unsubscribeFrame = null
  bridgeState.resolved = null
  bridgeState.messagesPublished = 0
  bridgeState.lastPublishAt = null

  dbMock.state.row = {
    mqttEnabled: opts.config?.enabled ?? true,
    mqttUrl: opts.config?.url ?? 'mqtt://broker.local:1883',
    mqttUsername: opts.config?.username ?? null,
    mqttPassword: opts.config?.password ?? null,
    mqttTopicPrefix: opts.config?.topicPrefix ?? 'sleepypod',
    mqttHaDiscovery: opts.config?.haDiscovery ?? false,
    mqttTlsEnabled: opts.config?.tlsEnabled ?? false,
    mqttTlsInsecure: opts.config?.tlsInsecure ?? false,
  }

  const fake = createFakeClient()
  mqttMock.state.nextClient = fake
  await startMqttBridge()
  return fake
}

describe('mqttBridge — resolveConfig source attribution', () => {
  it('returns "default" sources for every field when neither DB nor env is set', async () => {
    const { config, sources } = await resolveConfig()

    expect(sources).toEqual({
      enabled: 'default',
      url: 'default',
      username: 'default',
      password: 'default',
      topicPrefix: 'default',
      haDiscovery: 'default',
      tlsEnabled: 'default',
      tlsInsecure: 'default',
    })
    expect(config).toEqual({
      enabled: false,
      url: null,
      username: null,
      password: null,
      topicPrefix: 'sleepypod',
      haDiscovery: true,
      tlsEnabled: false,
      tlsInsecure: false,
    })
  })

  it('returns "env" sources when only env vars are set', async () => {
    process.env.MQTT_ENABLED = 'true'
    process.env.MQTT_URL = 'mqtt://broker.local:1883'
    process.env.MQTT_USERNAME = 'envuser'
    process.env.MQTT_PASSWORD = 'envpass'
    process.env.MQTT_TOPIC_PREFIX = 'env-prefix'
    process.env.MQTT_HA_DISCOVERY = '0'
    process.env.MQTT_TLS = '1'
    process.env.MQTT_TLS_INSECURE = 'true'

    const { config, sources } = await resolveConfig()

    expect(sources).toEqual({
      enabled: 'env',
      url: 'env',
      username: 'env',
      password: 'env',
      topicPrefix: 'env',
      haDiscovery: 'env',
      tlsEnabled: 'env',
      tlsInsecure: 'env',
    })
    expect(config).toEqual({
      enabled: true,
      url: 'mqtt://broker.local:1883',
      username: 'envuser',
      password: 'envpass',
      topicPrefix: 'env-prefix',
      haDiscovery: false,
      tlsEnabled: true,
      tlsInsecure: true,
    })
  })

  it('returns "db" sources when the device_settings row populates every field', async () => {
    dbMock.state.row = {
      mqttEnabled: true,
      mqttUrl: 'mqtt://db-broker:1883',
      mqttUsername: 'dbuser',
      mqttPassword: 'dbpass',
      mqttTopicPrefix: 'db-prefix',
      mqttHaDiscovery: false,
      mqttTlsEnabled: true,
      mqttTlsInsecure: true,
    }

    const { config, sources } = await resolveConfig()

    expect(sources).toEqual({
      enabled: 'db',
      url: 'db',
      username: 'db',
      password: 'db',
      topicPrefix: 'db',
      haDiscovery: 'db',
      tlsEnabled: 'db',
      tlsInsecure: 'db',
    })
    expect(config).toEqual({
      enabled: true,
      url: 'mqtt://db-broker:1883',
      username: 'dbuser',
      password: 'dbpass',
      topicPrefix: 'db-prefix',
      haDiscovery: false,
      tlsEnabled: true,
      tlsInsecure: true,
    })
  })
})

describe('mqttBridge — resolveConfig per-field precedence', () => {
  it('DB value beats env value when both are set (url field)', async () => {
    process.env.MQTT_URL = 'mqtt://env-broker:1883'
    dbMock.state.row = { mqttUrl: 'mqtt://db-broker:1883' }

    const { config, sources } = await resolveConfig()

    expect(sources.url).toBe('db')
    expect(config.url).toBe('mqtt://db-broker:1883')
  })

  it('env value wins when DB row leaves the field NULL (url field)', async () => {
    process.env.MQTT_URL = 'mqtt://env-broker:1883'
    dbMock.state.row = { mqttUrl: null }

    const { config, sources } = await resolveConfig()

    expect(sources.url).toBe('env')
    expect(config.url).toBe('mqtt://env-broker:1883')
  })

  it('boolean fields: DB false beats env true (mqttEnabled)', async () => {
    process.env.MQTT_ENABLED = 'true'
    dbMock.state.row = { mqttEnabled: false }

    const { config, sources } = await resolveConfig()

    expect(sources.enabled).toBe('db')
    expect(config.enabled).toBe(false)
  })

  it('topicPrefix: defaults to "sleepypod" when neither DB nor env are set', async () => {
    const { config, sources } = await resolveConfig()
    expect(sources.topicPrefix).toBe('default')
    expect(config.topicPrefix).toBe('sleepypod')
  })

  it('haDiscovery: defaults to true when neither DB nor env are set', async () => {
    const { config, sources } = await resolveConfig()
    expect(sources.haDiscovery).toBe('default')
    expect(config.haDiscovery).toBe(true)
  })

  it('tlsInsecure: defaults to false when neither DB nor env are set', async () => {
    const { config, sources } = await resolveConfig()
    expect(sources.tlsInsecure).toBe('default')
    expect(config.tlsInsecure).toBe(false)
  })

  it('mixes precedence across fields in a single call', async () => {
    // url -> DB, password -> env, username -> default
    process.env.MQTT_PASSWORD = 'envpass'
    dbMock.state.row = {
      mqttUrl: 'mqtt://db:1883',
      mqttUsername: null,
      mqttPassword: null,
    }

    const { config, sources } = await resolveConfig()

    expect(sources.url).toBe('db')
    expect(config.url).toBe('mqtt://db:1883')
    expect(sources.password).toBe('env')
    expect(config.password).toBe('envpass')
    expect(sources.username).toBe('default')
    expect(config.username).toBeNull()
  })

  it('falls back to env / default when reading device_settings throws', async () => {
    dbMock.state.throwOnSelect = true
    process.env.MQTT_URL = 'mqtt://env-only:1883'

    const { config, sources } = await resolveConfig()

    expect(sources.url).toBe('env')
    expect(config.url).toBe('mqtt://env-only:1883')
    expect(sources.enabled).toBe('default')
    expect(config.enabled).toBe(false)
  })
})

describe('mqttBridge — resolveConfig password handling', () => {
  // The router derives passwordIsSet from the resolved password value:
  //   passwordIsSet = config.password !== null && config.password.length > 0
  // These tests pin that mapping at the bridge level so the contract holds
  // even if the router-side derivation is rewritten.
  function passwordIsSet(p: string | null): boolean {
    return p !== null && p.length > 0
  }

  it('null resolved password → passwordIsSet=false', async () => {
    dbMock.state.row = { mqttPassword: null }
    const { config } = await resolveConfig()
    expect(config.password).toBeNull()
    expect(passwordIsSet(config.password)).toBe(false)
  })

  it('empty-string resolved password → passwordIsSet=false', async () => {
    dbMock.state.row = { mqttPassword: '' }
    const { config } = await resolveConfig()
    expect(config.password).toBe('')
    expect(passwordIsSet(config.password)).toBe(false)
  })

  it('non-empty resolved password → passwordIsSet=true', async () => {
    dbMock.state.row = { mqttPassword: 'x' }
    const { config } = await resolveConfig()
    expect(config.password).toBe('x')
    expect(passwordIsSet(config.password)).toBe(true)
  })
})

describe('mqttBridge — slugify', () => {
  it('lowercases input', () => {
    expect(slugify('SleepyPod')).toBe('sleepypod')
  })

  it('strips characters outside [a-z0-9-_]', () => {
    expect(slugify('hello world!')).toBe('hello-world')
    expect(slugify('foo.bar+baz')).toBe('foo-bar-baz')
  })

  it('trims leading and trailing dashes after substitution', () => {
    expect(slugify('---abc---')).toBe('abc')
    expect(slugify('!!!hello!!!')).toBe('hello')
  })

  it('falls back to "sleepypod" when the result would be empty', () => {
    expect(slugify('')).toBe('sleepypod')
    expect(slugify('!!!')).toBe('sleepypod')
    expect(slugify('---')).toBe('sleepypod')
  })

  it('preserves digits, hyphens, and underscores', () => {
    expect(slugify('pod_3-test_42')).toBe('pod_3-test_42')
  })
})

describe('mqttBridge — deviceId', () => {
  it('uses MQTT_DEVICE_ID env when set', () => {
    process.env.MQTT_DEVICE_ID = 'pod-bedroom'
    expect(deviceId()).toBe('pod-bedroom')
  })

  it('slugifies the env override', () => {
    process.env.MQTT_DEVICE_ID = 'Pod Bedroom!'
    expect(deviceId()).toBe('pod-bedroom')
  })

  it('ignores whitespace-only env override and falls back to hostname', () => {
    process.env.MQTT_DEVICE_ID = '   '
    const hostnameSpy = vi.spyOn(os, 'hostname').mockReturnValue('Living Room Pod')
    expect(deviceId()).toBe('living-room-pod')
    hostnameSpy.mockRestore()
  })

  it('slugifies the hostname when no env override is set', () => {
    const hostnameSpy = vi.spyOn(os, 'hostname').mockReturnValue('SLEEPY.local')
    expect(deviceId()).toBe('sleepy-local')
    hostnameSpy.mockRestore()
  })

  it('falls back to "sleepypod" when the hostname is empty', () => {
    const hostnameSpy = vi.spyOn(os, 'hostname').mockReturnValue('')
    expect(deviceId()).toBe('sleepypod')
    hostnameSpy.mockRestore()
  })
})

describe('mqttBridge — parsePayload', () => {
  it('parses a valid JSON object', () => {
    const buf = Buffer.from(JSON.stringify({ side: 'left', powered: true }))
    expect(parsePayload(buf)).toEqual({ side: 'left', powered: true })
  })

  it('returns {} for an empty buffer', () => {
    expect(parsePayload(Buffer.alloc(0))).toEqual({})
  })

  it('returns {} for whitespace-only payloads', () => {
    expect(parsePayload(Buffer.from('   \n  '))).toEqual({})
  })

  // A retained payload republished by some brokers carries a UTF-8 BOM, which
  // JSON.parse rejects but String.trim() strips — the trim is load-bearing.
  it('parses a payload wrapped in BOM / non-breaking whitespace', () => {
    expect(parsePayload(Buffer.from('﻿{"side":"left"} '))).toEqual({ side: 'left' })
  })

  it('returns {} for malformed JSON', () => {
    expect(parsePayload(Buffer.from('{not json'))).toEqual({})
    expect(parsePayload(Buffer.from('{"a":'))).toEqual({})
  })

  it('returns {} for JSON primitive values (string / number / boolean / null)', () => {
    expect(parsePayload(Buffer.from('"hello"'))).toEqual({})
    expect(parsePayload(Buffer.from('42'))).toEqual({})
    expect(parsePayload(Buffer.from('true'))).toEqual({})
    expect(parsePayload(Buffer.from('null'))).toEqual({})
  })
})

describe('mqttBridge — getBridgeStatus', () => {
  it('reports stopped state and null fields when the bridge has never started', () => {
    bridgeState.client = null
    bridgeState.runState = 'stopped'
    bridgeState.lastError = null
    bridgeState.resolved = null
    bridgeState.messagesPublished = 0
    bridgeState.lastPublishAt = null

    const status = getBridgeStatus()

    expect(status.runState).toBe('stopped')
    expect(status.connected).toBe(false)
    expect(status.lastError).toBeNull()
    expect(status.topicPrefix).toBeNull()
    expect(status.messagesPublished).toBe(0)
    expect(status.lastPublishAt).toBeNull()
    expect(typeof status.deviceId).toBe('string')
  })

  it('reflects connected client, error, and publish counters', () => {
    bridgeState.client = { connected: true } as any
    bridgeState.runState = 'connected'
    bridgeState.lastError = 'prior error'
    bridgeState.resolved = {
      enabled: true,
      url: 'mqtt://x',
      username: null,
      password: null,
      topicPrefix: 'custom',
      haDiscovery: true,
      tlsEnabled: false,
      tlsInsecure: false,
    }
    const ts = new Date('2026-01-02T03:04:05Z')
    bridgeState.messagesPublished = 7
    bridgeState.lastPublishAt = ts

    const status = getBridgeStatus()

    expect(status.runState).toBe('connected')
    expect(status.connected).toBe(true)
    expect(status.lastError).toBe('prior error')
    expect(status.topicPrefix).toBe('custom')
    expect(status.messagesPublished).toBe(7)
    expect(status.lastPublishAt).toBe(ts.toISOString())

    // Reset so subsequent tests start clean.
    bridgeState.client = null
    bridgeState.runState = 'stopped'
    bridgeState.lastError = null
    bridgeState.resolved = null
    bridgeState.messagesPublished = 0
    bridgeState.lastPublishAt = null
  })
})

describe('mqttBridge — startMqttBridge early exits', () => {
  it('no-ops when the bridge is already past stopped state', async () => {
    bridgeState.runState = 'connected'
    await startMqttBridge()
    expect(mqttMock.connect).not.toHaveBeenCalled()
    bridgeState.runState = 'stopped'
  })

  it('logs and stays stopped when config is disabled', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    bridgeState.runState = 'stopped'
    bridgeState.client = null
    dbMock.state.row = { mqttEnabled: false, mqttUrl: 'mqtt://x' }

    await startMqttBridge()

    expect(mqttMock.connect).not.toHaveBeenCalled()
    expect(bridgeState.runState).toBe('stopped')
    expect(log).toHaveBeenCalledWith('[mqtt] disabled (set mqtt_enabled=true in device_settings or MQTT_ENABLED=true)')
    log.mockRestore()
  })

  it('records an errored state when enabled but URL is missing', async () => {
    bridgeState.runState = 'stopped'
    bridgeState.client = null
    dbMock.state.row = { mqttEnabled: true, mqttUrl: null }

    await startMqttBridge()

    expect(mqttMock.connect).not.toHaveBeenCalled()
    expect(bridgeState.runState).toBe('errored')
    expect(bridgeState.lastError).toContain('no broker URL')

    // Reset for downstream tests — startMqttBridge guards on stopped state.
    bridgeState.runState = 'stopped'
    bridgeState.lastError = null
  })
})

describe('mqttBridge — startMqttBridge connect flow', () => {
  it('passes username/password and TLS-insecure when configured', async () => {
    const fake = await startBridgeWithFake({
      config: {
        url: 'mqtts://secure:8883',
        username: 'u',
        password: 'p',
        tlsEnabled: true,
        tlsInsecure: true,
      },
    })

    expect(mqttMock.connect).toHaveBeenCalledTimes(1)
    const [url, opts] = mqttMock.connect.mock.calls[0] as unknown as [string, any]
    expect(url).toBe('mqtts://secure:8883')
    expect(opts.username).toBe('u')
    expect(opts.password).toBe('p')
    expect(opts.rejectUnauthorized).toBe(false)
    expect(opts.will?.topic).toContain('availability')
    // Sanity: handlers wired before any event fires.
    expect(fake.on).toHaveBeenCalledWith('connect', expect.any(Function))
    expect(fake.on).toHaveBeenCalledWith('reconnect', expect.any(Function))
    expect(fake.on).toHaveBeenCalledWith('error', expect.any(Function))
    expect(fake.on).toHaveBeenCalledWith('close', expect.any(Function))
    expect(fake.on).toHaveBeenCalledWith('message', expect.any(Function))

    await shutdownMqttBridge()
  })

  it('omits rejectUnauthorized when tlsEnabled but tlsInsecure is false', async () => {
    await startBridgeWithFake({ config: { tlsEnabled: true, tlsInsecure: false } })

    const [, opts] = mqttMock.connect.mock.calls[0] as unknown as [string, any]
    expect(opts.rejectUnauthorized).toBeUndefined()

    await shutdownMqttBridge()
  })

  it('publishes availability + HA discovery + subscribes on connect', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const fake = await startBridgeWithFake({ config: { haDiscovery: true } })
    fake.connected = true
    fake.emit('connect')

    expect(bridgeState.runState).toBe('connected')
    expect(bridgeState.lastError).toBeNull()
    expect(log).toHaveBeenCalledWith(
      `[mqtt] connected to mqtt://broker.local:1883 (deviceId=${deviceId()}, prefix=sleepypod)`,
    )

    // First publish is availability=online retained.
    expect(fake.publish).toHaveBeenCalledWith(
      expect.stringContaining('/availability'),
      'online',
      expect.objectContaining({ retain: true }),
      expect.any(Function),
    )

    // Subscription is to <prefix>/<deviceId>/cmd/+
    expect(fake.subscribe).toHaveBeenCalledWith(
      expect.stringMatching(/cmd\/\+$/),
      { qos: 0 },
      expect.any(Function),
    )

    // HA discovery publishes left/right climate + water_level + 6 biometric
    // sensors. Don't pin the exact count, just confirm at least one HA topic
    // landed.
    const haPublishes = fake.publish.mock.calls.filter(([t]) => typeof t === 'string' && (t as string).startsWith('homeassistant/'))
    expect(haPublishes.length).toBeGreaterThan(0)

    log.mockRestore()
    await shutdownMqttBridge()
  })

  it('skips HA discovery when disabled in config', async () => {
    const fake = await startBridgeWithFake({ config: { haDiscovery: false } })
    fake.connected = true
    fake.emit('connect')

    const haPublishes = fake.publish.mock.calls.filter(([t]) => typeof t === 'string' && (t as string).startsWith('homeassistant/'))
    expect(haPublishes.length).toBe(0)

    await shutdownMqttBridge()
  })

  it('honours custom topic prefix when subscribing', async () => {
    const fake = await startBridgeWithFake({ config: { topicPrefix: 'custom-prefix' } })
    fake.connected = true
    fake.emit('connect')

    expect(fake.subscribe).toHaveBeenCalledWith(
      expect.stringMatching(/^custom-prefix\/.+\/cmd\/\+$/),
      { qos: 0 },
      expect.any(Function),
    )

    await shutdownMqttBridge()
  })

  it('logs but does not throw when subscribe yields an error', async () => {
    const fake = createFakeClient()
    fake.subscribe = vi.fn((_t: string, _o: any, cb?: (err: Error | null) => void) => {
      cb?.(new Error('sub failed'))
      return fake
    }) as any
    mqttMock.state.nextClient = fake

    bridgeState.client = null
    bridgeState.runState = 'stopped'
    bridgeState.resolved = null
    dbMock.state.row = { mqttEnabled: true, mqttUrl: 'mqtt://x' }

    await startMqttBridge()
    fake.connected = true
    fake.emit('connect')

    // Bridge should remain connected; subscribe error is logged-and-swallowed.
    expect(bridgeState.runState).toBe('connected')

    await shutdownMqttBridge()
  })

  it('records reconnect/close/error transitions', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const fake = await startBridgeWithFake()
    fake.connected = true
    fake.emit('connect')
    expect(bridgeState.runState).toBe('connected')

    fake.emit('reconnect')
    expect(bridgeState.runState).toBe('reconnecting')
    expect(log).toHaveBeenCalledWith('[mqtt] reconnecting…')

    bridgeState.runState = 'connected'
    fake.emit('close')
    expect(bridgeState.runState).toBe('reconnecting')

    fake.emit('error', new Error('socket gone'))
    expect(bridgeState.lastError).toBe('socket gone')

    log.mockRestore()
    await shutdownMqttBridge()
  })

  it('does not turn a pre-connect close into a reconnecting state', async () => {
    const fake = await startBridgeWithFake()
    expect(bridgeState.runState).toBe('starting')

    fake.emit('close')

    expect(bridgeState.runState).toBe('starting')
    await shutdownMqttBridge()
  })
})

// The connect-flow test above only confirms *some* discovery topic lands.
// These pin every field of every published HA discovery config so a single
// changed string / template / unit / device-class fails a test. deviceId and
// topicPrefix are fixed so the expected payloads are fully deterministic.
describe('mqttBridge — HA discovery payload content', () => {
  const DEVICE = {
    identifiers: ['testpod'],
    name: 'Sleepypod testpod',
    manufacturer: 'Sleepypod',
    model: 'Pod',
  }
  const AVAILABILITY = 'sleepypod/testpod/availability'

  // Shared sensor shape; name + topic + template + unit/device_class vary per call.
  function sensorCfg(
    name: string,
    objectId: string,
    stateTopic: string,
    template: string,
    extra: Record<string, unknown> = {},
  ): Record<string, unknown> {
    return {
      name,
      unique_id: `testpod_${objectId}`,
      availability_topic: AVAILABILITY,
      payload_available: 'online',
      payload_not_available: 'offline',
      state_topic: stateTopic,
      value_template: template,
      state_class: 'measurement',
      device: DEVICE,
      ...extra,
    }
  }

  function climateCfg(side: 'left' | 'right'): Record<string, unknown> {
    const label = side === 'left' ? 'Left' : 'Right'
    return {
      name: `${label} side`,
      unique_id: `testpod_${side}_climate`,
      availability_topic: AVAILABILITY,
      payload_available: 'online',
      payload_not_available: 'offline',
      current_temperature_topic: `sleepypod/testpod/state/${side}/climate`,
      current_temperature_template: '{{ value_json.currentTemperature }}',
      temperature_state_topic: `sleepypod/testpod/state/${side}/climate`,
      temperature_state_template: '{{ value_json.targetTemperature }}',
      mode_state_topic: `sleepypod/testpod/state/${side}/climate`,
      mode_state_template: '{{ value_json.mode }}',
      temperature_command_topic: 'sleepypod/testpod/cmd/set-temperature',
      temperature_command_template: `{ "side": "${side}", "temperature": {{ value | int }} }`,
      mode_command_topic: 'sleepypod/testpod/cmd/set-power',
      mode_command_template: `{ "side": "${side}", "powered": {{ "true" if value == "heat" else "false" }} }`,
      modes: ['off', 'heat'],
      min_temp: 55,
      max_temp: 110,
      temp_step: 1,
      temperature_unit: 'F',
      device: DEVICE,
    }
  }

  function binaryCfg(side: 'left' | 'right', kind: 'stall' | 'clog'): Record<string, unknown> {
    const label = side === 'left' ? 'Left' : 'Right'
    return {
      name: kind === 'stall' ? `${label} pump stall` : `${label} pump clog detected`,
      unique_id: `testpod_pump_${side}_${kind}`,
      availability_topic: AVAILABILITY,
      payload_available: 'online',
      payload_not_available: 'offline',
      state_topic: kind === 'stall'
        ? `sleepypod/testpod/pump/${side}/stall`
        : `sleepypod/testpod/pump/${side}/clog_detected`,
      payload_on: 'on',
      payload_off: 'off',
      device_class: 'problem',
      device: DEVICE,
    }
  }

  let configs: Map<string, Record<string, unknown>>

  beforeEach(async () => {
    process.env.MQTT_DEVICE_ID = 'testpod'
    const fake = await startBridgeWithFake({ config: { haDiscovery: true, topicPrefix: 'sleepypod' } })
    fake.connected = true
    fake.emit('connect')
    configs = new Map()
    for (const call of fake.publish.mock.calls) {
      const [t, payload] = call as [string, unknown]
      if (typeof t === 'string' && t.startsWith('homeassistant/') && typeof payload === 'string') {
        configs.set(t, JSON.parse(payload))
      }
    }
    await shutdownMqttBridge()
  })

  it.each(['left', 'right'] as const)('publishes the full %s climate config', (side) => {
    expect(configs.get(`homeassistant/climate/testpod/${side}/config`)).toEqual(climateCfg(side))
  })

  it('publishes the full water_level sensor config', () => {
    expect(configs.get('homeassistant/sensor/testpod/water_level/config')).toEqual(
      sensorCfg('Water level', 'water_level', 'sleepypod/testpod/state/water-level', '{{ value_json.level }}'),
    )
  })

  it('publishes the full ambient temperature + humidity sensor configs', () => {
    expect(configs.get('homeassistant/sensor/testpod/ambient_temperature/config')).toEqual(
      sensorCfg('Ambient temperature', 'ambient_temperature', 'sleepypod/testpod/state/environment/ambient',
        '{{ value_json.temperature }}', { unit_of_measurement: '°C', device_class: 'temperature' }),
    )
    expect(configs.get('homeassistant/sensor/testpod/ambient_humidity/config')).toEqual(
      sensorCfg('Ambient humidity', 'ambient_humidity', 'sleepypod/testpod/state/environment/ambient',
        '{{ value_json.humidity }}', { unit_of_measurement: '%', device_class: 'humidity' }),
    )
  })

  it.each(['left', 'right'] as const)('publishes the full %s pump rpm + loop-temp sensor configs', (side) => {
    const label = side === 'left' ? 'Left' : 'Right'
    expect(configs.get(`homeassistant/sensor/testpod/pump_${side}_rpm/config`)).toEqual(
      sensorCfg(`${label} pump RPM`, `pump_${side}_rpm`, `sleepypod/testpod/pump/${side}/rpm`,
        '{{ value_json.rpm }}', { unit_of_measurement: 'rpm' }),
    )
    expect(configs.get(`homeassistant/sensor/testpod/pump_${side}_loop_temp/config`)).toEqual(
      sensorCfg(`${label} pump loop temp`, `pump_${side}_loop_temp`, `sleepypod/testpod/pump/${side}/loop_temp_c`,
        '{{ value_json.temperature }}', { unit_of_measurement: '°C', device_class: 'temperature' }),
    )
  })

  it.each(['left', 'right'] as const)('publishes the full %s pump stall + clog binary-sensor configs', (side) => {
    expect(configs.get(`homeassistant/binary_sensor/testpod/pump_${side}_stall/config`)).toEqual(binaryCfg(side, 'stall'))
    expect(configs.get(`homeassistant/binary_sensor/testpod/pump_${side}_clog/config`)).toEqual(binaryCfg(side, 'clog'))
  })

  it.each(['left', 'right'] as const)('publishes the full %s biometric sensor configs', (side) => {
    const label = side === 'left' ? 'Left' : 'Right'
    const bioTopic = `sleepypod/testpod/state/biometrics/${side}`
    expect(configs.get(`homeassistant/sensor/testpod/${side}_heart_rate/config`)).toEqual(
      sensorCfg(`${label} heart rate`, `${side}_heart_rate`, bioTopic, '{{ value_json.heartRate }}', { unit_of_measurement: 'bpm' }),
    )
    expect(configs.get(`homeassistant/sensor/testpod/${side}_breathing_rate/config`)).toEqual(
      sensorCfg(`${label} breathing rate`, `${side}_breathing_rate`, bioTopic, '{{ value_json.breathingRate }}', { unit_of_measurement: 'br/min' }),
    )
    expect(configs.get(`homeassistant/sensor/testpod/${side}_hrv/config`)).toEqual(
      sensorCfg(`${label} HRV`, `${side}_hrv`, bioTopic, '{{ value_json.hrv }}', { unit_of_measurement: 'ms' }),
    )
  })

  it('attaches the shared device identity block to every published config', () => {
    expect(configs.size).toBeGreaterThan(0)
    for (const cfg of configs.values()) {
      expect(cfg.device).toEqual(DEVICE)
    }
  })
})

describe('mqttBridge — message dispatch', () => {
  it('routes set-temperature payload to caller.device.setTemperature', async () => {
    const fake = await startBridgeWithFake()
    fake.connected = true
    fake.emit('connect')

    const cmdTopic = `sleepypod/${deviceId()}/cmd/set-temperature`
    fake.emit('message', cmdTopic, Buffer.from(JSON.stringify({ side: 'left', temperature: 70 })))

    await new Promise(r => setTimeout(r, 0))
    expect(deviceMock.setTemperature).toHaveBeenCalledWith({ side: 'left', temperature: 70 })

    await shutdownMqttBridge()
  })

  it('routes set-power, set-alarm, clear-alarm, start-priming verbs', async () => {
    const fake = await startBridgeWithFake()
    fake.connected = true
    fake.emit('connect')

    const id = deviceId()
    fake.emit('message', `sleepypod/${id}/cmd/set-power`, Buffer.from(JSON.stringify({ side: 'left', powered: true })))
    await vi.waitFor(() => expect(deviceMock.setPower).toHaveBeenCalled())

    fake.emit('message', `sleepypod/${id}/cmd/set-alarm`, Buffer.from(JSON.stringify({ side: 'left' })))
    await vi.waitFor(() => expect(deviceMock.setAlarm).toHaveBeenCalled())

    fake.emit('message', `sleepypod/${id}/cmd/clear-alarm`, Buffer.from(JSON.stringify({ side: 'left' })))
    await vi.waitFor(() => expect(deviceMock.clearAlarm).toHaveBeenCalled())

    fake.emit('message', `sleepypod/${id}/cmd/start-priming`, Buffer.from(''))
    await vi.waitFor(() => expect(deviceMock.startPriming).toHaveBeenCalledWith({}))

    await shutdownMqttBridge()
  })

  it('snoozes for the ringing alarm\'s own snooze length, bringing it back as it was', async () => {
    alarmStateMock.getActiveAlarmConfig.mockImplementation(side => side === 'left'
      ? { vibrationIntensity: 80, vibrationPattern: 'double', duration: 90, snoozeDuration: 540, snoozeTaper: 30, snoozeCount: 1 }
      : null)
    const fake = await startBridgeWithFake()
    fake.connected = true
    fake.emit('connect')
    const cmd = `sleepypod/${deviceId()}/cmd/snooze-alarm`

    // Second snooze of a 9 min alarm tapering 30%: 6.3 min.
    fake.emit('message', cmd, Buffer.from(JSON.stringify({ side: 'left' })))
    await vi.waitFor(() => expect(deviceMock.snoozeAlarm).toHaveBeenCalledWith({
      side: 'left', duration: 378, vibrationIntensity: 80, vibrationPattern: 'double', alarmDuration: 90,
    }))

    // A duration in the payload sets the length.
    deviceMock.snoozeAlarm.mockClear()
    fake.emit('message', cmd, Buffer.from(JSON.stringify({ side: 'left', duration: 600 })))
    await vi.waitFor(() => expect(deviceMock.snoozeAlarm).toHaveBeenCalledWith(expect.objectContaining({ side: 'left', duration: 600 })))

    // No alarm of ours ringing: the procedure's defaults.
    deviceMock.snoozeAlarm.mockClear()
    fake.emit('message', cmd, Buffer.from(JSON.stringify({ side: 'right' })))
    await vi.waitFor(() => expect(deviceMock.snoozeAlarm).toHaveBeenCalledWith({ side: 'right', duration: undefined }))

    await shutdownMqttBridge()
  })

  it('keeps a tapered snooze within the procedure\'s 1-30 min', async () => {
    const fake = await startBridgeWithFake()
    fake.connected = true
    fake.emit('connect')
    const cmd = `sleepypod/${deviceId()}/cmd/snooze-alarm`

    alarmStateMock.getActiveAlarmConfig.mockReturnValue({ vibrationIntensity: 50, vibrationPattern: 'rise', duration: 60, snoozeDuration: 120, snoozeTaper: 60, snoozeCount: 3 })
    fake.emit('message', cmd, Buffer.from(JSON.stringify({ side: 'left' })))
    await vi.waitFor(() => expect(deviceMock.snoozeAlarm).toHaveBeenCalledWith(expect.objectContaining({ duration: 60 })))

    deviceMock.snoozeAlarm.mockClear()
    alarmStateMock.getActiveAlarmConfig.mockReturnValue({ vibrationIntensity: 50, vibrationPattern: 'rise', duration: 60, snoozeDuration: 3600 })
    fake.emit('message', cmd, Buffer.from(JSON.stringify({ side: 'left' })))
    await vi.waitFor(() => expect(deviceMock.snoozeAlarm).toHaveBeenCalledWith(expect.objectContaining({ duration: 1800 })))

    await shutdownMqttBridge()
  })

  it('ignores topics outside the cmd/ prefix', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const fake = await startBridgeWithFake()
    fake.connected = true
    fake.emit('connect')

    fake.emit('message', `sleepypod/${deviceId()}/state/device-status`, Buffer.from('{}'))

    await new Promise(r => setTimeout(r, 0))
    expect(deviceMock.setTemperature).not.toHaveBeenCalled()
    expect(deviceMock.setPower).not.toHaveBeenCalled()
    expect(warn).not.toHaveBeenCalledWith(
      expect.stringContaining('[mqtt] unknown command verb:'),
    )

    warn.mockRestore()
    await shutdownMqttBridge()
  })

  it('logs unknown verbs without throwing', async () => {
    const fake = await startBridgeWithFake()
    fake.connected = true
    fake.emit('connect')

    fake.emit('message', `sleepypod/${deviceId()}/cmd/unknown-verb`, Buffer.from('{}'))

    await new Promise(r => setTimeout(r, 0))
    expect(deviceMock.setTemperature).not.toHaveBeenCalled()

    await shutdownMqttBridge()
  })

  it('catches caller errors and logs without crashing the handler', async () => {
    deviceMock.setTemperature.mockRejectedValueOnce(new Error('zod rejected'))
    const fake = await startBridgeWithFake()
    fake.connected = true
    fake.emit('connect')

    fake.emit('message', `sleepypod/${deviceId()}/cmd/set-temperature`, Buffer.from('{}'))
    await new Promise(r => setTimeout(r, 0))

    expect(deviceMock.setTemperature).toHaveBeenCalled()

    await shutdownMqttBridge()
  })
})

describe('mqttBridge — frame subscription', () => {
  it('publishes deviceStatus frames as retained state', async () => {
    const fake = await startBridgeWithFake()
    fake.connected = true
    fake.emit('connect')
    fake.publish.mockClear()

    expect(piezoMock.state.listener).not.toBeNull()
    piezoMock.state.listener?.({ type: 'deviceStatus', leftSide: { temp: 80 } })

    expect(fake.publish).toHaveBeenCalledWith(
      expect.stringContaining('/state/device-status'),
      expect.any(String),
      expect.objectContaining({ retain: true }),
      expect.any(Function),
    )

    await shutdownMqttBridge()
  })

  it('ignores non-deviceStatus frame types', async () => {
    const fake = await startBridgeWithFake()
    fake.connected = true
    fake.emit('connect')
    fake.publish.mockClear()

    piezoMock.state.listener?.({ type: 'gesture' })

    expect(fake.publish).not.toHaveBeenCalled()

    await shutdownMqttBridge()
  })

  it('skips frame publish when client disconnected', async () => {
    const fake = await startBridgeWithFake()
    fake.connected = true
    fake.emit('connect')
    fake.publish.mockClear()
    const stringify = vi.spyOn(JSON, 'stringify')

    fake.connected = false
    stringify.mockClear()
    piezoMock.state.listener?.({ type: 'deviceStatus' })

    expect(fake.publish).not.toHaveBeenCalled()
    expect(stringify).not.toHaveBeenCalled()

    await shutdownMqttBridge()
  })
})

describe('mqttBridge — ambient environment', () => {
  it('publishes HA discovery for ambient temperature and humidity sensors', async () => {
    const fake = await startBridgeWithFake({ config: { haDiscovery: true } })
    fake.connected = true
    fake.emit('connect')

    const topics = fake.publish.mock.calls.map(([t]) => t as string)
    const tempCfg = topics.find(t => t.endsWith('/ambient_temperature/config'))
    const humCfg = topics.find(t => t.endsWith('/ambient_humidity/config'))
    expect(tempCfg).toBeDefined()
    expect(humCfg).toBeDefined()

    // Confirm device_class + state_class fields are wired so HA renders the
    // right icons and enables long-term statistics.
    const tempPayloadCall = fake.publish.mock.calls.find(([t]) => typeof t === 'string' && (t as string).endsWith('/ambient_temperature/config'))
    const tempPayload = JSON.parse(tempPayloadCall?.[1] as string)
    expect(tempPayload.device_class).toBe('temperature')
    expect(tempPayload.state_class).toBe('measurement')
    expect(tempPayload.unit_of_measurement).toBe('°C')
    expect(tempPayload.state_topic).toMatch(/state\/environment\/ambient$/)

    const humPayloadCall = fake.publish.mock.calls.find(([t]) => typeof t === 'string' && (t as string).endsWith('/ambient_humidity/config'))
    const humPayload = JSON.parse(humPayloadCall?.[1] as string)
    expect(humPayload.device_class).toBe('humidity')
    expect(humPayload.state_class).toBe('measurement')
    expect(humPayload.unit_of_measurement).toBe('%')

    await shutdownMqttBridge()
  })

  it('converts centidegrees + centipercent into the published state payload', async () => {
    dbMock.state.bedTempRow = {
      timestamp: new Date('2026-05-01T12:00:00Z'),
      ambientTemp: 2150, // 21.5°C
      humidity: 4530, // 45.30%
    }
    const fake = await startBridgeWithFake({ config: { haDiscovery: false } })
    fake.connected = true
    fake.emit('connect')

    await new Promise(r => setTimeout(r, 0))
    await new Promise(r => setTimeout(r, 0))

    const ambientCall = fake.publish.mock.calls.find(([t]) => typeof t === 'string' && (t as string).endsWith('/state/environment/ambient'))
    expect(ambientCall).toBeDefined()
    const payload = JSON.parse(ambientCall?.[1] as string)
    expect(payload.temperature).toBeCloseTo(21.5, 2)
    expect(payload.humidity).toBeCloseTo(45.3, 2)
    expect(payload.ts).toBe(new Date('2026-05-01T12:00:00Z').getTime())

    await shutdownMqttBridge()
  })

  it('publishes nulls when bed_temp columns are NULL', async () => {
    dbMock.state.bedTempRow = {
      timestamp: new Date('2026-05-01T12:00:00Z'),
      ambientTemp: null,
      humidity: null,
    }
    const fake = await startBridgeWithFake({ config: { haDiscovery: false } })
    fake.connected = true
    fake.emit('connect')

    await new Promise(r => setTimeout(r, 0))
    await new Promise(r => setTimeout(r, 0))

    const ambientCall = fake.publish.mock.calls.find(([t]) => typeof t === 'string' && (t as string).endsWith('/state/environment/ambient'))
    const payload = JSON.parse(ambientCall?.[1] as string)
    expect(payload.temperature).toBeNull()
    expect(payload.humidity).toBeNull()

    await shutdownMqttBridge()
  })

  it('skips ambient publish when no bed_temp row exists yet', async () => {
    dbMock.state.bedTempRow = null
    const fake = await startBridgeWithFake({ config: { haDiscovery: false } })
    fake.connected = true
    fake.emit('connect')

    await new Promise(r => setTimeout(r, 0))
    await new Promise(r => setTimeout(r, 0))

    const ambientCall = fake.publish.mock.calls.find(([t]) => typeof t === 'string' && (t as string).endsWith('/state/environment/ambient'))
    expect(ambientCall).toBeUndefined()

    await shutdownMqttBridge()
  })

  it('logs but does not throw when the bed_temp query fails', async () => {
    dbMock.state.throwOnBedTemp = true
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const fake = await startBridgeWithFake({ config: { haDiscovery: false } })
    fake.connected = true
    fake.emit('connect')

    await new Promise(r => setTimeout(r, 0))
    await new Promise(r => setTimeout(r, 0))

    expect(warnSpy).toHaveBeenCalledWith(
      '[mqtt] ambient environment publish failed:',
      expect.stringContaining('bed_temp boom'),
    )
    warnSpy.mockRestore()

    await shutdownMqttBridge()
  })

  it('logs the raw value when a non-Error is thrown from the bed_temp query', async () => {
    dbMock.state.throwOnBedTemp = 'plain string boom'
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const fake = await startBridgeWithFake({ config: { haDiscovery: false } })
    fake.connected = true
    fake.emit('connect')

    await new Promise(r => setTimeout(r, 0))
    await new Promise(r => setTimeout(r, 0))

    expect(warnSpy).toHaveBeenCalledWith(
      '[mqtt] ambient environment publish failed:',
      'plain string boom',
    )
    warnSpy.mockRestore()

    await shutdownMqttBridge()
  })
})

describe('mqttBridge — publishState content', () => {
  it('publishes device-status, water-level, climate, and biometrics when data is present', async () => {
    dacMock.getDacMonitorIfRunning.mockReturnValue({
      getLastStatus: () => ({
        leftSide: { temp: 80 },
        rightSide: { temp: 82 },
        waterLevel: 'ok',
        isPriming: false,
        podVersion: '1.2.3',
      }),
    })
    dbMock.state.deviceStateRows = [
      {
        side: 'left',
        currentTemperature: 70,
        targetTemperature: 72,
        isPowered: true,
        isAlarmVibrating: false,
        waterLevel: 'ok',
        lastUpdated: new Date('2026-01-01T00:00:00Z'),
      },
    ]
    dbMock.state.biometricsRow = {
      side: 'left',
      timestamp: new Date('2026-01-01T00:00:00Z'),
      heartRate: 60,
      hrv: 50,
      breathingRate: 14,
    }

    const fake = await startBridgeWithFake()
    fake.connected = true
    fake.emit('connect')

    // Wait a tick for publishState() promise chain.
    await new Promise(r => setTimeout(r, 0))
    await new Promise(r => setTimeout(r, 0))

    const topics = fake.publish.mock.calls.map(([t]) => t as string)
    expect(topics.some(t => t.endsWith('/state/device-status'))).toBe(true)
    expect(topics.some(t => t.endsWith('/state/water-level'))).toBe(true)
    expect(topics.some(t => t.endsWith('/state/left/climate'))).toBe(true)
    expect(topics.some(t => t.endsWith('/state/biometrics/left'))).toBe(true)

    await shutdownMqttBridge()
  })
})

describe('mqttBridge — periodic publish + shutdown edges', () => {
  it('re-runs publishState on the 30s interval after start', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] })
    try {
      const fake = await startBridgeWithFake()
      fake.connected = true
      fake.emit('connect')
      await vi.advanceTimersByTimeAsync(0)
      const baseline = fake.publish.mock.calls.length

      await vi.advanceTimersByTimeAsync(30_000)
      await vi.advanceTimersByTimeAsync(0)

      expect(fake.publish.mock.calls.length).toBeGreaterThan(baseline)
      await shutdownMqttBridge()
    }
    finally {
      vi.useRealTimers()
    }
  })

  it('skips periodic DB reads while the MQTT client is disconnected', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] })
    try {
      const fake = await startBridgeWithFake()
      fake.connected = true
      fake.emit('connect')
      await vi.advanceTimersByTimeAsync(0)
      dbMock.select.mockClear()

      fake.connected = false
      await vi.advanceTimersByTimeAsync(30_000)
      await vi.advanceTimersByTimeAsync(0)

      expect(dbMock.select).not.toHaveBeenCalled()
      await shutdownMqttBridge()
    }
    finally {
      vi.useRealTimers()
    }
  })

  it('resolves shutdown even when c.end() throws synchronously', async () => {
    const fake = await startBridgeWithFake()
    fake.connected = true
    fake.emit('connect')
    // Replace end() with a throwing impl — shutdownMqttBridge must still resolve.
    fake.end = vi.fn(() => {
      throw new Error('end blew up')
    }) as any

    await expect(shutdownMqttBridge()).resolves.toBeUndefined()
  })
})

describe('mqttBridge — publishState DB failures', () => {
  it('does not report query failures when optional state tables have no rows yet', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    dbMock.state.biometricsRow = null
    dbMock.state.bedTempRow = null

    const fake = await startBridgeWithFake({ config: { haDiscovery: false } })
    fake.connected = true
    fake.emit('connect')
    await new Promise(r => setTimeout(r, 0))
    await new Promise(r => setTimeout(r, 0))

    const unexpected = warn.mock.calls.filter((args) => {
      const message = String(args[0] ?? '')
      return message.includes('biometrics publish')
        || message.includes('ambient environment publish failed')
        || message.includes('pump rpm publish failed')
    })
    expect(unexpected).toEqual([])

    warn.mockRestore()
    await shutdownMqttBridge()
  })

  it('warns and continues when the device_state query throws', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    dbMock.state.throwOnDeviceState = true

    const fake = await startBridgeWithFake()
    fake.connected = true
    fake.emit('connect')
    await new Promise(r => setTimeout(r, 0))
    await new Promise(r => setTimeout(r, 0))

    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('[mqtt] device_state publish failed'),
      expect.anything(),
    )
    warn.mockRestore()
    await shutdownMqttBridge()
  })

  it('warns per-side when the biometrics query throws', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    dbMock.state.throwOnBiometrics = 'bio crash'

    const fake = await startBridgeWithFake()
    fake.connected = true
    fake.emit('connect')
    await new Promise(r => setTimeout(r, 0))
    await new Promise(r => setTimeout(r, 0))

    const warned = (warn.mock.calls as unknown[][]).filter(args =>
      String(args[0] ?? '').includes('biometrics publish'),
    )
    expect(warned.length).toBeGreaterThanOrEqual(1)
    warn.mockRestore()
    await shutdownMqttBridge()
  })

  it('logs the raw value when device_state query throws a non-Error', async () => {
    // Covers the `err instanceof Error ? err.message : err` non-Error arm.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    dbMock.state.throwOnDeviceState = 'ds-string-err'

    const fake = await startBridgeWithFake()
    fake.connected = true
    fake.emit('connect')
    await new Promise(r => setTimeout(r, 0))
    await new Promise(r => setTimeout(r, 0))

    const matched = (warn.mock.calls as unknown[][]).some(args =>
      String(args[0] ?? '').includes('[mqtt] device_state publish failed')
      && args[1] === 'ds-string-err',
    )
    expect(matched).toBe(true)
    warn.mockRestore()
    await shutdownMqttBridge()
  })

  it('logs Error.message when the biometrics query throws an Error instance', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    dbMock.state.throwOnBiometrics = true // throws new Error('biometrics boom')

    const fake = await startBridgeWithFake()
    fake.connected = true
    fake.emit('connect')
    await new Promise(r => setTimeout(r, 0))
    await new Promise(r => setTimeout(r, 0))

    const matched = (warn.mock.calls as unknown[][]).some(args =>
      String(args[0] ?? '').includes('biometrics publish')
      && args[1] === 'biometrics boom',
    )
    expect(matched).toBe(true)
    warn.mockRestore()
    await shutdownMqttBridge()
  })

  it('publishes null loop_temp_c when flow row has null flowrate', async () => {
    // Mock returns the same row for bedTemp & flowReadings (both use the
    // .orderBy().limit() chain). Carry both shapes so each publish picks
    // what it needs.
    dbMock.state.bedTempRow = {
      timestamp: new Date('2026-01-01T00:00:00Z'),
      ambientTemp: 2000,
      humidity: 5000,
      leftPumpRpm: 1900,
      rightPumpRpm: 1900,
      leftFlowrateCd: null,
      rightFlowrateCd: null,
    }

    const fake = await startBridgeWithFake()
    fake.connected = true
    fake.emit('connect')
    await new Promise(r => setTimeout(r, 0))
    await new Promise(r => setTimeout(r, 0))

    const loopTempLeft = fake.publish.mock.calls.find(([t]) =>
      String(t).endsWith('/pump/left/loop_temp_c'),
    )
    expect(loopTempLeft).toBeDefined()
    const payload = JSON.parse(String(loopTempLeft?.[1]))
    expect(payload.temperature).toBeNull()

    await shutdownMqttBridge()
  })

  it('publishes scaled loop_temp_c when flow row has numeric flowrate', async () => {
    dbMock.state.bedTempRow = {
      timestamp: new Date('2026-01-01T00:00:00Z'),
      ambientTemp: 2000,
      humidity: 5000,
      leftPumpRpm: 1900,
      rightPumpRpm: 1900,
      leftFlowrateCd: 2050, // 20.5°C
      rightFlowrateCd: 2150, // 21.5°C
    }

    const fake = await startBridgeWithFake()
    fake.connected = true
    fake.emit('connect')
    await new Promise(r => setTimeout(r, 0))
    await new Promise(r => setTimeout(r, 0))

    const loopTempLeft = fake.publish.mock.calls.find(([t]) =>
      String(t).endsWith('/pump/left/loop_temp_c'),
    )
    const loopTempRight = fake.publish.mock.calls.find(([t]) =>
      String(t).endsWith('/pump/right/loop_temp_c'),
    )
    expect(loopTempLeft).toBeDefined()
    expect(loopTempRight).toBeDefined()
    expect(JSON.parse(String(loopTempLeft?.[1])).temperature).toBeCloseTo(20.5, 2)
    expect(JSON.parse(String(loopTempRight?.[1])).temperature).toBeCloseTo(21.5, 2)

    await shutdownMqttBridge()
  })

  it('publishes pump stall as "on" when a notice is active', async () => {
    const { setPumpStallNotice, resetPumpStallNotifications } = await import('@/src/hardware/pumpStallNotification')
    resetPumpStallNotifications()
    setPumpStallNotice('left', { alertId: 1, trippedAt: 100, rpm: 50, restore: null })

    const fake = await startBridgeWithFake()
    fake.connected = true
    fake.emit('connect')
    await new Promise(r => setTimeout(r, 0))
    await new Promise(r => setTimeout(r, 0))

    const stallLeft = fake.publish.mock.calls.find(([t]) =>
      String(t).endsWith('/pump/left/stall'),
    )
    expect(stallLeft?.[1]).toBe('on')

    resetPumpStallNotifications()
    await shutdownMqttBridge()
  })
})

describe('mqttBridge — safePublish counters', () => {
  it('increments messagesPublished and updates lastPublishAt on success', async () => {
    const fake = await startBridgeWithFake()
    fake.connected = true
    fake.emit('connect')

    expect(bridgeState.messagesPublished).toBeGreaterThan(0)
    expect(bridgeState.lastPublishAt).toBeInstanceOf(Date)

    await shutdownMqttBridge()
  })

  it('logs and stops counting when publish callback yields an error', async () => {
    const fake = createFakeClient()
    fake.publish = vi.fn((_t: string, _p: any, _o: any, cb?: (err?: Error | null) => void) => {
      cb?.(new Error('broker said no'))
      return fake
    }) as any
    mqttMock.state.nextClient = fake
    bridgeState.client = null
    bridgeState.runState = 'stopped'
    bridgeState.resolved = null
    bridgeState.messagesPublished = 0
    dbMock.state.row = { mqttEnabled: true, mqttUrl: 'mqtt://x' }

    await startMqttBridge()
    fake.connected = true
    fake.emit('connect')

    // Publishes were attempted but every callback errored — counter stays zero.
    expect(fake.publish).toHaveBeenCalled()
    expect(bridgeState.messagesPublished).toBe(0)

    await shutdownMqttBridge()
  })

  it('swallows synchronous publish throws', async () => {
    const fake = createFakeClient()
    fake.publish = vi.fn(() => {
      throw new Error('publish threw')
    }) as any
    mqttMock.state.nextClient = fake
    bridgeState.client = null
    bridgeState.runState = 'stopped'
    bridgeState.resolved = null
    bridgeState.messagesPublished = 0
    dbMock.state.row = { mqttEnabled: true, mqttUrl: 'mqtt://x' }

    await startMqttBridge()
    fake.connected = true
    expect(() => fake.emit('connect')).not.toThrow()

    await shutdownMqttBridge()
  })
})

describe('mqttBridge — shutdownMqttBridge', () => {
  it('returns immediately when bridge was never started', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    bridgeState.client = null
    bridgeState.runState = 'stopped'
    await expect(shutdownMqttBridge()).resolves.toBeUndefined()
    expect(log).not.toHaveBeenCalled()
    log.mockRestore()
  })

  it('still closes a client left behind while the run state says stopped', async () => {
    const fake = createFakeClient()
    bridgeState.client = fake as any
    bridgeState.runState = 'stopped'

    await shutdownMqttBridge()

    expect(fake.end).toHaveBeenCalledWith(false, {}, expect.any(Function))
    expect(bridgeState.client).toBeNull()
  })

  it('normalizes an errored state with no client back to stopped', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    bridgeState.client = null
    bridgeState.runState = 'errored'

    await shutdownMqttBridge()

    expect(bridgeState.runState).toBe('stopped')
    expect(log).toHaveBeenCalledWith('[mqtt] shutting down…')
    log.mockRestore()
  })

  it('clears the publish timer, unsubscribes the frame listener, and ends the client', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const fake = await startBridgeWithFake()
    fake.connected = true
    fake.emit('connect')

    expect(bridgeState.publishTimer).not.toBeNull()
    expect(bridgeState.unsubscribeFrame).not.toBeNull()

    await shutdownMqttBridge()

    expect(bridgeState.publishTimer).toBeNull()
    expect(bridgeState.unsubscribeFrame).toBeNull()
    expect(bridgeState.runState).toBe('stopped')
    expect(piezoMock.unsubscribe).toHaveBeenCalled()
    expect(fake.end).toHaveBeenCalled()
    expect(log).toHaveBeenCalledWith('[mqtt] shutting down…')
    log.mockRestore()
  })

  it('publishes retained offline availability when shutting down a connected client', async () => {
    const fake = await startBridgeWithFake()
    fake.connected = true
    fake.emit('connect')
    fake.publish.mockClear()

    await shutdownMqttBridge()

    const offlineCall = fake.publish.mock.calls.find(([t, payload]) =>
      typeof t === 'string' && (t as string).endsWith('/availability') && payload === 'offline',
    )
    expect(offlineCall).toBeDefined()
  })

  it('does not publish offline availability when the client is already disconnected', async () => {
    const fake = await startBridgeWithFake()
    fake.connected = true
    fake.emit('connect')
    fake.connected = false
    fake.publish.mockClear()

    await shutdownMqttBridge()

    const offlineCall = fake.publish.mock.calls.find(([t, payload]) =>
      typeof t === 'string' && (t as string).endsWith('/availability') && payload === 'offline',
    )
    expect(offlineCall).toBeUndefined()
  })

  it('waits for the 500ms offline-publish fallback before ending the client', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const fake = await startBridgeWithFake()
      fake.connected = true
      fake.emit('connect')
      fake.publish.mockImplementation(() => fake)

      let settled = false
      const shutdown = shutdownMqttBridge().then(() => {
        settled = true
      })

      await vi.advanceTimersByTimeAsync(499)
      expect(settled).toBe(false)
      expect(fake.end).not.toHaveBeenCalled()

      await vi.advanceTimersByTimeAsync(1)
      await shutdown

      expect(settled).toBe(true)
      expect(fake.end).toHaveBeenCalled()
    }
    finally {
      vi.useRealTimers()
    }
  })

  it('swallows errors from the unsubscribe callback', async () => {
    const fake = await startBridgeWithFake()
    fake.connected = true
    fake.emit('connect')

    // Replace stored unsubscribe with one that throws.
    bridgeState.unsubscribeFrame = () => {
      throw new Error('boom')
    }

    await expect(shutdownMqttBridge()).resolves.toBeUndefined()
  })
})

describe('mqttBridge — testConnection', () => {
  it('resolves ok=true when connect emits "connect"', async () => {
    const fake = createFakeClient()
    mqttMock.state.nextClient = fake

    const promise = testConnection({ url: 'mqtt://x' })
    // Drain microtasks so the bridge has wired its once() handlers.
    await new Promise(r => setTimeout(r, 0))
    fake.emit('connect')

    await expect(promise).resolves.toEqual({ ok: true })
    expect(fake.end).toHaveBeenCalled()
  })

  it('resolves ok=false with the error message when connect errors', async () => {
    const fake = createFakeClient()
    mqttMock.state.nextClient = fake

    const promise = testConnection({ url: 'mqtt://x' })
    await new Promise(r => setTimeout(r, 0))
    fake.emit('error', new Error('refused'))

    await expect(promise).resolves.toEqual({ ok: false, error: 'refused' })
  })

  it('finalizes and closes the probe client only once when terminal events race', async () => {
    const fake = createFakeClient()
    mqttMock.state.nextClient = fake

    const promise = testConnection({ url: 'mqtt://x' })
    await new Promise(r => setTimeout(r, 0))
    fake.emit('connect')
    await expect(promise).resolves.toEqual({ ok: true })

    fake.emit('error', new Error('late error'))
    expect(fake.end).toHaveBeenCalledTimes(1)
  })

  it('resolves ok=false with the thrown error when connect throws synchronously', async () => {
    mqttMock.state.throwOnConnect = new Error('bad url')

    const result = await testConnection({ url: 'not-a-url' })

    expect(result).toEqual({ ok: false, error: 'bad url' })
  })

  it('gives the probe client an 8-hex-digit suffix, not the raw random float', async () => {
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.123456789)
    const fake = createFakeClient()
    mqttMock.state.nextClient = fake

    const promise = testConnection({ url: 'mqtt://x' })
    await new Promise(r => setTimeout(r, 0))
    fake.emit('connect')
    await promise

    const [, opts] = mqttMock.connect.mock.calls.at(-1) as unknown as [string, any]
    expect(opts.clientId).toBe('sleepypod-test-1f9add37')

    random.mockRestore()
  })

  it('passes username/password/TLS-insecure to mqtt.connect', async () => {
    process.env.MQTT_TLS_INSECURE = 'true'
    const fake = createFakeClient()
    mqttMock.state.nextClient = fake

    const promise = testConnection({ url: 'mqtts://x', username: 'u', password: 'p', tlsEnabled: true })
    await new Promise(r => setTimeout(r, 0))
    fake.emit('connect')
    await promise

    const [, opts] = mqttMock.connect.mock.calls.at(-1) as unknown as [string, any]
    expect(opts.username).toBe('u')
    expect(opts.password).toBe('p')
    expect(opts.rejectUnauthorized).toBe(false)
    expect(opts.reconnectPeriod).toBe(0)
  })
})

// ---------------------------------------------------------------------------
// Mutation-coverage suites
//
// The blocks below pin the *contents* of the bridge's published payloads, not
// just their topics. They exist to kill the string/array/number-literal and
// conditional mutants Stryker reported surviving in mqttBridge.ts — every
// asserted constant is written out independently of the source so emptying or
// flipping it in mqttBridge.ts fails a test here.
// ---------------------------------------------------------------------------

describe('mqttBridge — resolveConfig mutation coverage', () => {
  it('warns with the device_settings fallback message when the row read throws', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    dbMock.state.throwOnSelect = true

    await resolveConfig()

    expect(warn).toHaveBeenCalledWith(
      '[mqtt] failed to read device_settings — falling back to env:',
      expect.anything(),
    )
    warn.mockRestore()
  })

  it('reports DB-true haDiscovery with source "db" (pins the ?? boolean coalesce)', async () => {
    // The "db sources" suite above uses mqttHaDiscovery=false, which is
    // indistinguishable under the `?? → &&` mutant. A true value separates
    // them: `true ?? null` → true (db) vs `true && null` → null (default).
    dbMock.state.row = { mqttHaDiscovery: true }

    const { config, sources } = await resolveConfig()

    expect(sources.haDiscovery).toBe('db')
    expect(config.haDiscovery).toBe(true)
  })
})

describe('mqttBridge — safePublish error logging', () => {
  async function startWithPublish(publishImpl: FakeClient['publish']): Promise<FakeClient> {
    const fake = createFakeClient()
    fake.publish = publishImpl
    mqttMock.state.nextClient = fake
    bridgeState.client = null
    bridgeState.runState = 'stopped'
    bridgeState.resolved = null
    bridgeState.messagesPublished = 0
    dbMock.state.row = { mqttEnabled: true, mqttUrl: 'mqtt://x' }
    await startMqttBridge()
    fake.connected = true
    fake.emit('connect')
    return fake
  }

  it('warns "publish … failed" with the broker error when the publish callback errors', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await startWithPublish(vi.fn((_t: string, _p: any, _o: any, cb?: (err?: Error | null) => void) => {
      cb?.(new Error('broker said no'))
    }) as any)

    const matched = (warn.mock.calls as unknown[][]).some(args =>
      String(args[0] ?? '').includes('[mqtt] publish ')
      && String(args[0] ?? '').includes(' failed:')
      && args[1] === 'broker said no',
    )
    expect(matched).toBe(true)
    warn.mockRestore()
    await shutdownMqttBridge()
  })

  it('warns "publish … threw" when publish throws synchronously', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await startWithPublish(vi.fn(() => {
      throw new Error('publish kaboom')
    }) as any)

    const matched = (warn.mock.calls as unknown[][]).some(args =>
      String(args[0] ?? '').includes('[mqtt] publish ')
      && String(args[0] ?? '').includes(' threw:')
      && args[1] === 'publish kaboom',
    )
    expect(matched).toBe(true)
    warn.mockRestore()
    await shutdownMqttBridge()
  })
})

describe('mqttBridge — HA discovery payload contents (mutation coverage)', () => {
  const ID = 'pod-test'
  const AVAIL = `sleepypod/${ID}/availability`
  const DEVICE = { identifiers: [ID], name: `Sleepypod ${ID}`, manufacturer: 'Sleepypod', model: 'Pod' }

  function sensorCfg(o: { name: string, unique_id: string, state_topic: string, value_template: string, unit?: string, device_class?: string }) {
    const cfg: Record<string, unknown> = {
      name: o.name,
      unique_id: o.unique_id,
      availability_topic: AVAIL,
      payload_available: 'online',
      payload_not_available: 'offline',
      state_topic: o.state_topic,
      value_template: o.value_template,
      state_class: 'measurement',
      device: DEVICE,
    }
    if (o.unit) cfg.unit_of_measurement = o.unit
    if (o.device_class) cfg.device_class = o.device_class
    return cfg
  }

  function binaryCfg(o: { name: string, unique_id: string, state_topic: string }) {
    return {
      name: o.name,
      unique_id: o.unique_id,
      availability_topic: AVAIL,
      payload_available: 'online',
      payload_not_available: 'offline',
      state_topic: o.state_topic,
      payload_on: 'on',
      payload_off: 'off',
      device_class: 'problem',
      device: DEVICE,
    }
  }

  function climateCfg(side: 'left' | 'right') {
    const Side = side === 'left' ? 'Left' : 'Right'
    const climateTopic = `sleepypod/${ID}/state/${side}/climate`
    return {
      name: `${Side} side`,
      unique_id: `${ID}_${side}_climate`,
      availability_topic: AVAIL,
      payload_available: 'online',
      payload_not_available: 'offline',
      current_temperature_topic: climateTopic,
      current_temperature_template: '{{ value_json.currentTemperature }}',
      temperature_state_topic: climateTopic,
      temperature_state_template: '{{ value_json.targetTemperature }}',
      mode_state_topic: climateTopic,
      mode_state_template: '{{ value_json.mode }}',
      temperature_command_topic: `sleepypod/${ID}/cmd/set-temperature`,
      temperature_command_template: `{ "side": "${side}", "temperature": {{ value | int }} }`,
      mode_command_topic: `sleepypod/${ID}/cmd/set-power`,
      mode_command_template: `{ "side": "${side}", "powered": {{ "true" if value == "heat" else "false" }} }`,
      modes: ['off', 'heat'],
      min_temp: 55,
      max_temp: 110,
      temp_step: 1,
      temperature_unit: 'F',
      device: DEVICE,
    }
  }

  it('publishes the full HA discovery config set with exact payloads', async () => {
    process.env.MQTT_DEVICE_ID = ID
    const fake = await startBridgeWithFake({ config: { haDiscovery: true, topicPrefix: 'sleepypod' } })
    fake.connected = true
    fake.emit('connect')
    await new Promise(r => setTimeout(r, 0))

    const got: Record<string, unknown> = {}
    for (const [t, payload] of fake.publish.mock.calls as [string, string][]) {
      if (typeof t === 'string' && t.startsWith('homeassistant/')) got[t] = JSON.parse(payload)
    }

    const expected: Record<string, unknown> = {
      [`homeassistant/climate/${ID}/left/config`]: climateCfg('left'),
      [`homeassistant/climate/${ID}/right/config`]: climateCfg('right'),
      [`homeassistant/sensor/${ID}/water_level/config`]: sensorCfg({
        name: 'Water level',
        unique_id: `${ID}_water_level`,
        state_topic: `sleepypod/${ID}/state/water-level`,
        value_template: '{{ value_json.level }}',
      }),
      [`homeassistant/sensor/${ID}/ambient_temperature/config`]: sensorCfg({
        name: 'Ambient temperature',
        unique_id: `${ID}_ambient_temperature`,
        state_topic: `sleepypod/${ID}/state/environment/ambient`,
        value_template: '{{ value_json.temperature }}',
        unit: '°C',
        device_class: 'temperature',
      }),
      [`homeassistant/sensor/${ID}/ambient_humidity/config`]: sensorCfg({
        name: 'Ambient humidity',
        unique_id: `${ID}_ambient_humidity`,
        state_topic: `sleepypod/${ID}/state/environment/ambient`,
        value_template: '{{ value_json.humidity }}',
        unit: '%',
        device_class: 'humidity',
      }),
    }

    for (const side of ['left', 'right'] as const) {
      const Side = side === 'left' ? 'Left' : 'Right'
      expected[`homeassistant/sensor/${ID}/pump_${side}_rpm/config`] = sensorCfg({
        name: `${Side} pump RPM`,
        unique_id: `${ID}_pump_${side}_rpm`,
        state_topic: `sleepypod/${ID}/pump/${side}/rpm`,
        value_template: '{{ value_json.rpm }}',
        unit: 'rpm',
      })
      expected[`homeassistant/sensor/${ID}/pump_${side}_loop_temp/config`] = sensorCfg({
        name: `${Side} pump loop temp`,
        unique_id: `${ID}_pump_${side}_loop_temp`,
        state_topic: `sleepypod/${ID}/pump/${side}/loop_temp_c`,
        value_template: '{{ value_json.temperature }}',
        unit: '°C',
        device_class: 'temperature',
      })
      expected[`homeassistant/binary_sensor/${ID}/pump_${side}_stall/config`] = binaryCfg({
        name: `${Side} pump stall`,
        unique_id: `${ID}_pump_${side}_stall`,
        state_topic: `sleepypod/${ID}/pump/${side}/stall`,
      })
      expected[`homeassistant/binary_sensor/${ID}/pump_${side}_clog/config`] = binaryCfg({
        name: `${Side} pump clog detected`,
        unique_id: `${ID}_pump_${side}_clog`,
        state_topic: `sleepypod/${ID}/pump/${side}/clog_detected`,
      })
      expected[`homeassistant/sensor/${ID}/${side}_heart_rate/config`] = sensorCfg({
        name: `${Side} heart rate`,
        unique_id: `${ID}_${side}_heart_rate`,
        state_topic: `sleepypod/${ID}/state/biometrics/${side}`,
        value_template: '{{ value_json.heartRate }}',
        unit: 'bpm',
      })
      expected[`homeassistant/sensor/${ID}/${side}_breathing_rate/config`] = sensorCfg({
        name: `${Side} breathing rate`,
        unique_id: `${ID}_${side}_breathing_rate`,
        state_topic: `sleepypod/${ID}/state/biometrics/${side}`,
        value_template: '{{ value_json.breathingRate }}',
        unit: 'br/min',
      })
      expected[`homeassistant/sensor/${ID}/${side}_hrv/config`] = sensorCfg({
        name: `${Side} HRV`,
        unique_id: `${ID}_${side}_hrv`,
        state_topic: `sleepypod/${ID}/state/biometrics/${side}`,
        value_template: '{{ value_json.hrv }}',
        unit: 'ms',
      })
      const alarmTopic = `sleepypod/${ID}/state/${side}/alarm`
      expected[`homeassistant/sensor/${ID}/${side}_next_alarm/config`] = {
        name: `${Side} next alarm`,
        unique_id: `${ID}_${side}_next_alarm`,
        availability_topic: AVAIL,
        payload_available: 'online',
        payload_not_available: 'offline',
        state_topic: alarmTopic,
        value_template: '{{ value_json.nextAlarm if value_json.nextAlarm else \'None\' }}',
        json_attributes_topic: alarmTopic,
        device_class: 'timestamp',
        icon: 'mdi:alarm',
        device: DEVICE,
      }
      expected[`homeassistant/binary_sensor/${ID}/${side}_alarm_ringing/config`] = {
        name: `${Side} alarm ringing`,
        unique_id: `${ID}_${side}_alarm_ringing`,
        availability_topic: AVAIL,
        payload_available: 'online',
        payload_not_available: 'offline',
        state_topic: alarmTopic,
        value_template: '{{ \'on\' if value_json.ringing else \'off\' }}',
        payload_on: 'on',
        payload_off: 'off',
        icon: 'mdi:alarm-light',
        device: DEVICE,
      }
      expected[`homeassistant/button/${ID}/${side}_snooze_alarm/config`] = {
        name: `${Side} snooze alarm`,
        unique_id: `${ID}_${side}_snooze_alarm`,
        availability_topic: AVAIL,
        payload_available: 'online',
        payload_not_available: 'offline',
        command_topic: `sleepypod/${ID}/cmd/snooze-alarm`,
        payload_press: JSON.stringify({ side }),
        icon: 'mdi:alarm-snooze',
        device: DEVICE,
      }
      expected[`homeassistant/button/${ID}/${side}_stop_alarm/config`] = {
        name: `${Side} stop alarm`,
        unique_id: `${ID}_${side}_stop_alarm`,
        availability_topic: AVAIL,
        payload_available: 'online',
        payload_not_available: 'offline',
        command_topic: `sleepypod/${ID}/cmd/clear-alarm`,
        payload_press: JSON.stringify({ side }),
        icon: 'mdi:alarm-off',
        device: DEVICE,
      }
    }

    // The #960 entities have their own exact assertions in the last describe block.
    const later = /\/((left|right)_(away_mode|presence)|priming|prime|prime_daily|prime_daily_time|reboot_daily|reboot_daily_time|reboot|version|firmware)\/config$/
    expect(Object.keys(got).filter(t => later.test(t))).toHaveLength(13)
    expect(Object.fromEntries(Object.entries(got).filter(([t]) => !later.test(t)))).toEqual(expected)
    await shutdownMqttBridge()
  })
})

describe('mqttBridge — publishState payload contents (mutation coverage)', () => {
  const ID = 'pod-test'

  function setupData() {
    dacMock.getDacMonitorIfRunning.mockReturnValue({
      getLastStatus: () => ({
        leftSide: { temp: 80 },
        rightSide: { temp: 82 },
        waterLevel: 'ok',
        isPriming: false,
        podVersion: '1.2.3',
      }),
    })
    dbMock.state.deviceStateRows = [
      { side: 'left', currentTemperature: 70, targetTemperature: 72, isPowered: true, isAlarmVibrating: false, waterLevel: 'ok', lastUpdated: new Date('2026-01-01T00:00:00Z') },
      { side: 'right', currentTemperature: 68, targetTemperature: 66, isPowered: false, isAlarmVibrating: true, waterLevel: 'low', lastUpdated: new Date('2026-01-02T00:00:00Z') },
    ]
    dbMock.state.biometricsRow = { side: 'left', timestamp: new Date('2026-04-04T00:00:00Z'), heartRate: 60, hrv: 50, breathingRate: 14 }
    dbMock.state.bedTempRow = { timestamp: new Date('2026-03-03T00:00:00Z'), ambientTemp: 2000, humidity: 5000, leftPumpRpm: 1800, rightPumpRpm: 1900, leftFlowrateCd: 2050, rightFlowrateCd: 2150 }
  }

  async function capture(): Promise<{ fake: FakeClient, map: Record<string, string> }> {
    process.env.MQTT_DEVICE_ID = ID
    setupData()
    const fake = await startBridgeWithFake({ config: { haDiscovery: false, topicPrefix: 'sleepypod' } })
    fake.connected = true
    fake.emit('connect')
    await new Promise(r => setTimeout(r, 0))
    await new Promise(r => setTimeout(r, 0))
    const map: Record<string, string> = {}
    for (const [t, payload] of fake.publish.mock.calls as [string, string][]) {
      if (typeof t === 'string') map[t] = payload
    }
    return { fake, map }
  }

  it('device-status mirrors the DAC monitor status fields', async () => {
    const { map } = await capture()
    const payload = JSON.parse(map[`sleepypod/${ID}/state/device-status`])
    expect(payload).toMatchObject({
      leftSide: { temp: 80 },
      rightSide: { temp: 82 },
      waterLevel: 'ok',
      isPriming: false,
      podVersion: '1.2.3',
    })
    expect(typeof payload.ts).toBe('number')
    await shutdownMqttBridge()
  })

  it('per-side alarm payload carries the ringing state, and no alarm when none is set', async () => {
    const { map } = await capture()
    for (const [side, ringing] of [['left', false], ['right', true]] as const) {
      expect(JSON.parse(map[`sleepypod/${ID}/state/${side}/alarm`])).toEqual({
        ts: expect.any(Number),
        nextAlarm: null,
        time: null,
        day: null,
        wakeWindowMinutes: 0,
        wakeWindowStart: null,
        ringing,
        snoozedUntil: null,
      })
    }
    await shutdownMqttBridge()
  })

  it('per-side alarm payload carries the next enabled alarm and its wake window', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    // Friday 2026-01-02 12:00 UTC; the device timezone falls back to Los Angeles (UTC-8).
    vi.setSystemTime(new Date('2026-01-02T12:00:00Z'))
    try {
      dbMock.state.tableRows.set(alarmSchedules, [
        { id: 1, side: 'left', dayOfWeek: 'saturday', time: '07:30', wakeWindow: 20, enabled: true },
        { id: 2, side: 'left', dayOfWeek: 'friday', time: '06:00', wakeWindow: 0, enabled: false },
        { id: 3, side: 'right', dayOfWeek: 'saturday', time: '06:00', wakeWindow: 0, enabled: false },
      ])
      const { map } = await capture()
      expect(JSON.parse(map[`sleepypod/${ID}/state/left/alarm`])).toEqual({
        ts: new Date('2026-01-02T12:00:00Z').getTime(),
        nextAlarm: '2026-01-03T15:30:00.000Z',
        time: '07:30',
        day: 'saturday',
        wakeWindowMinutes: 20,
        wakeWindowStart: '2026-01-03T15:10:00.000Z',
        ringing: false,
        snoozedUntil: null,
      })
      expect(JSON.parse(map[`sleepypod/${ID}/state/right/alarm`]).nextAlarm).toBeNull()
    }
    finally {
      vi.useRealTimers()
      await shutdownMqttBridge()
    }
  })

  it('retries a ringing change whose publish failed on the next status frame', async () => {
    const { fake } = await capture()
    fake.publish.mockClear()
    const original = fake.publish.getMockImplementation() as ((...args: unknown[]) => unknown) | undefined
    if (!original) throw new Error('fake client has no publish implementation')
    fake.publish.mockImplementation((t: string, payload: any, opts: any, cb?: (err?: Error | null) => void) => {
      if (t.endsWith('/state/left/alarm')) {
        cb?.(new Error('broker hiccup'))
        return fake
      }
      return original(t, payload, opts, cb)
    })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const frame = () => piezoMock.state.listener?.({ type: 'deviceStatus', leftSide: { isAlarmVibrating: true }, rightSide: { isAlarmVibrating: true } })
    const leftAlarms = async () => {
      await new Promise(r => setTimeout(r, 0))
      await new Promise(r => setTimeout(r, 0))
      return (fake.publish.mock.calls as [string][]).filter(([t]) => t === `sleepypod/${ID}/state/left/alarm`).length
    }

    frame()
    expect(await leftAlarms()).toBe(1)
    // The failed publish is retried by the next frame, not dropped.
    fake.publish.mockImplementation(original)
    frame()
    expect(await leftAlarms()).toBe(2)
    // Sent now: further frames don't republish.
    frame()
    expect(await leftAlarms()).toBe(2)
    warn.mockRestore()
    await shutdownMqttBridge()
  })

  it('publishes the alarm topic as soon as a side starts or stops ringing', async () => {
    const { fake } = await capture()
    const alarmPublishes = async () => {
      await new Promise(r => setTimeout(r, 0))
      await new Promise(r => setTimeout(r, 0))
      const out = (fake.publish.mock.calls as [string, string][])
        .filter(([t]) => t === `sleepypod/${ID}/state/left/alarm`)
        .map(([, payload]) => JSON.parse(payload).ringing)
      fake.publish.mockClear()
      return out
    }
    const frame = (left: boolean) => piezoMock.state.listener?.({ type: 'deviceStatus', leftSide: { isAlarmVibrating: left }, rightSide: { isAlarmVibrating: true } })
    fake.publish.mockClear()

    // Starts ringing: published at once, before the stored state catches up.
    frame(true)
    expect(await alarmPublishes()).toEqual([true])
    // Unchanged status frames don't republish it.
    frame(true)
    frame(true)
    expect(await alarmPublishes()).toEqual([])
    // Stopped (a dismissal) before the next periodic refresh.
    frame(false)
    expect(await alarmPublishes()).toEqual([false])
    await shutdownMqttBridge()
  })

  it('publishes a ringing reversal reported while the previous publish is in flight', async () => {
    const { fake } = await capture()
    fake.publish.mockClear()
    const original = fake.publish.getMockImplementation() as ((...args: unknown[]) => unknown) | undefined
    if (!original) throw new Error('fake client has no publish implementation')
    // Hold the left alarm topic's acks until released.
    const held: Array<() => void> = []
    fake.publish.mockImplementation((t: string, payload: any, opts: any, cb?: (err?: Error | null) => void) => {
      if (t.endsWith('/state/left/alarm')) {
        held.push(() => cb?.(null))
        return fake
      }
      return original(t, payload, opts, cb)
    })
    const settle = async () => {
      await new Promise(r => setTimeout(r, 0))
      await new Promise(r => setTimeout(r, 0))
    }
    const leftRinging = () => (fake.publish.mock.calls as [string, string][])
      .filter(([t]) => t === `sleepypod/${ID}/state/left/alarm`)
      .map(([, payload]) => JSON.parse(payload).ringing)
    const frame = (left: boolean) => piezoMock.state.listener?.({ type: 'deviceStatus', leftSide: { isAlarmVibrating: left } })

    frame(true)
    await settle()
    // Stopped before the start was sent.
    frame(false)
    await settle()
    expect(leftRinging()).toEqual([true])
    held.shift()?.()
    await settle()
    // The start's ack publishes the stop, so the retained topic ends not ringing.
    expect(leftRinging()).toEqual([true, false])
    held.shift()?.()
    await settle()
    // Sent and unchanged: no further publish.
    frame(false)
    await settle()
    expect(leftRinging()).toEqual([true, false])
    await shutdownMqttBridge()
  })

  it('does not republish a ringing change reverted before its publish was sent', async () => {
    const { fake } = await capture()
    fake.publish.mockClear()
    const original = fake.publish.getMockImplementation() as ((...args: unknown[]) => unknown) | undefined
    if (!original) throw new Error('fake client has no publish implementation')
    const held: Array<() => void> = []
    fake.publish.mockImplementation((t: string, payload: any, opts: any, cb?: (err?: Error | null) => void) => {
      if (t.endsWith('/state/left/alarm')) {
        held.push(() => cb?.(null))
        return fake
      }
      return original(t, payload, opts, cb)
    })
    const settle = async () => {
      await new Promise(r => setTimeout(r, 0))
      await new Promise(r => setTimeout(r, 0))
    }
    const leftAlarms = () => (fake.publish.mock.calls as [string][]).filter(([t]) => t === `sleepypod/${ID}/state/left/alarm`).length
    const frame = (left: boolean) => piezoMock.state.listener?.({ type: 'deviceStatus', leftSide: { isAlarmVibrating: left } })

    frame(true)
    await settle()
    // Stopped and started again before the first was sent: nothing new to publish.
    frame(false)
    frame(true)
    held.shift()?.()
    await settle()
    expect(leftAlarms()).toBe(1)
    await shutdownMqttBridge()
  })

  it('retries a ringing change on the next frame when reading the alarm state fails', async () => {
    const { fake } = await capture()
    fake.publish.mockClear()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const settle = async () => {
      await new Promise(r => setTimeout(r, 0))
      await new Promise(r => setTimeout(r, 0))
    }
    const leftAlarms = () => (fake.publish.mock.calls as [string][]).filter(([t]) => t === `sleepypod/${ID}/state/left/alarm`).length
    const frame = () => piezoMock.state.listener?.({ type: 'deviceStatus', leftSide: { isAlarmVibrating: true } })
    try {
      dbMock.state.throwOnSelect = true
      frame()
      await settle()
      expect(warn).toHaveBeenCalledWith('[mqtt] alarm publish failed:', 'boom')
      expect(leftAlarms()).toBe(0)
      dbMock.state.throwOnSelect = false
      frame()
      await settle()
      expect(leftAlarms()).toBe(1)
    }
    finally {
      dbMock.state.throwOnSelect = false
      warn.mockRestore()
      await shutdownMqttBridge()
    }
  })

  it('water-level carries the DAC waterLevel', async () => {
    const { map } = await capture()
    const payload = JSON.parse(map[`sleepypod/${ID}/state/water-level`])
    expect(payload.level).toBe('ok')
    await shutdownMqttBridge()
  })

  it('per-side climate payload maps isPowered → mode heat/off', async () => {
    const { map } = await capture()
    expect(JSON.parse(map[`sleepypod/${ID}/state/left/climate`])).toEqual({
      ts: new Date('2026-01-01T00:00:00Z').getTime(),
      currentTemperature: 70,
      targetTemperature: 72,
      isPowered: true,
      isAlarmVibrating: false,
      mode: 'heat',
      waterLevel: 'ok',
    })
    expect(JSON.parse(map[`sleepypod/${ID}/state/right/climate`])).toEqual({
      ts: new Date('2026-01-02T00:00:00Z').getTime(),
      currentTemperature: 68,
      targetTemperature: 66,
      isPowered: false,
      isAlarmVibrating: true,
      mode: 'off',
      waterLevel: 'low',
    })
    await shutdownMqttBridge()
  })

  it('biometrics payload carries heartRate / hrv / breathingRate', async () => {
    const { map } = await capture()
    expect(JSON.parse(map[`sleepypod/${ID}/state/biometrics/left`])).toEqual({
      ts: new Date('2026-04-04T00:00:00Z').getTime(),
      heartRate: 60,
      hrv: 50,
      breathingRate: 14,
    })
    await shutdownMqttBridge()
  })

  it('pump rpm payloads carry per-side rpm; loop_temp_c is scaled by /100', async () => {
    const { map } = await capture()
    expect(JSON.parse(map[`sleepypod/${ID}/pump/left/rpm`])).toEqual({
      ts: new Date('2026-03-03T00:00:00Z').getTime(),
      rpm: 1800,
    })
    expect(JSON.parse(map[`sleepypod/${ID}/pump/right/rpm`])).toEqual({
      ts: new Date('2026-03-03T00:00:00Z').getTime(),
      rpm: 1900,
    })
    expect(JSON.parse(map[`sleepypod/${ID}/pump/left/loop_temp_c`]).temperature).toBeCloseTo(20.5, 2)
    expect(JSON.parse(map[`sleepypod/${ID}/pump/right/loop_temp_c`]).temperature).toBeCloseTo(21.5, 2)
    await shutdownMqttBridge()
  })

  it('pump stall + clog publish "off" when no stall notice is active', async () => {
    const { resetPumpStallNotifications } = await import('@/src/hardware/pumpStallNotification')
    resetPumpStallNotifications()
    const { map } = await capture()
    expect(map[`sleepypod/${ID}/pump/left/stall`]).toBe('off')
    expect(map[`sleepypod/${ID}/pump/right/stall`]).toBe('off')
    expect(map[`sleepypod/${ID}/pump/left/clog_detected`]).toBe('off')
    expect(map[`sleepypod/${ID}/pump/right/clog_detected`]).toBe('off')
    resetPumpStallNotifications()
    await shutdownMqttBridge()
  })
})

describe('mqttBridge — connect-option + lifecycle mutation coverage', () => {
  it('builds a clientId prefixed with the device id and an LWT offline retained will', async () => {
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.123456789)
    process.env.MQTT_DEVICE_ID = 'pod-test'
    await startBridgeWithFake({ config: { topicPrefix: 'sleepypod' } })

    const [, opts] = mqttMock.connect.mock.calls.at(-1) as unknown as [string, any]
    expect(opts.clientId).toBe('sleepypod-pod-test-1f9add37')
    expect(opts.will?.payload).toEqual(Buffer.from('offline'))
    expect(opts.will?.retain).toBe(true)

    random.mockRestore()
    await shutdownMqttBridge()
  })

  it('no-ops when already connected even with a valid enabled config', async () => {
    bridgeState.client = null
    bridgeState.runState = 'connected'
    bridgeState.resolved = null
    dbMock.state.row = { mqttEnabled: true, mqttUrl: 'mqtt://x' }
    mqttMock.state.nextClient = createFakeClient()

    await startMqttBridge()

    expect(mqttMock.connect).not.toHaveBeenCalled()

    bridgeState.runState = 'stopped'
    bridgeState.client = null
  })

  it('warns with the no-URL message when enabled but URL is missing', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    bridgeState.runState = 'stopped'
    bridgeState.client = null
    dbMock.state.row = { mqttEnabled: true, mqttUrl: null }

    await startMqttBridge()

    expect(warn).toHaveBeenCalledWith(expect.stringContaining('enabled but no URL configured'))
    warn.mockRestore()
    bridgeState.runState = 'stopped'
    bridgeState.lastError = null
  })

  it('warns with the client-error message and records lastError', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const fake = await startBridgeWithFake()
    fake.connected = true
    fake.emit('connect')

    fake.emit('error', new Error('socket gone'))

    expect(warn).toHaveBeenCalledWith('[mqtt] client error:', 'socket gone')
    expect(bridgeState.lastError).toBe('socket gone')
    warn.mockRestore()
    await shutdownMqttBridge()
  })

  it('logs the subscribe-failure message when subscribe errors', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const fake = createFakeClient()
    fake.subscribe = vi.fn((_t: string, _o: any, cb?: (err: Error | null) => void) => {
      cb?.(new Error('sub failed'))
      return fake
    }) as any
    mqttMock.state.nextClient = fake
    bridgeState.client = null
    bridgeState.runState = 'stopped'
    bridgeState.resolved = null
    dbMock.state.row = { mqttEnabled: true, mqttUrl: 'mqtt://x' }

    await startMqttBridge()
    fake.connected = true
    fake.emit('connect')

    expect(warn).toHaveBeenCalledWith('[mqtt] subscribe cmd/* failed:', 'sub failed')
    warn.mockRestore()
    await shutdownMqttBridge()
  })

  it('ends the client with force=false on shutdown', async () => {
    const fake = await startBridgeWithFake()
    fake.connected = true
    fake.emit('connect')

    await shutdownMqttBridge()

    const endCall = fake.end.mock.calls.at(-1) as unknown[] | undefined
    expect(endCall?.[0]).toBe(false)
  })
})

describe('mqttBridge — command-dispatch + error-log mutation coverage', () => {
  it('warns with the unknown-verb message for an unrecognised command', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const fake = await startBridgeWithFake()
    fake.connected = true
    fake.emit('connect')

    fake.emit('message', `sleepypod/${deviceId()}/cmd/bogus`, Buffer.from('{}'))
    await new Promise(r => setTimeout(r, 0))

    expect(warn).toHaveBeenCalledWith('[mqtt] unknown command verb: bogus')
    warn.mockRestore()
    await shutdownMqttBridge()
  })

  it('warns with the command-failed message when a handler rejects', async () => {
    deviceMock.setTemperature.mockRejectedValueOnce(new Error('zod nope'))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const fake = await startBridgeWithFake()
    fake.connected = true
    fake.emit('connect')

    fake.emit('message', `sleepypod/${deviceId()}/cmd/set-temperature`, Buffer.from('{}'))
    await new Promise(r => setTimeout(r, 0))
    await new Promise(r => setTimeout(r, 0))

    expect(warn).toHaveBeenCalledWith('[mqtt] command set-temperature failed:', 'zod nope')
    warn.mockRestore()
    await shutdownMqttBridge()
  })

  it('warns with the pump-rpm-failure message when the flow query throws', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    dbMock.state.throwOnBedTemp = true

    const fake = await startBridgeWithFake({ config: { haDiscovery: false } })
    fake.connected = true
    fake.emit('connect')
    await new Promise(r => setTimeout(r, 0))
    await new Promise(r => setTimeout(r, 0))

    const matched = (warn.mock.calls as unknown[][]).some(args =>
      String(args[0] ?? '').includes('[mqtt] pump rpm publish failed')
      && String(args[1] ?? '').includes('bed_temp boom'),
    )
    expect(matched).toBe(true)
    warn.mockRestore()
    await shutdownMqttBridge()
  })
})

describe('mqttBridge — testConnection TLS option matrix (mutation coverage)', () => {
  it('omits rejectUnauthorized when tlsEnabled but MQTT_TLS_INSECURE is unset', async () => {
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.123456789)
    const fake = createFakeClient()
    mqttMock.state.nextClient = fake

    const promise = testConnection({ url: 'mqtts://x', tlsEnabled: true })
    await new Promise(r => setTimeout(r, 0))
    fake.emit('connect')
    await promise

    const [, opts] = mqttMock.connect.mock.calls.at(-1) as unknown as [string, any]
    expect(opts.rejectUnauthorized).toBeUndefined()
    expect(opts.clientId).toBe('sleepypod-test-1f9add37')
    random.mockRestore()
  })

  it('omits rejectUnauthorized when MQTT_TLS_INSECURE is set but tlsEnabled is false', async () => {
    process.env.MQTT_TLS_INSECURE = 'true'
    const fake = createFakeClient()
    mqttMock.state.nextClient = fake

    const promise = testConnection({ url: 'mqtt://x', tlsEnabled: false })
    await new Promise(r => setTimeout(r, 0))
    fake.emit('connect')
    await promise

    const [, opts] = mqttMock.connect.mock.calls.at(-1) as unknown as [string, any]
    expect(opts.rejectUnauthorized).toBeUndefined()
  })

  it('resolves with connect timeout only after the 5500ms fallback expires', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const fake = createFakeClient()
      mqttMock.state.nextClient = fake

      let result: Awaited<ReturnType<typeof testConnection>> | undefined
      const promise = testConnection({ url: 'mqtt://slow' }).then((r) => {
        result = r
      })

      await vi.advanceTimersByTimeAsync(5_499)
      expect(result).toBeUndefined()
      expect(fake.end).not.toHaveBeenCalled()

      await vi.advanceTimersByTimeAsync(1)
      await promise

      expect(result).toEqual({ ok: false, error: 'connect timeout' })
      expect(fake.end).toHaveBeenCalledWith(true)
    }
    finally {
      vi.useRealTimers()
    }
  })
})

describe('mqttBridge — per-side entities named after the side', () => {
  const ID = 'pod-test'
  const PER_SIDE = ['side', 'heart rate', 'breathing rate', 'HRV', 'next alarm', 'alarm ringing', 'snooze alarm', 'stop alarm', 'away mode', 'presence']
  const PUMP = ['pump RPM', 'pump loop temp', 'pump stall', 'pump clog detected']
  const side = (name: unknown, which: 'left' | 'right' = 'left') => ({ side: which, name, awayMode: false, awayStart: null, awayReturn: null })

  async function connect(haDiscovery = true): Promise<FakeClient> {
    process.env.MQTT_DEVICE_ID = ID
    const fake = await startBridgeWithFake({ config: { haDiscovery, topicPrefix: 'sleepypod' } })
    fake.connected = true
    fake.emit('connect')
    return fake
  }

  function discovery(fake: FakeClient): Map<string, Record<string, unknown>> {
    const configs = new Map<string, Record<string, unknown>>()
    for (const [t, payload] of fake.publish.mock.calls as [string, string][]) {
      if (t.startsWith('homeassistant/')) configs.set(t, JSON.parse(payload))
    }
    return configs
  }

  const names = (configs: Map<string, Record<string, unknown>>) => [...configs.values()].map(c => c.name as string)

  /** Settle the connect-time publishState, then forget what it published. */
  async function settle(fake: FakeClient): Promise<void> {
    await vi.waitFor(() => expect(fake.publish.mock.calls.some(([t]) => t === `sleepypod/${ID}/pump/right/clog_detected`)).toBe(true))
    fake.publish.mockClear()
  }

  it('names every per-side entity after its side, and leaves the pump and device entities alone', async () => {
    const plain = names(discovery(await connect()))
    await shutdownMqttBridge()
    dbMock.state.tableRows.set(sideSettings, [side('Jon'), side('Heidi', 'right')])
    const named = names(discovery(await connect()))
    await shutdownMqttBridge()

    const perSide = (label: string) => PER_SIDE.map(noun => `${label} ${noun}`)
    const pump = ['Left', 'Right'].flatMap(label => PUMP.map(noun => `${label} ${noun}`))
    expect(plain).toEqual(expect.arrayContaining([...perSide('Left'), ...perSide('Right'), ...pump]))
    expect(named).toEqual(expect.arrayContaining([...perSide('Jon'), ...perSide('Heidi'), ...pump]))
    expect(named.filter(n => /^(Left|Right) /.test(n)).sort()).toEqual([...pump].sort())
    expect(named.filter(n => !/^(Jon|Heidi) /.test(n))).toEqual(plain.filter(n => !perSide('Left').includes(n) && !perSide('Right').includes(n)))
  })

  it('keeps unique ids, topics and payloads the same whatever the sides are named', async () => {
    const plain = discovery(await connect())
    await shutdownMqttBridge()
    dbMock.state.tableRows.set(sideSettings, [side('Jon'), side('Heidi', 'right')])
    const named = discovery(await connect())
    await shutdownMqttBridge()

    const unnamed = (configs: Map<string, Record<string, unknown>>) => [...configs].map(([t, cfg]) => [t, { ...cfg, name: undefined }])
    expect(unnamed(named)).toEqual(unnamed(plain))
    expect(JSON.stringify(unnamed(named))).not.toMatch(/jon|heidi/i)
    expect(named.get(`homeassistant/binary_sensor/${ID}/left_presence/config`)).toMatchObject({
      name: 'Jon presence',
      unique_id: `${ID}_left_presence`,
      state_topic: `sleepypod/${ID}/state/left/presence`,
    })
    expect(named.get(`homeassistant/switch/${ID}/right_away_mode/config`)).toMatchObject({
      name: 'Heidi away mode',
      unique_id: `${ID}_right_away_mode`,
      payload_on: '{"side":"right","awayMode":true}',
    })
  })

  it.each([
    ['no rows', [], { left: 'Left', right: 'Right' }],
    ['a missing, empty or blank name', [side(null), side('   ', 'right')], { left: 'Left', right: 'Right' }],
    ['an empty name on one side only', [side(''), side('Heidi', 'right')], { left: 'Left', right: 'Heidi' }],
    ['a name with spaces around it', [side('  Jon '), side('Heidi', 'right')], { left: 'Jon', right: 'Heidi' }],
    ['the same name on both sides', [side('Sam'), side(' sam ', 'right')], { left: 'Left', right: 'Right' }],
    ['one side named after the other\'s default', [side('Right')], { left: 'Left', right: 'Right' }],
    ['the default names', [side('Left'), side('Right', 'right')], { left: 'Left', right: 'Right' }],
  ])('resolves the labels for %s', (_case, rows, expected) => {
    expect(resolveSideLabels(rows as never)).toEqual(expected)
  })

  it('falls back to Left / Right when the names cannot be read at start', async () => {
    dbMock.state.tableRows.set(sideSettings, [side('Jon'), side('Heidi', 'right')])
    await connect()
    await shutdownMqttBridge()
    dbMock.state.throwOnDeviceState = true
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const configs = discovery(await connect())

    expect(configs.get(`homeassistant/climate/${ID}/left/config`)?.name).toBe('Left side')
    expect(configs.get(`homeassistant/climate/${ID}/right/config`)?.name).toBe('Right side')
    await shutdownMqttBridge()
    warn.mockRestore()
  })

  it('republishes discovery on the next periodic publish after a side is renamed, and only then', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] })
    try {
      dbMock.state.tableRows.set(sideSettings, [side('Jon'), side('Heidi', 'right')])
      const fake = await connect()
      await vi.advanceTimersByTimeAsync(0)
      const first = discovery(fake)
      expect((fake.publish.mock.calls as [string][]).filter(([t]) => t.startsWith('homeassistant/'))).toHaveLength(first.size)

      fake.publish.mockClear()
      await vi.advanceTimersByTimeAsync(30_000)
      expect(fake.publish).toHaveBeenCalled()
      expect(discovery(fake).size).toBe(0)

      dbMock.state.tableRows.set(sideSettings, [side('Jonathan'), side('Heidi', 'right')])
      fake.publish.mockClear()
      await vi.advanceTimersByTimeAsync(30_000)
      const renamed = discovery(fake)
      expect([...renamed.keys()]).toEqual([...first.keys()])
      expect(renamed.get(`homeassistant/sensor/${ID}/left_heart_rate/config`)?.name).toBe('Jonathan heart rate')
      expect(renamed.get(`homeassistant/sensor/${ID}/right_heart_rate/config`)?.name).toBe('Heidi heart rate')
      for (const call of fake.publish.mock.calls as [string, string, unknown][]) {
        if (call[0].startsWith('homeassistant/')) expect(call[2]).toEqual({ qos: 0, retain: true })
      }

      fake.publish.mockClear()
      await vi.advanceTimersByTimeAsync(30_000)
      expect(fake.publish).toHaveBeenCalled()
      expect(discovery(fake).size).toBe(0)
      await shutdownMqttBridge()
    }
    finally {
      vi.useRealTimers()
    }
  })

  it('retries a rename whose discovery publish failed, then stops once it is sent', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      dbMock.state.tableRows.set(sideSettings, [side('Jon'), side('Heidi', 'right')])
      const fake = await connect()
      await vi.advanceTimersByTimeAsync(0)
      const failing = `homeassistant/binary_sensor/${ID}/left_presence/config`
      let busy = true
      fake.publish.mockImplementation((t: string, _payload: any, _opts: any, cb?: (err?: Error | null) => void) => {
        cb?.(busy && t === failing ? new Error('broker busy') : null)
        return fake
      })

      dbMock.state.tableRows.set(sideSettings, [side('Jonathan'), side('Heidi', 'right')])
      fake.publish.mockClear()
      await vi.advanceTimersByTimeAsync(30_000)
      expect(discovery(fake).get(failing)?.name).toBe('Jonathan presence')
      expect(bridgeState.discoveryStale).toBe(true)

      busy = false
      fake.publish.mockClear()
      await vi.advanceTimersByTimeAsync(30_000)
      expect(discovery(fake).get(failing)?.name).toBe('Jonathan presence')
      expect(bridgeState.discoveryStale).toBe(false)

      fake.publish.mockClear()
      await vi.advanceTimersByTimeAsync(30_000)
      expect(fake.publish).toHaveBeenCalled()
      expect(discovery(fake).size).toBe(0)
      await shutdownMqttBridge()
    }
    finally {
      warn.mockRestore()
      vi.useRealTimers()
    }
  })

  it('goes back to Left / Right when a rename makes both sides the same', async () => {
    dbMock.state.tableRows.set(sideSettings, [side('Jon'), side('Heidi', 'right')])
    const fake = await connect()
    await settle(fake)
    dbMock.state.tableRows.set(sideSettings, [side('Jon'), side('JON', 'right')])

    fake.emit('message', `sleepypod/${ID}/cmd/set-away-mode`, Buffer.from('{"side":"right","awayMode":false}'))

    await vi.waitFor(() => expect(discovery(fake).get(`homeassistant/sensor/${ID}/version/config`)).toBeDefined())
    expect(discovery(fake).get(`homeassistant/climate/${ID}/left/config`)?.name).toBe('Left side')
    expect(discovery(fake).get(`homeassistant/climate/${ID}/right/config`)?.name).toBe('Right side')
    await shutdownMqttBridge()
  })

  it('publishes no discovery on a rename when discovery is off', async () => {
    const fake = await connect(false)
    await settle(fake)
    dbMock.state.tableRows.set(sideSettings, [side('Jon'), side('Heidi', 'right')])

    fake.emit('message', `sleepypod/${ID}/cmd/set-away-mode`, Buffer.from('{"side":"left","awayMode":false}'))

    await vi.waitFor(() => expect(fake.publish.mock.calls.some(([t]) => t === `sleepypod/${ID}/state/left/away`)).toBe(true))
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(discovery(fake).size).toBe(0)
    await shutdownMqttBridge()
  })
})

describe('mqttBridge — away, presence, priming, daily prime / reboot and version (#960)', () => {
  const ID = 'pod-test'
  const AVAIL = `sleepypod/${ID}/availability`
  const DEVICE = { identifiers: [ID], name: `Sleepypod ${ID}`, manufacturer: 'Sleepypod', model: 'Pod' }
  const BASE = { availability_topic: AVAIL, payload_available: 'online', payload_not_available: 'offline', device: DEVICE }

  async function connect(haDiscovery: boolean): Promise<FakeClient> {
    process.env.MQTT_DEVICE_ID = ID
    const fake = await startBridgeWithFake({ config: { haDiscovery, topicPrefix: 'sleepypod' } })
    fake.connected = true
    fake.emit('connect')
    return fake
  }

  function published(fake: FakeClient, t: string): any[] {
    return (fake.publish.mock.calls as [string, string][]).filter(([topic]) => topic === t).map(([, payload]) => JSON.parse(payload))
  }

  /** Settle the connect-time publishState, then forget what it published. */
  async function settle(fake: FakeClient): Promise<void> {
    await vi.waitFor(() => expect(fake.publish.mock.calls.some(([t]) => t === `sleepypod/${ID}/pump/right/clog_detected`)).toBe(true))
    fake.publish.mockClear()
  }

  describe('discovery', () => {
    let configs: Map<string, Record<string, unknown>>

    beforeEach(async () => {
      const fake = await connect(true)
      configs = new Map()
      for (const [t, payload] of fake.publish.mock.calls as [string, string][]) {
        if (t.startsWith('homeassistant/')) configs.set(t, JSON.parse(payload))
      }
      await shutdownMqttBridge()
    })

    it.each([['left', 'Left'], ['right', 'Right']] as const)('publishes the %s away-mode switch', (side, label) => {
      expect(configs.get(`homeassistant/switch/${ID}/${side}_away_mode/config`)).toEqual({
        ...BASE,
        name: `${label} away mode`,
        unique_id: `${ID}_${side}_away_mode`,
        state_topic: `sleepypod/${ID}/state/${side}/away`,
        value_template: '{{ \'ON\' if value_json.awayMode else \'OFF\' }}',
        state_on: 'ON',
        state_off: 'OFF',
        command_topic: `sleepypod/${ID}/cmd/set-away-mode`,
        payload_on: JSON.stringify({ side, awayMode: true }),
        payload_off: JSON.stringify({ side, awayMode: false }),
        json_attributes_topic: `sleepypod/${ID}/state/${side}/away`,
        icon: 'mdi:bag-suitcase',
      })
    })

    it.each([['left', 'Left'], ['right', 'Right']] as const)('publishes the %s presence binary sensor', (side, label) => {
      // Its own availability on top of the bridge's: unavailable, not "off",
      // while occupancy can't be sensed and nothing moved.
      expect(configs.get(`homeassistant/binary_sensor/${ID}/${side}_presence/config`)).toEqual({
        device: DEVICE,
        availability: [
          { topic: AVAIL, payload_available: 'online', payload_not_available: 'offline' },
          {
            topic: `sleepypod/${ID}/state/${side}/presence`,
            value_template: '{{ \'online\' if value_json.available or value_json.occupied else \'offline\' }}',
            payload_available: 'online',
            payload_not_available: 'offline',
          },
        ],
        availability_mode: 'all',
        name: `${label} presence`,
        unique_id: `${ID}_${side}_presence`,
        state_topic: `sleepypod/${ID}/state/${side}/presence`,
        value_template: '{{ \'on\' if value_json.occupied else \'off\' }}',
        payload_on: 'on',
        payload_off: 'off',
        json_attributes_topic: `sleepypod/${ID}/state/${side}/presence`,
        device_class: 'occupancy',
      })
    })

    it('publishes the priming binary sensor and the prime button', () => {
      expect(configs.get(`homeassistant/binary_sensor/${ID}/priming/config`)).toEqual({
        ...BASE,
        name: 'Priming',
        unique_id: `${ID}_priming`,
        state_topic: `sleepypod/${ID}/state/device-status`,
        value_template: '{{ \'on\' if value_json.isPriming else \'off\' }}',
        payload_on: 'on',
        payload_off: 'off',
        device_class: 'running',
      })
      expect(configs.get(`homeassistant/button/${ID}/prime/config`)).toEqual({
        ...BASE,
        name: 'Prime',
        unique_id: `${ID}_prime`,
        command_topic: `sleepypod/${ID}/cmd/start-priming`,
        payload_press: '{}',
        icon: 'mdi:water-sync',
      })
    })

    it('publishes the daily prime switch and its HH:mm time text', () => {
      expect(configs.get(`homeassistant/switch/${ID}/prime_daily/config`)).toEqual({
        ...BASE,
        name: 'Prime daily',
        unique_id: `${ID}_prime_daily`,
        state_topic: `sleepypod/${ID}/state/maintenance`,
        value_template: '{{ \'ON\' if value_json.primePodDaily else \'OFF\' }}',
        state_on: 'ON',
        state_off: 'OFF',
        command_topic: `sleepypod/${ID}/cmd/set-daily-prime`,
        payload_on: '{"primePodDaily":true}',
        payload_off: '{"primePodDaily":false}',
        icon: 'mdi:water-sync',
        entity_category: 'config',
      })
      const time = configs.get(`homeassistant/text/${ID}/prime_daily_time/config`)
      expect(time).toEqual({
        ...BASE,
        name: 'Prime daily time',
        unique_id: `${ID}_prime_daily_time`,
        state_topic: `sleepypod/${ID}/state/maintenance`,
        value_template: '{{ value_json.primePodTime }}',
        command_topic: `sleepypod/${ID}/cmd/set-daily-prime`,
        command_template: '{ "primePodTime": "{{ value }}" }',
        pattern: '^([01]\\d|2[0-3]):[0-5]\\d$',
        icon: 'mdi:clock-outline',
        entity_category: 'config',
      })
      const pattern = new RegExp(time?.pattern as string)
      expect(pattern.test('14:00')).toBe(true)
      expect(pattern.test('24:00')).toBe(false)
      expect(pattern.test('7:05')).toBe(false)
    })

    it('publishes the daily reboot switch', () => {
      expect(configs.get(`homeassistant/switch/${ID}/reboot_daily/config`)).toEqual({
        ...BASE,
        name: 'Reboot daily',
        unique_id: `${ID}_reboot_daily`,
        state_topic: `sleepypod/${ID}/state/maintenance`,
        value_template: '{{ \'ON\' if value_json.rebootDaily else \'OFF\' }}',
        state_on: 'ON',
        state_off: 'OFF',
        command_topic: `sleepypod/${ID}/cmd/set-daily-reboot`,
        payload_on: '{"rebootDaily":true}',
        payload_off: '{"rebootDaily":false}',
        json_attributes_topic: `sleepypod/${ID}/state/maintenance`,
        icon: 'mdi:restart',
        entity_category: 'config',
      })
    })

    it('publishes the daily reboot time as a text box that only takes HH:mm', () => {
      const time = configs.get(`homeassistant/text/${ID}/reboot_daily_time/config`)
      expect(time).toEqual({
        ...BASE,
        name: 'Reboot daily time',
        unique_id: `${ID}_reboot_daily_time`,
        state_topic: `sleepypod/${ID}/state/maintenance`,
        value_template: '{{ value_json.rebootTime }}',
        command_topic: `sleepypod/${ID}/cmd/set-daily-reboot`,
        command_template: '{ "rebootTime": "{{ value }}" }',
        pattern: '^([01]\\d|2[0-3]):[0-5]\\d$',
        icon: 'mdi:clock-outline',
        entity_category: 'config',
      })
      const pattern = new RegExp(time?.pattern as string)
      expect(pattern.test('03:00')).toBe(true)
      expect(pattern.test('25:99')).toBe(false)
      expect(pattern.test('3:00')).toBe(false)
    })

    it('publishes the version as a diagnostic sensor', () => {
      expect(configs.get(`homeassistant/sensor/${ID}/version/config`)).toEqual({
        ...BASE,
        name: 'Version',
        unique_id: `${ID}_version`,
        state_topic: `sleepypod/${ID}/state/version`,
        value_template: '{{ value_json.version if value_json.version else value_json.commitHash }}',
        json_attributes_topic: `sleepypod/${ID}/state/version`,
        icon: 'mdi:tag',
        entity_category: 'diagnostic',
      })
    })

    it('publishes the firmware version as a diagnostic sensor', () => {
      expect(configs.get(`homeassistant/sensor/${ID}/firmware/config`)).toEqual({
        ...BASE,
        name: 'Firmware',
        unique_id: `${ID}_firmware`,
        state_topic: `sleepypod/${ID}/state/firmware`,
        value_template: '{{ value_json.version if value_json.version else \'None\' }}',
        icon: 'mdi:chip',
        entity_category: 'diagnostic',
      })
    })

    it('gives only the presence sensors an availability of their own', () => {
      for (const [t, cfg] of configs) {
        const presence = /_presence\/config$/.test(t)
        expect('availability' in cfg).toBe(presence)
        expect('availability_mode' in cfg).toBe(presence)
        expect(cfg.availability_topic).toBe(presence ? undefined : AVAIL)
      }
    })

    it('publishes the reboot button', () => {
      expect(configs.get(`homeassistant/button/${ID}/reboot/config`)).toEqual({
        ...BASE,
        name: 'Reboot',
        unique_id: `${ID}_reboot`,
        command_topic: `sleepypod/${ID}/cmd/reboot`,
        payload_press: '{}',
        device_class: 'restart',
        entity_category: 'config',
      })
    })
  })

  describe('state', () => {
    it('publishes each side\'s away mode, the maintenance settings, presence and version', async () => {
      dbMock.state.tableRows.set(sideSettings, [
        { side: 'left', awayMode: true, awayStart: '2026-01-01T00:00:00.000Z', awayReturn: '2026-01-08T00:00:00.000Z' },
        { side: 'right', awayMode: false, awayStart: null, awayReturn: null },
      ])
      occupancyMock.getOccupancy.mockImplementation(side => side === 'left'
        ? { occupied: true, classification: 'person', available: true, level: { deviation: 3 } }
        : { occupied: false, classification: 'none', available: false })
      systemMock.getVersion.mockResolvedValue({ branch: 'main', commitHash: 'abc1234', commitTitle: 'title', buildDate: '2026-01-01', version: 'v3.6.2' })

      const fake = await connect(false)
      dbMock.state.row = { ...dbMock.state.row, primePodDaily: true, primePodTime: '14:00', rebootDaily: false, rebootTime: '03:00' }
      await vi.waitFor(() => expect(published(fake, `sleepypod/${ID}/state/version`)).toHaveLength(1))

      expect(published(fake, `sleepypod/${ID}/state/left/away`)).toEqual([
        { ts: expect.any(Number), awayMode: true, awayStart: '2026-01-01T00:00:00.000Z', awayReturn: '2026-01-08T00:00:00.000Z' },
      ])
      expect(published(fake, `sleepypod/${ID}/state/right/away`)).toEqual([
        { ts: expect.any(Number), awayMode: false, awayStart: null, awayReturn: null },
      ])
      expect(published(fake, `sleepypod/${ID}/state/maintenance`)).toEqual([
        { ts: expect.any(Number), primePodDaily: true, primePodTime: '14:00', rebootDaily: false, rebootTime: '03:00' },
      ])
      expect(published(fake, `sleepypod/${ID}/state/left/presence`)).toEqual([
        { ts: expect.any(Number), occupied: true, classification: 'person', available: true },
      ])
      expect(published(fake, `sleepypod/${ID}/state/right/presence`)).toEqual([
        { ts: expect.any(Number), occupied: false, classification: 'none', available: false },
      ])
      expect(published(fake, `sleepypod/${ID}/state/version`)).toEqual([
        { branch: 'main', commitHash: 'abc1234', commitTitle: 'title', buildDate: '2026-01-01', version: 'v3.6.2' },
      ])
      for (const call of fake.publish.mock.calls as [string, string, unknown][]) {
        if (/state\/(maintenance|version|(left|right)\/(away|presence))$/.test(call[0])) expect(call[2]).toEqual({ qos: 0, retain: true })
      }
      await shutdownMqttBridge()
    })

    it('publishes the firmware build hash, retained', async () => {
      firmwareMock.getFirmwareVersion.mockResolvedValue('cb31cf9d05e15197723d53491dd99d27331a0357')

      const fake = await connect(false)
      await vi.waitFor(() => expect(published(fake, `sleepypod/${ID}/state/firmware`)).toHaveLength(1))

      expect(published(fake, `sleepypod/${ID}/state/firmware`)).toEqual([{ version: 'cb31cf9d05e15197723d53491dd99d27331a0357' }])
      const call = (fake.publish.mock.calls as [string, string, unknown][]).find(([t]) => t === `sleepypod/${ID}/state/firmware`)
      expect(call?.[2]).toEqual({ qos: 0, retain: true })
      await shutdownMqttBridge()
    })

    it('publishes a retained null firmware version when the pod reports none, replacing a stale hash', async () => {
      const fake = await connect(false)
      await vi.waitFor(() => expect(published(fake, `sleepypod/${ID}/state/firmware`)).toHaveLength(1))

      expect(published(fake, `sleepypod/${ID}/state/firmware`)).toEqual([{ version: null }])
      const call = (fake.publish.mock.calls as [string, string, unknown][]).find(([t]) => t === `sleepypod/${ID}/state/firmware`)
      expect(call?.[2]).toEqual({ qos: 0, retain: true })
      await shutdownMqttBridge()
    })

    it('skips the maintenance topic when there is no device_settings row', async () => {
      const fake = await connect(false)
      dbMock.state.row = undefined
      await vi.waitFor(() => expect(published(fake, `sleepypod/${ID}/state/version`)).toHaveLength(1))
      expect(published(fake, `sleepypod/${ID}/state/maintenance`)).toEqual([])
      await shutdownMqttBridge()
    })

    it('keeps publishing the other side and the rest when one read fails', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      occupancyMock.getOccupancy.mockImplementation((side) => {
        if (side === 'left') throw new Error('no capsense')
        return { occupied: true, classification: 'light', available: true }
      })
      systemMock.getVersion.mockRejectedValue(new Error('no git-info'))

      const fake = await connect(false)
      await vi.waitFor(() => expect(warn).toHaveBeenCalledWith('[mqtt] version publish failed:', 'no git-info'))

      expect(warn).toHaveBeenCalledWith('[mqtt] presence publish (left) failed:', 'no capsense')
      expect(published(fake, `sleepypod/${ID}/state/left/presence`)).toEqual([])
      expect(published(fake, `sleepypod/${ID}/state/right/presence`)).toEqual([
        { ts: expect.any(Number), occupied: true, classification: 'light', available: true },
      ])
      expect(published(fake, `sleepypod/${ID}/state/version`)).toEqual([])
      warn.mockRestore()
      await shutdownMqttBridge()
    })
  })

  describe('commands', () => {
    it('set-away-mode updates only that side\'s away mode, then republishes it', async () => {
      const fake = await connect(false)
      await settle(fake)
      dbMock.state.tableRows.set(sideSettings, [{ side: 'right', awayMode: true, awayStart: null, awayReturn: null }])

      fake.emit('message', `sleepypod/${ID}/cmd/set-away-mode`, Buffer.from('{"side":"right","awayMode":true}'))

      await vi.waitFor(() => expect(published(fake, `sleepypod/${ID}/state/right/away`)).toEqual([
        { ts: expect.any(Number), awayMode: true, awayStart: null, awayReturn: null },
      ]))
      expect(settingsMock.updateSide).toHaveBeenCalledExactlyOnceWith({ side: 'right', awayMode: true })
      await shutdownMqttBridge()
    })

    it('set-daily-prime takes the switch, the time, or both', async () => {
      const fake = await connect(false)
      await settle(fake)
      const cmd = `sleepypod/${ID}/cmd/set-daily-prime`

      fake.emit('message', cmd, Buffer.from('{"primePodDaily":true}'))
      await vi.waitFor(() => expect(settingsMock.updateDevice).toHaveBeenLastCalledWith({ primePodDaily: true }))
      fake.emit('message', cmd, Buffer.from('{ "primePodTime": "06:30" }'))
      await vi.waitFor(() => expect(settingsMock.updateDevice).toHaveBeenLastCalledWith({ primePodTime: '06:30' }))
      fake.emit('message', cmd, Buffer.from('{"primePodDaily":false,"primePodTime":"23:59"}'))
      await vi.waitFor(() => expect(settingsMock.updateDevice).toHaveBeenLastCalledWith({ primePodDaily: false, primePodTime: '23:59' }))

      await vi.waitFor(() => expect(published(fake, `sleepypod/${ID}/state/maintenance`)).toHaveLength(3))
      await shutdownMqttBridge()
    })

    it('set-daily-reboot takes the switch, the time, or both', async () => {
      const fake = await connect(false)
      await settle(fake)
      const cmd = `sleepypod/${ID}/cmd/set-daily-reboot`

      fake.emit('message', cmd, Buffer.from('{"rebootDaily":true}'))
      await vi.waitFor(() => expect(settingsMock.updateDevice).toHaveBeenLastCalledWith({ rebootDaily: true }))
      fake.emit('message', cmd, Buffer.from('{ "rebootTime": "04:30" }'))
      await vi.waitFor(() => expect(settingsMock.updateDevice).toHaveBeenLastCalledWith({ rebootTime: '04:30' }))
      fake.emit('message', cmd, Buffer.from('{"rebootDaily":false,"rebootTime":"23:59"}'))
      await vi.waitFor(() => expect(settingsMock.updateDevice).toHaveBeenLastCalledWith({ rebootDaily: false, rebootTime: '23:59' }))

      await vi.waitFor(() => expect(published(fake, `sleepypod/${ID}/state/maintenance`)).toHaveLength(3))
      await shutdownMqttBridge()
    })

    it.each([
      ['set-away-mode', '{"side":"middle","awayMode":true}'],
      ['set-away-mode', '{"side":"left","awayMode":"true"}'],
      ['set-away-mode', '{"side":"left"}'],
      ['set-away-mode', '{"side":"left","awayMode":true,"alwaysOn":true}'],
      ['set-away-mode', 'ON'],
      ['set-daily-prime', '{}'],
      ['set-daily-prime', ''],
      ['set-daily-prime', '{"primePodDaily":1}'],
      ['set-daily-prime', '{"primePodTime":"24:00"}'],
      ['set-daily-prime', '{"primePodTime":"7:05"}'],
      ['set-daily-prime', '{"primePodDaily":true,"rebootDaily":true}'],
      ['set-daily-prime', '{"primePodDaily":true,"homekitEnabled":true}'],
      ['set-daily-reboot', '{}'],
      ['set-daily-reboot', '{"rebootDaily":"yes"}'],
      ['set-daily-reboot', ''],
      ['set-daily-reboot', '{"rebootTime":"25:99"}'],
      ['set-daily-reboot', '{"rebootTime":"4:00"}'],
      ['set-daily-reboot', '{"rebootDaily":true,"primePodDaily":true}'],
      ['set-daily-reboot', '{"rebootTime":"04:00","homekitEnabled":true}'],
      ['set-daily-reboot', '[true]'],
    ])('rejects %s %s without touching settings', async (verb, body) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const fake = await connect(false)
      await settle(fake)

      fake.emit('message', `sleepypod/${ID}/cmd/${verb}`, Buffer.from(body))

      await vi.waitFor(() => expect(warn).toHaveBeenCalledWith(`[mqtt] command ${verb} failed:`, expect.any(String)))
      expect(settingsMock.updateSide).not.toHaveBeenCalled()
      expect(settingsMock.updateDevice).not.toHaveBeenCalled()
      expect(fake.publish).not.toHaveBeenCalled()
      warn.mockRestore()
      await shutdownMqttBridge()
    })

    it('does not republish when the settings procedure rejects the change', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      settingsMock.updateDevice.mockRejectedValue(new Error('primePodTime is required when primePodDaily is enabled'))
      const fake = await connect(false)
      await settle(fake)

      fake.emit('message', `sleepypod/${ID}/cmd/set-daily-prime`, Buffer.from('{"primePodDaily":true}'))

      await vi.waitFor(() => expect(warn).toHaveBeenCalledWith('[mqtt] command set-daily-prime failed:', 'primePodTime is required when primePodDaily is enabled'))
      expect(fake.publish).not.toHaveBeenCalled()
      warn.mockRestore()
      await shutdownMqttBridge()
    })

    it.each([
      ['the button payload', '{}', undefined],
      ['a payload with extra fields', '{"side":"left"}', { retain: false }],
    ])('reboot reboots the pod on %s', async (_label, body, packet) => {
      const fake = await connect(false)
      await settle(fake)

      fake.emit('message', `sleepypod/${ID}/cmd/reboot`, Buffer.from(body), packet)

      await vi.waitFor(() => expect(systemMock.reboot).toHaveBeenCalledExactlyOnceWith({}))
      expect(settingsMock.updateDevice).not.toHaveBeenCalled()
      expect(fake.publish).not.toHaveBeenCalled()
      await shutdownMqttBridge()
    })

    it('ignores a reboot the broker redelivers as retained on (re)connect', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const fake = await connect(false)
      await settle(fake)

      fake.emit('message', `sleepypod/${ID}/cmd/reboot`, Buffer.from('{}'), { retain: true })

      await vi.waitFor(() => expect(warn).toHaveBeenCalledWith('[mqtt] ignoring reboot command redelivered as retained'))
      expect(systemMock.reboot).not.toHaveBeenCalled()
      warn.mockRestore()
      await shutdownMqttBridge()
    })

    it('ignores a reboot with an empty payload, which is how a retained message is cleared', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const fake = await connect(false)
      await settle(fake)

      fake.emit('message', `sleepypod/${ID}/cmd/reboot`, Buffer.alloc(0), { retain: false })

      await vi.waitFor(() => expect(warn).toHaveBeenCalledWith('[mqtt] ignoring reboot command with an empty payload'))
      expect(systemMock.reboot).not.toHaveBeenCalled()
      warn.mockRestore()
      await shutdownMqttBridge()
    })

    it('still runs other commands when they arrive retained', async () => {
      const fake = await connect(false)
      await settle(fake)

      fake.emit('message', `sleepypod/${ID}/cmd/start-priming`, Buffer.from('{}'), { retain: true })

      await vi.waitFor(() => expect(deviceMock.startPriming).toHaveBeenCalledWith({}))
      await shutdownMqttBridge()
    })

    it('logs a reboot the procedure refuses', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      systemMock.reboot.mockRejectedValue(new Error('Failed to trigger reboot: scheduler down'))
      const fake = await connect(false)
      await settle(fake)

      fake.emit('message', `sleepypod/${ID}/cmd/reboot`, Buffer.from('{}'))

      await vi.waitFor(() => expect(warn).toHaveBeenCalledWith('[mqtt] command reboot failed:', 'Failed to trigger reboot: scheduler down'))
      warn.mockRestore()
      await shutdownMqttBridge()
    })
  })
})
