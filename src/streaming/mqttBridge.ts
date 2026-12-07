/**
 * MQTT bridge — exposes the Pod on a user-supplied MQTT broker so Home
 * Assistant (or any generic MQTT consumer) can read state and issue
 * commands without touching the tRPC HTTP API.
 *
 * Lifecycle (managed by instrumentation.ts):
 *   1. startMqttBridge()    — resolve config, connect, publish HA discovery,
 *                             start state-mirror loop, subscribe to cmd/*
 *   2. shutdownMqttBridge() — publish offline retained, end client cleanly
 *
 * Configuration precedence per field: device_settings row > MQTT_* env > default.
 * If the resolved row leaves both NULL the field falls back to env, and finally
 * to a fixed default. Sources are surfaced via getResolvedConfig() so the
 * Settings UI can show why a value is what it is.
 *
 * Topic layout (configurable prefix; default "sleepypod"):
 *   <prefix>/<device-id>/availability                — LWT (online | offline)
 *   <prefix>/<device-id>/state/device-status         — full deviceStatus mirror
 *   <prefix>/<device-id>/state/<side>/climate        — per-side temperature/mode
 *   <prefix>/<device-id>/state/water-level           — low | ok | unknown
 *   <prefix>/<device-id>/state/biometrics/<side>     — latest HR/HRV/BR summary
 *   <prefix>/<device-id>/state/environment/ambient   — ambient temp (°C) + humidity (%)
 *   <prefix>/<device-id>/state/<side>/alarm          — next alarm (ISO time, set time, day,
 *                                                      wake window), snooze and ringing state
 *   <prefix>/<device-id>/state/<side>/away           — away mode and its scheduled window
 *   <prefix>/<device-id>/state/<side>/presence       — bed occupancy (occupied, classification)
 *   <prefix>/<device-id>/state/maintenance           — daily prime (on/off, time) and daily reboot
 *   <prefix>/<device-id>/state/version               — sleepypod build (version, branch, commit)
 *   <prefix>/<device-id>/state/firmware              — pod firmware build hash
 *   <prefix>/<device-id>/cmd/set-temperature         — JSON {side, temperature, duration?}
 *   <prefix>/<device-id>/cmd/set-power               — JSON {side, powered, temperature?}
 *   <prefix>/<device-id>/cmd/set-alarm               — JSON {side, vibrationIntensity, vibrationPattern, duration}
 *   <prefix>/<device-id>/cmd/clear-alarm             — JSON {side} (stops a ringing alarm)
 *   <prefix>/<device-id>/cmd/snooze-alarm            — JSON {side, duration?}
 *   <prefix>/<device-id>/cmd/start-priming           — JSON {} (or empty payload)
 *   <prefix>/<device-id>/cmd/set-away-mode           — JSON {side, awayMode}
 *   <prefix>/<device-id>/cmd/set-daily-prime         — JSON {primePodDaily?, primePodTime?} (HH:mm)
 *   <prefix>/<device-id>/cmd/set-daily-reboot        — JSON {rebootDaily?, rebootTime?} (HH:mm)
 *   <prefix>/<device-id>/cmd/reboot                  — JSON {} (an empty payload or a retained redelivery on connect is ignored)
 *
 * Commands route through the existing tRPC procedures via createCaller, so the
 * Zod input schemas are the single source of truth for argument validation —
 * the bridge never reimplements business logic.
 *
 * TODO: depends on the `mqtt` npm package owned by sleepypod-core-28
 * (frontend agent). The @ts-ignore on the import resolves once that lands.
 */

import os from 'node:os'
import mqtt, { type IClientOptions, type IClientPublishOptions, type MqttClient } from 'mqtt'
import { eq, desc } from 'drizzle-orm'
import { z } from 'zod'
import { db, biometricsDb } from '@/src/db'
import { alarmSchedules, deviceSettings, deviceState, sideSettings } from '@/src/db/schema'
import { bedTemp, flowReadings, vitals } from '@/src/db/biometrics-schema'
import { getPumpStallNotice } from '@/src/hardware/pumpStallNotification'
import { centiDegreesToC, centiPercentToPercent } from '@/src/lib/tempUtils'
import { onServerFrame } from './piezoStream'
import { getDacMonitorIfRunning } from '@/src/hardware/dacMonitor.instance'
import { getSnoozeStatus } from '@/src/hardware/snoozeManager'
import { nextSnoozeSeconds } from '@/src/hardware/snoozeLength'
import { getActiveAlarmConfig } from '@/src/hardware/alarmState'
import { nextAlarm } from '@/src/scheduler/nextAlarm'
import { getOccupancy } from '@/src/lib/occupancy'
import { getFirmwareVersion } from '@/src/lib/firmwareVersion'
import { sideSchema, timeStringSchema } from '@/src/server/validation-schemas'

// ---------------------------------------------------------------------------
// Configuration resolution
// ---------------------------------------------------------------------------

const DEFAULT_TOPIC_PREFIX = 'sleepypod'
const STATE_PUBLISH_INTERVAL_MS = 30_000
const RECONNECT_PERIOD_MS = 5_000
const CONNECT_TIMEOUT_MS = 10_000
const TEST_CONNECT_TIMEOUT_MS = 5_000

export type ConfigSource = 'db' | 'env' | 'default'

export interface ResolvedMqttConfig {
  enabled: boolean
  url: string | null
  username: string | null
  password: string | null
  topicPrefix: string
  haDiscovery: boolean
  tlsEnabled: boolean
  tlsInsecure: boolean
}

export interface ResolvedMqttSources {
  enabled: ConfigSource
  url: ConfigSource
  username: ConfigSource
  password: ConfigSource
  topicPrefix: ConfigSource
  haDiscovery: ConfigSource
  tlsEnabled: ConfigSource
  tlsInsecure: ConfigSource
}

function envBool(value: string | undefined): boolean | null {
  if (value === undefined) return null
  return value === '1' || value.toLowerCase() === 'true'
}

