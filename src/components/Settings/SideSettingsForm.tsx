'use client'

import { useState } from 'react'
import { trpc } from '@/src/utils/trpc'
import { Card, CardHeader, InlineError, SelectValue, SettingRow, StatusDot, TextField, Toggle } from '@/src/components/ds'
import { SectionColumns, SideTabs, TimeField } from './SettingsLayout'

interface SideData {
  side: 'left' | 'right'
  name: string
  awayMode: boolean
  awayStart?: string | null
  awayReturn?: string | null
  alwaysOn: boolean
  autoOffEnabled: boolean
  autoOffMinutes: number
  autoOnEnabled: boolean
  autoOnMinutes: number
  autoOnStart: string
  autoOnEnd: string
}

interface SideSettingsFormProps {
  side: 'left' | 'right'
  sideData: SideData
  /**
   * Whether presence can be sensed for this side (calibrated capSense2 + fresh
   * frame). `null` while the occupancy query is loading. When `false`, auto-off
   * can't reliably tell the bed is empty, so the toggle is gated off — enabling
   * it would do nothing (the watcher stands down on unsensable presence).
   */
  presenceAvailable: boolean | null
  /** When set, each card shows a Left/Right tab strip that calls this. */
  onSideChange?: (side: 'left' | 'right') => void
}

const AUTO_OFF_DURATION_OPTIONS = [5, 10, 15, 30, 45, 60, 90, 120] as const
const AUTO_ON_DWELL_OPTIONS = [1, 2, 3, 5, 10, 15, 30] as const

function localDateTime(iso: string): string {
  const date = new Date(iso)
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16)
}

function formatMinutes(mins: number): string {
  if (mins < 60) return `${mins} min`
  return `${Math.floor(mins / 60)} h${mins % 60 ? ` ${mins % 60} min` : ''}`
}

/**
 * Per-side settings: profile name, away mode, always on, auto-off, and the
 * experimental presence auto-on.
 */
export function SideSettingsForm({ side, sideData, presenceAvailable, onSideChange }: SideSettingsFormProps) {
  const d = sideData ?? {
    side,
    name: side === 'left' ? 'Left' : 'Right',
    awayMode: false,
    alwaysOn: false,
    autoOffEnabled: false,
    autoOffMinutes: 30,
    autoOnEnabled: false,
    autoOnMinutes: 5,
    autoOnStart: '20:00',
    autoOnEnd: '08:00',
  }

  // key forces remount when server data changes, replacing the useEffect sync pattern
  return (
    <SideCards
      key={`${d.side}-${d.name}-${d.awayMode}-${d.awayStart}-${d.awayReturn}-${d.alwaysOn}-${d.autoOffEnabled}-${d.autoOffMinutes}-${d.autoOnEnabled}-${d.autoOnMinutes}-${d.autoOnStart}-${d.autoOnEnd}`}
      data={d}
      presenceAvailable={presenceAvailable}
      onSideChange={onSideChange}
    />
  )
}