export async function resolveConfig(): Promise<{
  config: ResolvedMqttConfig
  sources: ResolvedMqttSources
}> {
  let row: typeof deviceSettings.$inferSelect | undefined
  try {
    [row] = await db.select().from(deviceSettings).limit(1)
  }
  catch (err) {
    console.warn('[mqtt] failed to read device_settings — falling back to env:', err instanceof Error ? err.message : err)
  }

  const envEnabled = envBool(process.env.MQTT_ENABLED)
  const envHaDiscovery = envBool(process.env.MQTT_HA_DISCOVERY)
  const envTls = envBool(process.env.MQTT_TLS)
  const envTlsInsecure = envBool(process.env.MQTT_TLS_INSECURE)

  const pick = <T>(dbVal: T | null | undefined, envVal: T | null, fallback: T): { value: T, source: ConfigSource } => {
    if (dbVal !== null && dbVal !== undefined) return { value: dbVal, source: 'db' }
    if (envVal !== null && envVal !== undefined) return { value: envVal, source: 'env' }
    return { value: fallback, source: 'default' }
  }

  const enabled = pick<boolean>(row?.mqttEnabled ?? null, envEnabled, false)
  const url = pick<string | null>(row?.mqttUrl ?? null, process.env.MQTT_URL ?? null, null)
  const username = pick<string | null>(row?.mqttUsername ?? null, process.env.MQTT_USERNAME ?? null, null)
  const password = pick<string | null>(row?.mqttPassword ?? null, process.env.MQTT_PASSWORD ?? null, null)
  const topicPrefix = pick<string>(row?.mqttTopicPrefix ?? null, process.env.MQTT_TOPIC_PREFIX ?? null, DEFAULT_TOPIC_PREFIX)
  const haDiscovery = pick<boolean>(row?.mqttHaDiscovery ?? null, envHaDiscovery, true)
  const tlsEnabled = pick<boolean>(row?.mqttTlsEnabled ?? null, envTls, false)
  const tlsInsecure = pick<boolean>(row?.mqttTlsInsecure ?? null, envTlsInsecure, false)

  return {
    config: {
      enabled: enabled.value,
      url: url.value,
      username: username.value,
      password: password.value,
      topicPrefix: topicPrefix.value,
      haDiscovery: haDiscovery.value,
      tlsEnabled: tlsEnabled.value,
      tlsInsecure: tlsInsecure.value,
    },
    sources: {
      enabled: enabled.source,
      url: url.source,
      username: username.source,
      password: password.source,
      topicPrefix: topicPrefix.source,
      haDiscovery: haDiscovery.source,
      tlsEnabled: tlsEnabled.source,
      tlsInsecure: tlsInsecure.source,
    },
  }
}

// ---------------------------------------------------------------------------
// Device identity
// ---------------------------------------------------------------------------

function deviceId(): string {
  const override = process.env.MQTT_DEVICE_ID
  if (override && override.trim().length > 0) return slugify(override)
  return slugify(os.hostname() || 'sleepypod')
}

function slugify(input: string): string {
  return input.toLowerCase().replace(/[^a-z0-9-_]/g, '-').replace(/^-+|-+$/g, '') || 'sleepypod'
}

// ---------------------------------------------------------------------------
// Bridge state
// ---------------------------------------------------------------------------

type SideLabels = Record<'left' | 'right', string>

const DEFAULT_SIDE_LABELS: SideLabels = { left: 'Left', right: 'Right' }

type BridgeRunState = 'stopped' | 'starting' | 'connected' | 'reconnecting' | 'errored'

interface BridgeState {
  client: MqttClient | null
  runState: BridgeRunState
  lastError: string | null
  publishTimer: ReturnType<typeof setInterval> | null
  unsubscribeFrame: (() => void) | null
  resolved: ResolvedMqttConfig | null
  messagesPublished: number
  lastPublishAt: Date | null
  /** Ringing last published (and sent) on each side's alarm topic. */
  lastRinging: Record<'left' | 'right', boolean | null>
  /** Ringing being published from a status frame right now. */
  ringingInFlight: Record<'left' | 'right', boolean | null>
  /** Ringing the latest status frame reported, published once nothing is in flight. */
  ringingWanted: Record<'left' | 'right', boolean | null>
  /** Side names the last discovery publish used for per-side entity names. */
  sideLabels: SideLabels
  /** A discovery config of the last publish wasn't sent, so it is due again. */
  discoveryStale: boolean
}

const state: BridgeState = {
  client: null,
  runState: 'stopped',
  lastError: null,
  publishTimer: null,
  unsubscribeFrame: null,
  resolved: null,
  messagesPublished: 0,
  lastPublishAt: null,
  lastRinging: { left: null, right: null },
  ringingInFlight: { left: null, right: null },
  ringingWanted: { left: null, right: null },
  sideLabels: DEFAULT_SIDE_LABELS,
  discoveryStale: false,
}

export interface BridgeStatus {
  runState: BridgeRunState
  connected: boolean
  lastError: string | null
  deviceId: string
  topicPrefix: string | null
  messagesPublished: number
  lastPublishAt: string | null
}

export function getBridgeStatus(): BridgeStatus {
  return {
    runState: state.runState,
    connected: state.client?.connected === true,
    lastError: state.lastError,
    deviceId: deviceId(),
    topicPrefix: state.resolved?.topicPrefix ?? null,
    messagesPublished: state.messagesPublished,
    lastPublishAt: state.lastPublishAt?.toISOString() ?? null,
  }
}

// ---------------------------------------------------------------------------
// Publishing helpers
// ---------------------------------------------------------------------------

const RETAINED_QOS_0: IClientPublishOptions = { qos: 0, retain: true }
const VOLATILE_QOS_0: IClientPublishOptions = { qos: 0, retain: false }

function topic(...parts: string[]): string {
  const prefix = state.resolved?.topicPrefix ?? DEFAULT_TOPIC_PREFIX
  return [prefix, deviceId(), ...parts].join('/')
}

function safePublish(t: string, payload: string | Buffer, opts: IClientPublishOptions, onDone?: (sent: boolean) => void): void {
  const c = state.client
  if (!c || !c.connected) {
    onDone?.(false)
    return
  }
  try {
    c.publish(t, payload, opts, (err?: Error | null) => {
      if (err) {
        console.warn(`[mqtt] publish ${t} failed:`, err.message)
        onDone?.(false)
        return
      }
      state.messagesPublished += 1
      state.lastPublishAt = new Date()
      onDone?.(true)
    })
  }
  catch (err) {
    console.warn(`[mqtt] publish ${t} threw:`, err instanceof Error ? err.message : err)
    onDone?.(false)
  }
}

// ---------------------------------------------------------------------------
// HA discovery
// ---------------------------------------------------------------------------

interface HaDiscoveryDevice {
  identifiers: string[]
  name: string
  manufacturer: string
  model: string
  sw_version?: string
}

function haDevice(): HaDiscoveryDevice {
  const id = deviceId()
  return {
    identifiers: [id],
    name: `Sleepypod ${id}`,
    manufacturer: 'Sleepypod',
    model: 'Pod',
  }
}

/**
 * The name each side's entities start with: the side's own name from
 * side_settings, or "Left" / "Right" when it has none. Two sides with the
 * same name both fall back, so their entities stay distinguishable.
 */
function resolveSideLabels(rows: Array<{ side: string, name?: string | null }>): SideLabels {
  const label = (side: 'left' | 'right') => rows.find(r => r.side === side)?.name?.trim() || DEFAULT_SIDE_LABELS[side]
  const labels = { left: label('left'), right: label('right') }
  return labels.left.toLowerCase() === labels.right.toLowerCase() ? DEFAULT_SIDE_LABELS : labels
}

function publishHaDiscovery(): void {
  state.discoveryStale = false
  if (!state.resolved?.haDiscovery) return
  const publishConfig = (t: string, payload: string, opts: IClientPublishOptions) => safePublish(t, payload, opts, (sent) => {
    if (!sent) state.discoveryStale = true
  })
  const id = deviceId()
  const dev = haDevice()
  const availability = topic('availability')
  const haPrefix = process.env.MQTT_HA_DISCOVERY_PREFIX || 'homeassistant'

  const climate = (side: 'left' | 'right') => ({
    name: `${state.sideLabels[side]} side`,
    unique_id: `${id}_${side}_climate`,
    availability_topic: availability,
    payload_available: 'online',
    payload_not_available: 'offline',
    current_temperature_topic: topic('state', side, 'climate'),
    current_temperature_template: '{{ value_json.currentTemperature }}',
    temperature_state_topic: topic('state', side, 'climate'),
    temperature_state_template: '{{ value_json.targetTemperature }}',
    mode_state_topic: topic('state', side, 'climate'),
    mode_state_template: '{{ value_json.mode }}',
    temperature_command_topic: topic('cmd', 'set-temperature'),
    temperature_command_template: `{ "side": "${side}", "temperature": {{ value | int }} }`,
    mode_command_topic: topic('cmd', 'set-power'),
    mode_command_template: `{ "side": "${side}", "powered": {{ "true" if value == "heat" else "false" }} }`,
    modes: ['off', 'heat'],
    min_temp: 55,
    max_temp: 110,
    temp_step: 1,
    temperature_unit: 'F',
    device: dev,
  })

  const sensor = (objectId: string, name: string, stateTopic: string, template: string, unit?: string) => {
    const cfg: Record<string, unknown> = {
      name,
      unique_id: `${id}_${objectId}`,
      availability_topic: availability,
      payload_available: 'online',
      payload_not_available: 'offline',
      state_topic: stateTopic,
      value_template: template,
      state_class: 'measurement',
      device: dev,
    }
    if (unit) cfg.unit_of_measurement = unit
    return cfg
  }

  publishConfig(
    `${haPrefix}/climate/${id}/left/config`,
    JSON.stringify(climate('left')),
    RETAINED_QOS_0,
  )
  publishConfig(
    `${haPrefix}/climate/${id}/right/config`,
    JSON.stringify(climate('right')),
    RETAINED_QOS_0,
  )
  publishConfig(
    `${haPrefix}/sensor/${id}/water_level/config`,
    JSON.stringify(sensor('water_level', 'Water level', topic('state', 'water-level'), '{{ value_json.level }}')),
    RETAINED_QOS_0,
  )

  // Ambient temperature + humidity from bed_temp. Two HA sensor entities
  // sharing one state topic so a single retained payload feeds both.
  const ambientTopic = topic('state', 'environment', 'ambient')
  const ambientTemp = sensor(
    'ambient_temperature',
    'Ambient temperature',
    ambientTopic,
    '{{ value_json.temperature }}',
    '°C',
  )
  ambientTemp.device_class = 'temperature'
  publishConfig(
    `${haPrefix}/sensor/${id}/ambient_temperature/config`,
    JSON.stringify(ambientTemp),
    RETAINED_QOS_0,
  )
  const ambientHumidity = sensor(
    'ambient_humidity',
    'Ambient humidity',
    ambientTopic,
    '{{ value_json.humidity }}',
    '%',
  )
  ambientHumidity.device_class = 'humidity'
  publishConfig(
    `${haPrefix}/sensor/${id}/ambient_humidity/config`,
    JSON.stringify(ambientHumidity),
    RETAINED_QOS_0,
  )
  // Pump topics — one set per side. RPM + loop temp as measurement sensors;
  // stall / clog as binary sensors with the `problem` device_class so HA
  // renders them as red alert tiles. These keep "Left" / "Right" whatever
  // the sides are named: a pump is a part of the pod, not a person's.
  for (const side of ['left', 'right'] as const) {
    const rpmTopic = topic('pump', side, 'rpm')
    const loopTopic = topic('pump', side, 'loop_temp_c')
    const stallTopic = topic('pump', side, 'stall')
    const clogTopic = topic('pump', side, 'clog_detected')

    const pumpRpm = sensor(
      `pump_${side}_rpm`,
      `${side === 'left' ? 'Left' : 'Right'} pump RPM`,
      rpmTopic,
      '{{ value_json.rpm }}',
      'rpm',
    )
    publishConfig(
      `${haPrefix}/sensor/${id}/pump_${side}_rpm/config`,
      JSON.stringify(pumpRpm),
      RETAINED_QOS_0,
    )
    const pumpLoop = sensor(
      `pump_${side}_loop_temp`,
      `${side === 'left' ? 'Left' : 'Right'} pump loop temp`,
      loopTopic,
      '{{ value_json.temperature }}',
      '°C',
    )
    pumpLoop.device_class = 'temperature'
    publishConfig(
      `${haPrefix}/sensor/${id}/pump_${side}_loop_temp/config`,
      JSON.stringify(pumpLoop),
      RETAINED_QOS_0,
    )
    publishConfig(
      `${haPrefix}/binary_sensor/${id}/pump_${side}_stall/config`,
      JSON.stringify({
        name: `${side === 'left' ? 'Left' : 'Right'} pump stall`,
        unique_id: `${id}_pump_${side}_stall`,
        availability_topic: availability,
        payload_available: 'online',
        payload_not_available: 'offline',
        state_topic: stallTopic,
        payload_on: 'on',
        payload_off: 'off',
        device_class: 'problem',
        device: dev,
      }),
      RETAINED_QOS_0,
    )
    publishConfig(
      `${haPrefix}/binary_sensor/${id}/pump_${side}_clog/config`,
      JSON.stringify({
        name: `${side === 'left' ? 'Left' : 'Right'} pump clog detected`,
        unique_id: `${id}_pump_${side}_clog`,
        availability_topic: availability,
        payload_available: 'online',
        payload_not_available: 'offline',
        state_topic: clogTopic,
        payload_on: 'on',
        payload_off: 'off',
        device_class: 'problem',
        device: dev,
      }),
      RETAINED_QOS_0,
    )
  }

  for (const side of ['left', 'right'] as const) {
    publishConfig(
      `${haPrefix}/sensor/${id}/${side}_heart_rate/config`,
      JSON.stringify(sensor(`${side}_heart_rate`, `${state.sideLabels[side]} heart rate`,
        topic('state', 'biometrics', side), '{{ value_json.heartRate }}', 'bpm')),
      RETAINED_QOS_0,
    )
    publishConfig(
      `${haPrefix}/sensor/${id}/${side}_breathing_rate/config`,
      JSON.stringify(sensor(`${side}_breathing_rate`, `${state.sideLabels[side]} breathing rate`,
        topic('state', 'biometrics', side), '{{ value_json.breathingRate }}', 'br/min')),
      RETAINED_QOS_0,
    )
    publishConfig(
      `${haPrefix}/sensor/${id}/${side}_hrv/config`,
      JSON.stringify(sensor(`${side}_hrv`, `${state.sideLabels[side]} HRV`,
        topic('state', 'biometrics', side), '{{ value_json.hrv }}', 'ms')),
      RETAINED_QOS_0,
    )
  }

  // Alarms: when each side's alarm next goes off (a timestamp sensor, with
  // the set time, day, wake window and snooze as attributes), whether it
  // is ringing now, and buttons to snooze or stop it.
  for (const side of ['left', 'right'] as const) {
    const label = state.sideLabels[side]
    const alarmTopic = topic('state', side, 'alarm')
    publishConfig(
      `${haPrefix}/sensor/${id}/${side}_next_alarm/config`,
      JSON.stringify({
        name: `${label} next alarm`,
        unique_id: `${id}_${side}_next_alarm`,
        availability_topic: availability,
        payload_available: 'online',
        payload_not_available: 'offline',
        state_topic: alarmTopic,
        // "None" leaves the sensor unknown when no alarm is set.
        value_template: '{{ value_json.nextAlarm if value_json.nextAlarm else \'None\' }}',
        json_attributes_topic: alarmTopic,
        device_class: 'timestamp',
        icon: 'mdi:alarm',
        device: dev,
      }),
      RETAINED_QOS_0,
    )
    publishConfig(
      `${haPrefix}/binary_sensor/${id}/${side}_alarm_ringing/config`,
      JSON.stringify({
        name: `${label} alarm ringing`,
        unique_id: `${id}_${side}_alarm_ringing`,
        availability_topic: availability,
        payload_available: 'online',
        payload_not_available: 'offline',
        state_topic: alarmTopic,
        value_template: '{{ \'on\' if value_json.ringing else \'off\' }}',
        payload_on: 'on',
        payload_off: 'off',
        icon: 'mdi:alarm-light',
        device: dev,
      }),
      RETAINED_QOS_0,
    )
    const button = (key: string, name: string, verb: string, icon: string) => publishConfig(
      `${haPrefix}/button/${id}/${side}_${key}/config`,
      JSON.stringify({
        name: `${label} ${name}`,
        unique_id: `${id}_${side}_${key}`,
        availability_topic: availability,
        payload_available: 'online',
        payload_not_available: 'offline',
        command_topic: topic('cmd', verb),
        payload_press: JSON.stringify({ side }),
        icon,
        device: dev,
      }),
      RETAINED_QOS_0,
    )
    button('snooze_alarm', 'snooze alarm', 'snooze-alarm', 'mdi:alarm-snooze')
    button('stop_alarm', 'stop alarm', 'clear-alarm', 'mdi:alarm-off')
  }

  // Away mode, presence, priming, the daily prime and reboot, and the
  // sleepypod version. A switch's commands are JSON, so its state is read
  // as ON / OFF from the state topic instead of echoing the command.
  const entity = (component: string, objectId: string, name: string, cfg: Record<string, unknown>) => publishConfig(
    `${haPrefix}/${component}/${id}/${objectId}/config`,
    JSON.stringify({
      name,
      unique_id: `${id}_${objectId}`,
      availability_topic: availability,
      payload_available: 'online',
      payload_not_available: 'offline',
      ...cfg,
      device: dev,
    }),
    RETAINED_QOS_0,
  )
  const toggle = (objectId: string, name: string, stateTopic: string, field: string, verb: string, payload: Record<string, unknown>, cfg: Record<string, unknown>) => entity('switch', objectId, name, {
    state_topic: stateTopic,
    value_template: `{{ 'ON' if value_json.${field} else 'OFF' }}`,
    state_on: 'ON',
    state_off: 'OFF',
    command_topic: topic('cmd', verb),
    payload_on: JSON.stringify({ ...payload, [field]: true }),
    payload_off: JSON.stringify({ ...payload, [field]: false }),
    ...cfg,
  })

  for (const side of ['left', 'right'] as const) {
    const label = state.sideLabels[side]
    const awayTopic = topic('state', side, 'away')
    toggle(`${side}_away_mode`, `${label} away mode`, awayTopic, 'awayMode', 'set-away-mode', { side }, {
      json_attributes_topic: awayTopic,
      icon: 'mdi:bag-suitcase',
    })
    const presenceTopic = topic('state', side, 'presence')
    // Without the level signal a still sleeper reads as not occupied, so an
    // "off" then means nothing: the sensor goes unavailable instead, as the
    // app shows "sensor n/a". Movement can still report the side occupied.
    entity('binary_sensor', `${side}_presence`, `${label} presence`, {
      availability_topic: undefined,
      payload_available: undefined,
      payload_not_available: undefined,
      availability: [
        { topic: availability, payload_available: 'online', payload_not_available: 'offline' },
        {
          topic: presenceTopic,
          value_template: '{{ \'online\' if value_json.available or value_json.occupied else \'offline\' }}',
          payload_available: 'online',
          payload_not_available: 'offline',
        },
      ],
      availability_mode: 'all',
      state_topic: presenceTopic,
      value_template: '{{ \'on\' if value_json.occupied else \'off\' }}',
      payload_on: 'on',
      payload_off: 'off',
      json_attributes_topic: presenceTopic,
      device_class: 'occupancy',
    })
  }

  entity('binary_sensor', 'priming', 'Priming', {
    state_topic: topic('state', 'device-status'),
    value_template: '{{ \'on\' if value_json.isPriming else \'off\' }}',
    payload_on: 'on',
    payload_off: 'off',
    device_class: 'running',
  })
  entity('button', 'prime', 'Prime', {
    command_topic: topic('cmd', 'start-priming'),
    payload_press: '{}',
    icon: 'mdi:water-sync',
  })

  const maintenanceTopic = topic('state', 'maintenance')
  toggle('prime_daily', 'Prime daily', maintenanceTopic, 'primePodDaily', 'set-daily-prime', {}, {
    icon: 'mdi:water-sync',
    entity_category: 'config',
  })
  // Home Assistant has no MQTT time entity, so the time is a text box that
  // only takes HH:mm.
  entity('text', 'prime_daily_time', 'Prime daily time', {
    state_topic: maintenanceTopic,
    value_template: '{{ value_json.primePodTime }}',
    command_topic: topic('cmd', 'set-daily-prime'),
    command_template: '{ "primePodTime": "{{ value }}" }',
    pattern: '^([01]\\d|2[0-3]):[0-5]\\d$',
    icon: 'mdi:clock-outline',
    entity_category: 'config',
  })
  toggle('reboot_daily', 'Reboot daily', maintenanceTopic, 'rebootDaily', 'set-daily-reboot', {}, {
    json_attributes_topic: maintenanceTopic,
    icon: 'mdi:restart',
    entity_category: 'config',
  })
  entity('text', 'reboot_daily_time', 'Reboot daily time', {
    state_topic: maintenanceTopic,
    value_template: '{{ value_json.rebootTime }}',
    command_topic: topic('cmd', 'set-daily-reboot'),
    command_template: '{ "rebootTime": "{{ value }}" }',
    pattern: '^([01]\\d|2[0-3]):[0-5]\\d$',
    icon: 'mdi:clock-outline',
    entity_category: 'config',
  })

  entity('button', 'reboot', 'Reboot', {
    command_topic: topic('cmd', 'reboot'),
    payload_press: '{}',
    device_class: 'restart',
    entity_category: 'config',
  })

  const versionTopic = topic('state', 'version')
  entity('sensor', 'version', 'Version', {
    state_topic: versionTopic,
    value_template: '{{ value_json.version if value_json.version else value_json.commitHash }}',
    json_attributes_topic: versionTopic,
    icon: 'mdi:tag',
    entity_category: 'diagnostic',
  })
  entity('sensor', 'firmware', 'Firmware', {
    state_topic: topic('state', 'firmware'),
    // "None" leaves the sensor unknown when the pod reports no version.
    value_template: '{{ value_json.version if value_json.version else \'None\' }}',
    icon: 'mdi:chip',
    entity_category: 'diagnostic',
  })
}