function SideCards({ data, presenceAvailable, onSideChange }: {
  data: SideData
  presenceAvailable: boolean | null
  onSideChange?: (side: 'left' | 'right') => void
}) {
  const utils = trpc.useUtils()
  const [name, setName] = useState(data.name)
  const [awayMode, setAwayMode] = useState(data.awayMode)
  const [alwaysOn, setAlwaysOn] = useState(data.alwaysOn)
  const [autoOffEnabled, setAutoOffEnabled] = useState(data.autoOffEnabled)
  const [autoOffMinutes, setAutoOffMinutes] = useState(data.autoOffMinutes)
  const [autoOnEnabled, setAutoOnEnabled] = useState(data.autoOnEnabled)
  const [autoOnMinutes, setAutoOnMinutes] = useState(data.autoOnMinutes)
  const [autoOnStart, setAutoOnStart] = useState(data.autoOnStart)
  const [autoOnEnd, setAutoOnEnd] = useState(data.autoOnEnd)

  const mutation = trpc.settings.updateSide.useMutation({
    onSuccess: () => utils.settings.getAll.invalidate(),
  })

  const isPending = mutation.isPending
  const sideLabel = data.side === 'left' ? 'Left' : 'Right'
  // Block enabling auto-off when presence can't be sensed; always allow turning
  // it off. `null` (loading) is treated as available to avoid a flicker that
  // would block the toggle before the occupancy query resolves.
  const presenceUnavailable = presenceAvailable === false
  const autoOffToggleDisabled = isPending || (presenceUnavailable && !autoOffEnabled)
  const autoOnToggleDisabled = isPending || (presenceUnavailable && !autoOnEnabled)

  function handleNameBlur() {
    const trimmed = name.trim()
    if (trimmed && trimmed !== data.name) {
      mutation.mutate({ side: data.side, name: trimmed })
    }
    else {
      setName(data.name) // revert
    }
  }

  function handleNameKeyDown(e: React.KeyboardEvent) {
    if (e.key === 'Enter') {
      ;(e.target as HTMLInputElement).blur()
    }
  }

  function handleAwayToggle() {
    const newVal = !awayMode
    setAwayMode(newVal)
    mutation.mutate({ side: data.side, awayMode: newVal })
  }

  function handleAlwaysOnToggle() {
    const newVal = !alwaysOn
    setAlwaysOn(newVal)
    // Always On and Auto-off are mutually exclusive — turning on Always On
    // disables Auto-off so the firmware never powers down mid-session.
    if (newVal && autoOffEnabled) {
      setAutoOffEnabled(false)
      mutation.mutate({ side: data.side, alwaysOn: true, autoOffEnabled: false })
    }
    else {
      mutation.mutate({ side: data.side, alwaysOn: newVal })
    }
  }

  function handleAutoOffToggle() {
    const newVal = !autoOffEnabled
    setAutoOffEnabled(newVal)
    // Mirror image of the Always On rule above.
    if (newVal && alwaysOn) {
      setAlwaysOn(false)
      mutation.mutate({ side: data.side, autoOffEnabled: true, alwaysOn: false })
    }
    else {
      mutation.mutate({ side: data.side, autoOffEnabled: newVal })
    }
  }

  function handleAutoOffMinutesChange(minutes: number) {
    setAutoOffMinutes(minutes)
    mutation.mutate({ side: data.side, autoOffMinutes: minutes })
  }

  function handleAutoOnToggle() {
    const newVal = !autoOnEnabled
    setAutoOnEnabled(newVal)
    mutation.mutate({ side: data.side, autoOnEnabled: newVal })
  }

  function handleAutoOnMinutesChange(minutes: number) {
    setAutoOnMinutes(minutes)
    mutation.mutate({ side: data.side, autoOnMinutes: minutes })
  }

  function handleAutoOnWindowChange(field: 'autoOnStart' | 'autoOnEnd', value: string) {
    if (!/^\d{2}:\d{2}$/.test(value)) return // the native picker emits '' mid-edit
    if (field === 'autoOnStart') setAutoOnStart(value)
    else setAutoOnEnd(value)
    mutation.mutate({ side: data.side, [field]: value })
  }

  const minuteOptions = (AUTO_OFF_DURATION_OPTIONS as readonly number[]).includes(autoOffMinutes)
    ? AUTO_OFF_DURATION_OPTIONS
    : [...AUTO_OFF_DURATION_OPTIONS, autoOffMinutes].sort((a, b) => a - b)
  const dwellOptions = (AUTO_ON_DWELL_OPTIONS as readonly number[]).includes(autoOnMinutes)
    ? AUTO_ON_DWELL_OPTIONS
    : [...AUTO_ON_DWELL_OPTIONS, autoOnMinutes].sort((a, b) => a - b)

  const presence = presenceAvailable === null
    ? <StatusDot tone="muted" label="Checking presence" />
    : presenceAvailable
      ? <StatusDot tone="ok" label="Presence available" />
      : <StatusDot tone="warn" label="Presence unavailable" />

  const tabs = (label: string) => onSideChange && <SideTabs side={data.side} onChange={onSideChange} label={label} />

  const left = (
    <>
      <Card>
        {tabs('Profile')}
        <CardHeader title="Profile" />
        <div className="grid grid-cols-2 gap-3">
          <label className="flex min-w-0 flex-col gap-1.5">
            <span className="text-xs text-fg-2">Name</span>
            <input
              type="text"
              value={name}
              onChange={e => setName(e.target.value)}
              onBlur={handleNameBlur}
              onKeyDown={handleNameKeyDown}
              maxLength={20}
              disabled={isPending}
              placeholder={sideLabel}
              className="min-w-0 rounded-ctl border border-line-2 bg-field px-3 py-[9px] text-sm text-fg outline-none placeholder:text-fg-3 focus:border-fg-3 disabled:opacity-45"
            />
          </label>
          <TextField label="Side" mono={false} value={sideLabel} />
        </div>
      </Card>

      <Card>
        {tabs('Away mode')}
        <CardHeader title="Away mode" subtitle="Temporarily pause this sleeper’s tracking and alarms. Their profile and schedules are saved. The other-zone preference controls temperature while one sleeper is home." />
        <SettingRow label="Away">
          <Toggle
            on={awayMode}
            onChange={handleAwayToggle}
            disabled={isPending}
            label={`Toggle away mode for ${sideLabel} side`}
          />
        </SettingRow>
        <SettingRow className="flex-col items-stretch min-[600px]:flex-row min-[600px]:items-center" label="Return date" sub="Optional. Uses your local time.">
          <input
            aria-label={`Return date for ${sideLabel} side`}
            type="datetime-local"
            className="rounded-ctl border border-line-2 bg-field px-2 py-1 text-sm"
            defaultValue={data.awayReturn ? localDateTime(data.awayReturn) : ''}
            disabled={isPending}
            onBlur={(event) => {
              const value = event.target.value
              const awayReturn = value ? new Date(value).toISOString() : null
              if (awayReturn !== (data.awayReturn ?? null)) mutation.mutate({ side: data.side, awayReturn })
            }}
          />
        </SettingRow>
      </Card>
    </>
  )

  const right = (
    <>
      <Card>
        {tabs('Auto-off')}
        <CardHeader title="Auto-off" subtitle="Turns this side off after you leave the bed" right={presence} />
        <SettingRow label="Turn off after">
          <SelectValue
            label="Auto-off after"
            value={autoOffMinutes}
            options={minuteOptions.map(m => ({ value: m, label: formatMinutes(m) }))}
            onChange={handleAutoOffMinutesChange}
            disabled={isPending || !autoOffEnabled}
          />
          <Toggle
            on={autoOffEnabled}
            onChange={handleAutoOffToggle}
            disabled={autoOffToggleDisabled}
            label={`Toggle auto-off for ${sideLabel} side`}
          />
        </SettingRow>
        <p className="text-xs leading-[1.4] text-fg-2">
          Before anyone gets in, preheating gets a one-hour grace period, then this countdown starts if the bed is empty.
          After you get in, the countdown starts when you leave. Requires available presence sensing.
        </p>
        {/* Presence-sensing gate: explain why auto-off is unavailable / inactive */}
        {presenceUnavailable && (
          <p className="text-xs leading-[1.4] text-warn">
            {autoOffEnabled
              ? 'Presence sensing is unavailable, so auto-off is currently inactive. Calibrate the capacitance sensor for this side to restore it.'
              : 'Requires presence sensing. Calibrate the capacitance sensor for this side to enable auto-off.'}
          </p>
        )}
        <SettingRow label="Always on" sub="Prevents the firmware’s 8-hour auto-off">
          <Toggle
            on={alwaysOn}
            onChange={handleAlwaysOnToggle}
            disabled={isPending}
            label={`Toggle always on for ${sideLabel} side`}
          />
        </SettingRow>
      </Card>

      <Card>
        {tabs('Auto-on')}
        <CardHeader
          title="Auto-on"
          subtitle="Turns this side on once you’ve settled into bed. Uses your schedule’s temperature, or the last one set. Pets and other light loads don’t count."
          right={(
            <span
              title="Experimental: person-vs-pet detection is new. If the bed turns on when it shouldn’t, turn this off and tell us."
              className="rounded border border-[#3a3222] px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-[0.08em] text-[#e0b45a]"
            >
              Experimental
            </span>
          )}
        />
        <SettingRow label="Turn on after">
          <SelectValue
            label="Auto-on after"
            value={autoOnMinutes}
            options={dwellOptions.map(m => ({ value: m, label: formatMinutes(m) }))}
            onChange={handleAutoOnMinutesChange}
            disabled={isPending || !autoOnEnabled}
          />
          <Toggle
            on={autoOnEnabled}
            onChange={handleAutoOnToggle}
            disabled={autoOnToggleDisabled}
            label={`Toggle auto-on for ${sideLabel} side`}
          />
        </SettingRow>
        <SettingRow label="Only between" sub="Local time. Set both the same for any time.">
          <div className="flex items-center gap-2">
            <TimeField
              label={`Auto-on window start for ${sideLabel} side`}
              value={autoOnStart}
              onChange={v => handleAutoOnWindowChange('autoOnStart', v)}
              disabled={isPending || !autoOnEnabled}
            />
            <span className="text-xs text-fg-3">to</span>
            <TimeField
              label={`Auto-on window end for ${sideLabel} side`}
              value={autoOnEnd}
              onChange={v => handleAutoOnWindowChange('autoOnEnd', v)}
              disabled={isPending || !autoOnEnabled}
            />
          </div>
        </SettingRow>
        {presenceUnavailable && (
          <p className="text-xs leading-[1.4] text-warn">
            {autoOnEnabled
              ? 'Presence sensing is unavailable, so auto-on is currently inactive. Calibrate the capacitance sensor for this side to restore it.'
              : 'Auto-on needs presence sensing. Calibrate the capacitance sensor for this side to enable it.'}
          </p>
        )}
      </Card>
      {mutation.error && <InlineError>{mutation.error.message}</InlineError>}
    </>
  )

  return <SectionColumns left={left} right={right} />
}