// ---------------------------------------------------------------------------
// State publication
// ---------------------------------------------------------------------------

async function publishState(): Promise<void> {
  if (!state.client?.connected) return

  const monitor = getDacMonitorIfRunning()
  const status = monitor?.getLastStatus()

  if (status) {
    safePublish(topic('state', 'device-status'), JSON.stringify({
      ts: Date.now(),
      leftSide: status.leftSide,
      rightSide: status.rightSide,
      waterLevel: status.waterLevel,
      isPriming: status.isPriming,
      podVersion: status.podVersion,
    }), RETAINED_QOS_0)

    safePublish(topic('state', 'water-level'), JSON.stringify({
      ts: Date.now(),
      level: status.waterLevel,
    }), RETAINED_QOS_0)
  }

  try {
    const sides = await db.select().from(deviceState)
    for (const row of sides) {
      const mode = row.isPowered ? 'heat' : 'off'
      safePublish(topic('state', row.side, 'climate'), JSON.stringify({
        ts: row.lastUpdated.getTime(),
        currentTemperature: row.currentTemperature,
        targetTemperature: row.targetTemperature,
        isPowered: row.isPowered,
        isAlarmVibrating: row.isAlarmVibrating,
        mode,
        waterLevel: row.waterLevel,
      }), RETAINED_QOS_0)
    }
  }
  catch (err) {
    console.warn('[mqtt] device_state publish failed:', err instanceof Error ? err.message : err)
  }

  try {
    await publishAlarms()
  }
  catch (err) {
    console.warn('[mqtt] alarm publish failed:', err instanceof Error ? err.message : err)
  }

  try {
    await publishSettings()
  }
  catch (err) {
    console.warn('[mqtt] settings publish failed:', err instanceof Error ? err.message : err)
  }

  for (const side of ['left', 'right'] as const) {
    try {
      const occupancy = getOccupancy(side)
      safePublish(topic('state', side, 'presence'), JSON.stringify({
        ts: Date.now(),
        occupied: occupancy.occupied,
        classification: occupancy.classification,
        available: occupancy.available,
      }), RETAINED_QOS_0)
    }
    catch (err) {
      console.warn(`[mqtt] presence publish (${side}) failed:`, err instanceof Error ? err.message : err)
    }
  }

  try {
    const version = await (await getCaller()).system.getVersion({})
    safePublish(topic('state', 'version'), JSON.stringify(version), RETAINED_QOS_0)
  }
  catch (err) {
    console.warn('[mqtt] version publish failed:', err instanceof Error ? err.message : err)
  }

  // Null is published too, so a hash retained by an earlier process is replaced.
  const firmwareVersion = await getFirmwareVersion()
  safePublish(topic('state', 'firmware'), JSON.stringify({ version: firmwareVersion }), RETAINED_QOS_0)

  for (const side of ['left', 'right'] as const) {
    try {
      const [latest] = await biometricsDb
        .select()
        .from(vitals)
        .where(eq(vitals.side, side))
        .orderBy(desc(vitals.timestamp))
        .limit(1)
      if (latest) {
        safePublish(topic('state', 'biometrics', side), JSON.stringify({
          ts: latest.timestamp.getTime(),
          heartRate: latest.heartRate,
          hrv: latest.hrv,
          breathingRate: latest.breathingRate,
        }), RETAINED_QOS_0)
      }
    }
    catch (err) {
      console.warn(`[mqtt] biometrics publish (${side}) failed:`, err instanceof Error ? err.message : err)
    }
  }

  try {
    const [latestEnv] = await biometricsDb
      .select({
        timestamp: bedTemp.timestamp,
        ambientTemp: bedTemp.ambientTemp,
        humidity: bedTemp.humidity,
      })
      .from(bedTemp)
      .orderBy(desc(bedTemp.timestamp))
      .limit(1)
    if (latestEnv) {
      safePublish(topic('state', 'environment', 'ambient'), JSON.stringify({
        ts: latestEnv.timestamp.getTime(),
        temperature: latestEnv.ambientTemp != null ? centiDegreesToC(latestEnv.ambientTemp) : null,
        humidity: latestEnv.humidity != null ? centiPercentToPercent(latestEnv.humidity) : null,
      }), RETAINED_QOS_0)
    }
  }
  catch (err) {
    console.warn('[mqtt] ambient environment publish failed:', err instanceof Error ? err.message : err)
  }

  try {
    const [latestFlow] = await biometricsDb
      .select()
      .from(flowReadings)
      .orderBy(desc(flowReadings.timestamp))
      .limit(1)
    if (latestFlow) {
      const ts = latestFlow.timestamp.getTime()
      safePublish(topic('pump', 'left', 'rpm'), JSON.stringify({
        ts,
        rpm: latestFlow.leftPumpRpm,
      }), RETAINED_QOS_0)
      safePublish(topic('pump', 'right', 'rpm'), JSON.stringify({
        ts,
        rpm: latestFlow.rightPumpRpm,
      }), RETAINED_QOS_0)
      safePublish(topic('pump', 'left', 'loop_temp_c'), JSON.stringify({
        ts,
        temperature: latestFlow.leftFlowrateCd != null ? latestFlow.leftFlowrateCd / 100 : null,
      }), RETAINED_QOS_0)
      safePublish(topic('pump', 'right', 'loop_temp_c'), JSON.stringify({
        ts,
        temperature: latestFlow.rightFlowrateCd != null ? latestFlow.rightFlowrateCd / 100 : null,
      }), RETAINED_QOS_0)
    }
  }
  catch (err) {
    console.warn('[mqtt] pump rpm publish failed:', err instanceof Error ? err.message : err)
  }

  // Stall + clog state per side. Clog stays 'off' until the nightly job
  // lands — that work is out of scope for this PR.
  for (const side of ['left', 'right'] as const) {
    safePublish(
      topic('pump', side, 'stall'),
      getPumpStallNotice(side) ? 'on' : 'off',
      RETAINED_QOS_0,
    )
    safePublish(topic('pump', side, 'clog_detected'), 'off', RETAINED_QOS_0)
  }
}

/**
 * Each side's away mode, and the daily prime and reboot. Also published right
 * after a command changes one, so a Home Assistant switch doesn't flip back
 * while it waits for the periodic refresh.
 */
async function publishSettings(): Promise<void> {
  const [device] = await db.select({
    primePodDaily: deviceSettings.primePodDaily,
    primePodTime: deviceSettings.primePodTime,
    rebootDaily: deviceSettings.rebootDaily,
    rebootTime: deviceSettings.rebootTime,
  }).from(deviceSettings).limit(1)
  const sides = await db.select({
    side: sideSettings.side,
    name: sideSettings.name,
    awayMode: sideSettings.awayMode,
    awayStart: sideSettings.awayStart,
    awayReturn: sideSettings.awayReturn,
  }).from(sideSettings)
  const ts = Date.now()
  if (device) {
    safePublish(topic('state', 'maintenance'), JSON.stringify({
      ts,
      primePodDaily: device.primePodDaily,
      primePodTime: device.primePodTime,
      rebootDaily: device.rebootDaily,
      rebootTime: device.rebootTime,
    }), RETAINED_QOS_0)
  }
  for (const row of sides) {
    safePublish(topic('state', row.side, 'away'), JSON.stringify({
      ts,
      awayMode: row.awayMode,
      awayStart: row.awayStart,
      awayReturn: row.awayReturn,
    }), RETAINED_QOS_0)
  }
  // A side renamed in the app: republish discovery so Home Assistant shows
  // the new name without waiting for a restart. A publish that failed is
  // retried here too, or the old name would stay until the next rename.
  const labels = resolveSideLabels(sides)
  if (state.discoveryStale || labels.left !== state.sideLabels.left || labels.right !== state.sideLabels.right) {
    state.sideLabels = labels
    publishHaDiscovery()
  }
}

/**
 * Each side's next alarm, snooze and ringing state. Alarms of a side that is
 * away, or the unused side of a solo bed, don't run, so it has none.
 * `ringingNow` is the ringing a status frame just reported, which wins over
 * the stored state.
 */
async function publishAlarms(now = Date.now(), ringingNow: Partial<Record<'left' | 'right', boolean>> = {}): Promise<void> {
  const [settings] = await db.select({
    timezone: deviceSettings.timezone,
    bedMode: deviceSettings.bedMode,
    unusedZoneMode: deviceSettings.unusedZoneMode,
  }).from(deviceSettings).limit(1)
  const sides = await db.select({ side: sideSettings.side, awayMode: sideSettings.awayMode }).from(sideSettings)
  const ringing = await db.select({ side: deviceState.side, isAlarmVibrating: deviceState.isAlarmVibrating }).from(deviceState)
  const rows = await db.select({
    id: alarmSchedules.id,
    side: alarmSchedules.side,
    dayOfWeek: alarmSchedules.dayOfWeek,
    time: alarmSchedules.time,
    wakeWindow: alarmSchedules.wakeWindow,
    enabled: alarmSchedules.enabled,
  }).from(alarmSchedules)
  const modes = {
    bedMode: settings?.bedMode,
    unusedZoneMode: settings?.unusedZoneMode,
    ...Object.fromEntries(sides.map(r => [r.side, { awayMode: r.awayMode }])),
  }
  const timezone = settings?.timezone ?? 'America/Los_Angeles'
  for (const side of ['left', 'right'] as const) {
    const next = nextAlarm(rows, side, now, timezone, modes)
    const snooze = getSnoozeStatus(side)
    const isRinging = ringingNow[side] ?? ringing.find(r => r.side === side)?.isAlarmVibrating ?? false
    safePublish(topic('state', side, 'alarm'), JSON.stringify({
      ts: now,
      nextAlarm: next ? new Date(next.at).toISOString() : null,
      time: next?.time ?? null,
      day: next?.dayOfWeek ?? null,
      wakeWindowMinutes: next?.wakeWindow ?? 0,
      wakeWindowStart: next && next.wakeWindow > 0 ? new Date(next.at - next.wakeWindow * 60_000).toISOString() : null,
      ringing: isRinging,
      snoozedUntil: snooze.snoozeUntil != null ? new Date(snooze.snoozeUntil * 1000).toISOString() : null,
    }), RETAINED_QOS_0, (sent) => {
      if (sent) state.lastRinging[side] = isRinging
      if (!(side in ringingNow)) return
      state.ringingInFlight[side] = null
      // A change reported while this was in flight (say, stopped right after
      // it started) publishes now. After a failure the next frame retries.
      if (sent) publishRingingWanted()
    })
  }
}

// ---------------------------------------------------------------------------
// Command dispatch
// ---------------------------------------------------------------------------

// TODO: empty context is fine while every procedure is publicProcedure. Once
// protectedProcedure lands (see ADR 0019 follow-ups), this becomes a privilege
// escalation channel — MQTT commands would bypass auth. Replace with a
// dedicated bridge context that asserts least-privilege.
//
// Lazy import breaks a circular module init: appRouter -> mqttRouter ->
// mqttBridge -> appRouter triggers an ESM TDZ in the production bundle.
type AppCaller = Awaited<ReturnType<typeof loadCaller>>
let cachedCaller: AppCaller | null = null
async function loadCaller() {
  const { appRouter } = await import('@/src/server/routers/app')
  return appRouter.createCaller({})
}
async function getCaller(): Promise<AppCaller> {
  if (!cachedCaller) cachedCaller = await loadCaller()
  return cachedCaller
}

interface CommandPayload {
  side?: unknown
  temperature?: unknown
  duration?: unknown
  powered?: unknown
  vibrationIntensity?: unknown
  vibrationPattern?: unknown
}

function parsePayload(buf: Buffer): CommandPayload {
  const text = buf.toString('utf-8').trim()
  if (text.length === 0) return {}
  try {
    const parsed = JSON.parse(text)
    return typeof parsed === 'object' && parsed !== null ? parsed as CommandPayload : {}
  }
  catch {
    return {}
  }
}

/** Snooze length for an alarm without one of its own (the procedure's default). */
const DEFAULT_SNOOZE_SECONDS = 300
/** The snooze procedure's accepted range, in seconds. */
const MIN_SNOOZE_SECONDS = 60
const MAX_SNOOZE_SECONDS = 1800

/**
 * Input for a snooze sent over MQTT. Like a tap or the HomeKit switch, it
 * lasts the ringing alarm's own snooze length (shortened by its taper, within
 * the procedure's 1-30 min) and the alarm comes back with the same vibration.
 * A `duration` in the payload (seconds) sets the length instead. With no
 * alarm of ours ringing, the procedure's defaults apply.
 */
function snoozeInput(payload: CommandPayload): Record<string, unknown> {
  const { side, duration } = payload
  const active = side === 'left' || side === 'right' ? getActiveAlarmConfig(side) : null
  if (!active) return { side, duration }
  const length = nextSnoozeSeconds(active, DEFAULT_SNOOZE_SECONDS)
  return {
    side,
    duration: duration ?? Math.min(Math.max(length, MIN_SNOOZE_SECONDS), MAX_SNOOZE_SECONDS),
    vibrationIntensity: active.vibrationIntensity,
    vibrationPattern: active.vibrationPattern,
    alarmDuration: active.duration,
  }
}

// The settings procedures take many more fields than MQTT should reach, so
// these commands accept only the fields below and reject anything else.
const awayModeCommandSchema = z.object({ side: sideSchema, awayMode: z.boolean() }).strict()
const dailyPrimeCommandSchema = z
  .object({ primePodDaily: z.boolean().optional(), primePodTime: timeStringSchema.optional() })
  .strict()
  .refine(v => v.primePodDaily !== undefined || v.primePodTime !== undefined, 'primePodDaily or primePodTime is required')
const dailyRebootCommandSchema = z
  .object({ rebootDaily: z.boolean().optional(), rebootTime: timeStringSchema.optional() })
  .strict()
  .refine(v => v.rebootDaily !== undefined || v.rebootTime !== undefined, 'rebootDaily or rebootTime is required')

async function handleCommand(verb: string, payload: CommandPayload, retained: boolean, empty: boolean): Promise<void> {
  // Each device branch hands the payload straight to the tRPC procedure — its
  // Zod schema rejects malformed input. No client-side validation duplicated here.
  const caller = await getCaller()
  switch (verb) {
    case 'set-temperature':
      await caller.device.setTemperature(payload as never)
      return
    case 'set-power':
      await caller.device.setPower(payload as never)
      return
    case 'set-alarm':
      await caller.device.setAlarm(payload as never)
      return
    case 'clear-alarm':
      await caller.device.clearAlarm(payload as never)
      return
    case 'snooze-alarm':
      await caller.device.snoozeAlarm(snoozeInput(payload) as never)
      return
    case 'start-priming':
      await caller.device.startPriming({})
      return
    case 'set-away-mode':
      await caller.settings.updateSide(awayModeCommandSchema.parse(payload))
      await publishSettings()
      return
    case 'set-daily-prime':
      await caller.settings.updateDevice(dailyPrimeCommandSchema.parse(payload))
      await publishSettings()
      return
    case 'set-daily-reboot':
      await caller.settings.updateDevice(dailyRebootCommandSchema.parse(payload))
      await publishSettings()
      return
    case 'reboot':
      // The broker redelivers a retained message each time the bridge
      // (re)connects and subscribes, flagged retain, so acting on it would
      // reboot the pod every time it came back up. A publish that arrives
      // while connected is not flagged, even if sent with retain, and
      // reboots once.
      if (retained) {
        console.warn('[mqtt] ignoring reboot command redelivered as retained')
        return
      }
      // A zero-length publish is how a retained message is cleared; the
      // broker forwards it to live subscribers, so it must not reboot.
      if (empty) {
        console.warn('[mqtt] ignoring reboot command with an empty payload')
        return
      }
      await caller.system.reboot({})
      return
    default:
      console.warn(`[mqtt] unknown command verb: ${verb}`)
  }
}

// ---------------------------------------------------------------------------
// Test connection (used by tRPC mqtt.testConnection)
// ---------------------------------------------------------------------------

export interface TestConnectionInput {
  url: string
  username?: string | null
  password?: string | null
  tlsEnabled?: boolean
}

export interface TestConnectionResult {
  ok: boolean
  error?: string
}

export async function testConnection(input: TestConnectionInput): Promise<TestConnectionResult> {
  // Test connection resolves tlsInsecure through the same db-then-env
  // precedence as the running bridge (resolveConfig), so the "Test" button
  // surfaces the same cert-trust outcome — env-only reads disagreed with a
  // db-configured bridge. tlsEnabled on its own does not relax cert
  // verification — mqtt.js defaults to strict.
  const { config } = await resolveConfig()
  const tlsInsecure = config.tlsInsecure
  return new Promise((resolve) => {
    let settled = false
    const finalize = (result: TestConnectionResult) => {
      if (settled) return
      settled = true
      try {
        c.end(true)
      }
      catch { /* ignore */ }
      resolve(result)
    }

    const opts: IClientOptions = {
      reconnectPeriod: 0,
      connectTimeout: TEST_CONNECT_TIMEOUT_MS,
      clientId: `sleepypod-test-${Math.random().toString(16).slice(2, 10)}`,
      ...(input.username ? { username: input.username } : {}),
      ...(input.password ? { password: input.password } : {}),
      ...(input.tlsEnabled && tlsInsecure ? { rejectUnauthorized: false } : {}),
    }

    let c: MqttClient
    try {
      c = mqtt.connect(input.url, opts)
    }
    catch (err) {
      resolve({ ok: false, error: err instanceof Error ? err.message : String(err) })
      return
    }

    c.once('connect', () => finalize({ ok: true }))
    c.once('error', (err: Error) => finalize({ ok: false, error: err.message }))
    setTimeout(() => finalize({ ok: false, error: 'connect timeout' }), TEST_CONNECT_TIMEOUT_MS + 500)
  })
}

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

export async function startMqttBridge(): Promise<void> {
  if (state.runState !== 'stopped') return

  state.runState = 'starting'
  state.lastRinging = { left: null, right: null }
  state.ringingInFlight = { left: null, right: null }
  state.ringingWanted = { left: null, right: null }
  state.lastError = null

  const { config } = await resolveConfig()
  state.resolved = config

  if (!config.enabled) {
    console.log('[mqtt] disabled (set mqtt_enabled=true in device_settings or MQTT_ENABLED=true)')
    state.runState = 'stopped'
    return
  }
  if (!config.url) {
    console.warn('[mqtt] enabled but no URL configured — set mqtt_url in device_settings or MQTT_URL')
    state.runState = 'errored'
    state.lastError = 'no broker URL configured'
    return
  }

  try {
    state.sideLabels = resolveSideLabels(await db.select({ side: sideSettings.side, name: sideSettings.name }).from(sideSettings))
  }
  catch {
    state.sideLabels = DEFAULT_SIDE_LABELS
  }

  const id = deviceId()
  const availabilityTopic = topic('availability')
  const opts: IClientOptions = {
    clientId: `sleepypod-${id}-${Math.random().toString(16).slice(2, 10)}`,
    reconnectPeriod: RECONNECT_PERIOD_MS,
    connectTimeout: CONNECT_TIMEOUT_MS,
    keepalive: 30,
    will: {
      topic: availabilityTopic,
      payload: Buffer.from('offline'),
      qos: 0,
      retain: true,
    },
    ...(config.username ? { username: config.username } : {}),
    ...(config.password ? { password: config.password } : {}),
    // tlsEnabled on its own keeps mqtt.js default rejectUnauthorized:true.
    // Self-signed-cert deployments must opt in via mqttTlsInsecure /
    // MQTT_TLS_INSECURE — see ADR 0019.
    ...(config.tlsEnabled && config.tlsInsecure ? { rejectUnauthorized: false } : {}),
  }

  const client: MqttClient = mqtt.connect(config.url, opts)
  state.client = client

  client.on('connect', () => {
    state.runState = 'connected'
    state.lastError = null
    console.log(`[mqtt] connected to ${config.url} (deviceId=${id}, prefix=${config.topicPrefix})`)
    safePublish(availabilityTopic, 'online', RETAINED_QOS_0)
    publishHaDiscovery()
    client.subscribe(topic('cmd', '+'), { qos: 0 }, (err: Error | null) => {
      if (err) console.warn('[mqtt] subscribe cmd/* failed:', err.message)
    })
    void publishState()
  })

  client.on('reconnect', () => {
    state.runState = 'reconnecting'
    console.log('[mqtt] reconnecting…')
  })

  client.on('error', (err: Error) => {
    state.lastError = err.message
    console.warn('[mqtt] client error:', err.message)
  })

  client.on('close', () => {
    if (state.runState === 'connected') state.runState = 'reconnecting'
  })

  client.on('message', (incomingTopic: string, payload: Buffer, packet?: { retain?: boolean }) => {
    const cmdPrefix = topic('cmd') + '/'
    if (!incomingTopic.startsWith(cmdPrefix)) return
    const verb = incomingTopic.slice(cmdPrefix.length)
    const parsed = parsePayload(payload)
    void handleCommand(verb, parsed, packet?.retain === true, payload.length === 0).catch((err) => {
      console.warn(`[mqtt] command ${verb} failed:`, err instanceof Error ? err.message : err)
    })
  })

  state.publishTimer = setInterval(() => {
    void publishState()
  }, STATE_PUBLISH_INTERVAL_MS)

  // React to live status frames so HA sees temperature changes immediately
  // rather than waiting for the periodic re-publish.
  state.unsubscribeFrame = onServerFrame((frame) => {
    if (frame.type !== 'deviceStatus') return
    if (!state.client?.connected) return
    safePublish(topic('state', 'device-status'), JSON.stringify(frame), RETAINED_QOS_0)
    publishRingingChange(frame)
  })
}

/**
 * Republish the alarm topics as soon as a side starts or stops ringing. The
 * periodic refresh alone could miss an alarm stopped between two refreshes.
 */
function publishRingingChange(frame: { leftSide?: { isAlarmVibrating?: unknown }, rightSide?: { isAlarmVibrating?: unknown } }): void {
  for (const side of ['left', 'right'] as const) {
    const vibrating = frame[`${side}Side`]?.isAlarmVibrating
    if (typeof vibrating === 'boolean') state.ringingWanted[side] = vibrating
  }
  publishRingingWanted()
}

/**
 * Publish each side whose latest reported ringing isn't the one published.
 * One publish per side at a time: a side with one in flight waits for it to
 * be sent, then publishes the latest value if it changed meanwhile. Only a
 * sent publish updates lastRinging, so after a failure the next frame retries.
 */
function publishRingingWanted(): void {
  const ringingNow: Partial<Record<'left' | 'right', boolean>> = {}
  for (const side of ['left', 'right'] as const) {
    const wanted = state.ringingWanted[side]
    if (wanted === null || state.ringingInFlight[side] !== null || wanted === state.lastRinging[side]) continue
    ringingNow[side] = wanted
  }
  if (Object.keys(ringingNow).length === 0) return
  Object.assign(state.ringingInFlight, ringingNow)
  void publishAlarms(Date.now(), ringingNow).catch((err) => {
    console.warn('[mqtt] alarm publish failed:', err instanceof Error ? err.message : err)
    for (const side of Object.keys(ringingNow) as Array<'left' | 'right'>) state.ringingInFlight[side] = null
  })
}

export async function shutdownMqttBridge(): Promise<void> {
  if (state.runState === 'stopped' && !state.client) return
  console.log('[mqtt] shutting down…')

  if (state.publishTimer) {
    clearInterval(state.publishTimer)
    state.publishTimer = null
  }
  if (state.unsubscribeFrame) {
    try {
      state.unsubscribeFrame()
    }
    catch { /* ignore */ }
    state.unsubscribeFrame = null
  }

  const c = state.client
  state.client = null
  state.runState = 'stopped'
  if (!c) return

  // Best-effort retained-offline so HA reflects the pod going down.
  try {
    if (c.connected) {
      await new Promise<void>((resolve) => {
        c.publish(topic('availability'), 'offline', RETAINED_QOS_0, () => resolve())
        setTimeout(resolve, VOLATILE_QOS_0.qos === 0 ? 500 : 1000)
      })
    }
  }
  catch { /* ignore */ }

  await new Promise<void>((resolve) => {
    try {
      c.end(false, {}, () => resolve())
      setTimeout(resolve, 1500)
    }
    catch {
      resolve()
    }
  })
}

// ---------------------------------------------------------------------------
// Internal hooks for unit tests
// ---------------------------------------------------------------------------

export const __test__ = {
  publishAlarms,
  resolveConfig,
  deviceId,
  slugify,
  parsePayload,
  resolveSideLabels,
  state,
}
