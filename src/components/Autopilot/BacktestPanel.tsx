/**
 * Backtest panel — the transparency centerpiece. Renders the server's replay of
 * a rule against real recorded history: the compared signal trace, its windowed
 * average, the threshold, fire/suppressed markers, and the resulting clamped
 * setpoint. Hand-built multi-layer SVG (ported from the design) for precise
 * control over the overlay. Two modes: edge-triggered and continuous policy.
 */
'use client'

import { useTimeFormat } from '@/src/providers/TimeFormatProvider'
import { type TimeFormat } from '@/src/lib/timeFormat'

import { cn } from '@/lib/utils'
import { Icon } from './icons'

import type { BacktestResult } from '@/src/automation/backtest'
import { useTemperatureUnit } from '@/src/hooks/useTemperatureUnit'
import type { TempUnit } from '@/src/lib/tempUtils'
import { aggValueToDisplay, tempDeltaToDisplay, tempToDisplay } from './builderModel'

/** The server's "+2°F · 20m" net effect, re-expressed in the user's unit. */
export function netEffectInUnit(netEffect: string | null, unit: TempUnit): string | null {
  if (netEffect == null || unit === 'F') return netEffect
  const m = /^([+-]?)(\d+(?:\.\d+)?)°F(.*)$/.exec(netEffect)
  if (!m) return netEffect
  const v = Math.round(tempDeltaToDisplay(Number(m[2]), unit) * 10) / 10
  return `${m[1]}${v}°C${m[3]}`
}

export interface NightOption { sleepRecordId: number, label: string, date: string }

function minToClock(m: number, timeFormat: TimeFormat = '12h'): string {
  if (timeFormat === '24h') return `${String(Math.floor((m / 60) % 24)).padStart(2, '0')}:${String(Math.floor(m % 60)).padStart(2, '0')}`
  const h = Math.floor((m / 60) % 24)
  const mm = Math.floor(m % 60)
  const ap = h < 12 ? 'a' : 'p'
  let hh = h % 12
  if (hh === 0) hh = 12
  return `${hh}${mm ? `:${String(mm).padStart(2, '0')}` : ''}${ap}`
}

function Stat({ label, value, tone = 'zinc' }: { label: string, value: string, tone?: 'zinc' | 'red' | 'accent' }) {
  const color = tone === 'red' ? 'text-danger' : tone === 'accent' ? 'text-cool' : 'text-fg'
  return (
    <div className="min-w-0 rounded-ctl border border-line px-3 py-2">
      <div className="sp-label">{label}</div>
      <div className={cn('mt-0.5 truncate font-mono text-[15px]', color)}>{value}</div>
    </div>
  )
}

function NightPicker({ nights, nightId, onNight }: { nights: NightOption[], nightId: number | null, onNight: (id: number) => void }) {
  return (
    <div className="flex items-center gap-1 flex-wrap">
      {nights.map(n => (
        <button
          key={n.sleepRecordId}
          type="button"
          onClick={() => onNight(n.sleepRecordId)}
          aria-pressed={n.sleepRecordId === nightId}
          className={cn('rounded-thumb border px-2 py-1 text-[12px] transition-colors', n.sleepRecordId === nightId ? 'border-line-2 bg-active text-fg' : 'border-line text-fg-2 hover:text-fg')}
        >
          {n.label}
          {' '}
          <span className="font-mono text-[10px] text-fg-3">{n.date}</span>
        </button>
      ))}
    </div>
  )
}

function Chart({ r, unit, agg }: { r: BacktestResult, unit: TempUnit, agg?: string }) {
  const timeFormat = useTimeFormat()
  // Labels convert to the user's unit; positions stay on the °F data.
  const primaryLabel = (v: number) => aggValueToDisplay(r.primary?.key ?? '', agg, v, unit)
  const thresholdLabel = (value: number) => {
    const shown = primaryLabel(value)
    return shown === value ? value : Math.round(shown * 10) / 10
  }
  const N = r.clockMin.length
  if (N < 2) return <div className="px-2 py-8 text-center text-[12px] text-fg-3">Not enough data in this window to replay.</div>

  // Policy overlays ambient + setpoint on one shared temperature scale.
  const policy = r.mode === 'policy'

  const W = 660, mL = 38, mR = 44, mT = 14
  const iw = W - mL - mR
  // Edge mode reserves a dedicated event rail beneath the plot so the plot
  // itself stays clean at any event density; policy keeps the original layout.
  const plotH = 152
  const ih = policy ? plotH : plotH - 2
  const railGap = 8
  const railH = 14
  const railTop = mT + ih + railGap
  const railBottom = railTop + railH
  const labelY = policy ? mT + ih + 16 : railBottom + 11
  const H = policy ? mT + ih + 22 : labelY + 5
  const x = (i: number) => mL + (i / (N - 1)) * iw
  const stepX = iw / (N - 1)
  const primA = r.primaryAxis
  const tempA = r.tempAxis ?? { min: 60, max: 80 }
  const sharedMin = policy ? Math.min(primA?.min ?? tempA.min, tempA.min) : tempA.min
  const sharedMax = policy ? Math.max(primA?.max ?? tempA.max, tempA.max) : tempA.max

  const yPrimary = (v: number) => {
    const a = policy ? { min: sharedMin, max: sharedMax } : (primA ?? { min: 0, max: 1 })
    return mT + ih - ((v - a.min) / (a.max - a.min || 1)) * ih
  }
  const yTemp = (v: number) => {
    const lo = policy ? sharedMin : tempA.min
    const hi = policy ? sharedMax : tempA.max
    return mT + ih - ((v - lo) / (hi - lo || 1)) * ih
  }

  const linePath = (arr: (number | null)[], yf: (v: number) => number) => {
    let d = ''
    let pen = false
    arr.forEach((v, i) => {
      if (v == null) {
        pen = false
        return
      }
      d += `${pen ? 'L' : 'M'} ${x(i).toFixed(1)} ${yf(v).toFixed(1)} `
      pen = true
    })
    return d.trim()
  }
  // setpoint as a step line
  const stepPath = (() => {
    let d = ''
    let prev: number | null = null
    r.setpoint.forEach((v, i) => {
      if (v == null) {
        prev = null
        return
      }
      const px = x(i).toFixed(1)
      if (prev == null) d += `M ${px} ${yTemp(v).toFixed(1)} `
      else d += `L ${px} ${yTemp(prev).toFixed(1)} L ${px} ${yTemp(v).toFixed(1)} `
      prev = v
    })
    return d.trim()
  })()

  // time ticks at ~6 even index positions
  const tickIdx = Array.from({ length: 6 }, (_, k) => Math.round((k / 5) * (N - 1)))

  // Collapse consecutive suppressed indices into cooldown runs so a dense
  // burst reads as a single band rather than N stacked marks (edge only).
  const cooldownBands: Array<[number, number]> = (() => {
    if (policy || r.suppressed.length === 0) return []
    const sorted = [...r.suppressed].sort((a, b) => a - b)
    const runs: Array<[number, number]> = []
    let s = sorted[0]
    let p = sorted[0]
    for (let k = 1; k < sorted.length; k++) {
      const i = sorted[k]
      if (i === p + 1) {
        p = i
        continue
      }
      runs.push([s, p])
      s = i
      p = i
    }
    runs.push([s, p])
    return runs
  })()

  return (
    <div className="overflow-x-auto rounded-ctl border border-line bg-code p-2">
      <svg className="min-w-[480px]" width="100%" viewBox={`0 0 ${W} ${H}`} style={{ display: 'block' }}>
        {[0, 0.25, 0.5, 0.75, 1].map((g, i) => (
          <line key={i} x1={mL} x2={W - mR} y1={mT + ih * g} y2={mT + ih * g} stroke="var(--border-grid)" strokeWidth="1" />
        ))}
        {tickIdx.map((idx, i) => (
          <g key={i}>
            <line x1={x(idx)} x2={x(idx)} y1={mT} y2={mT + ih} stroke="var(--border-grid)" strokeWidth="1" />
            <text x={x(idx)} y={labelY} textAnchor="middle" className="font-mono" style={{ fontSize: 9, fill: 'var(--text-3)' }}>{minToClock(r.clockMin[idx], timeFormat)}</text>
          </g>
        ))}

        {/* time-window shade */}
        {r.timeWindow && (() => {
          const win = r.timeWindow
          if (!win) return null
          const inWin = r.clockMin.map(m => isIn(m, win))
          // draw contiguous shaded spans
          const spans: Array<[number, number]> = []
          let s = -1
          inWin.forEach((on, i) => {
            if (on && s < 0) s = i
            if (!on && s >= 0) {
              spans.push([s, i - 1])
              s = -1
            }
          })
          if (s >= 0) spans.push([s, N - 1])
          return spans.map(([a, b], i) => (
            <rect key={i} x={x(a)} y={mT} width={Math.max(1, x(b) - x(a))} height={ih} fill="var(--text-1)" opacity="0.03" />
          ))
        })()}

        {/* cooldown bands — one rect per suppressed run, padded half a step */}
        {cooldownBands.map(([a, b], k) => {
          const x0 = Math.max(mL, x(a) - stepX / 2)
          const x1 = Math.min(W - mR, x(b) + stepX / 2)
          return <rect key={`cb${k}`} x={x0} y={mT} width={Math.max(1, x1 - x0)} height={ih} fill="var(--text-3)" opacity="0.1" />
        })}

        {/* policy clamp band */}
        {policy && r.clamp && (
          <>
            <rect x={mL} y={yTemp(r.clamp.max)} width={iw} height={Math.max(0, yTemp(r.clamp.min) - yTemp(r.clamp.max))} fill="color-mix(in srgb, var(--accent-cool) 6%, transparent)" />
            <line x1={mL} x2={W - mR} y1={yTemp(r.clamp.max)} y2={yTemp(r.clamp.max)} stroke="var(--accent-cool)" strokeWidth="1" strokeDasharray="3 3" opacity="0.5" />
            <line x1={mL} x2={W - mR} y1={yTemp(r.clamp.min)} y2={yTemp(r.clamp.min)} stroke="var(--accent-cool)" strokeWidth="1" strokeDasharray="3 3" opacity="0.5" />
          </>
        )}

        {/* fire zone — faint red tint above the threshold (edge) */}
        {!policy && r.threshold != null && r.primaryAxis && (
          <rect x={mL} y={mT} width={iw} height={Math.max(0, yPrimary(r.threshold) - mT)} fill="var(--status-danger)" opacity="0.06" />
        )}

        {/* threshold (edge) */}
        {!policy && r.threshold != null && r.primaryAxis && (
          <>
            <line x1={mL} x2={W - mR} y1={yPrimary(r.threshold)} y2={yPrimary(r.threshold)} stroke="var(--status-danger)" strokeWidth="1.2" strokeDasharray="4 3" opacity="0.6" />
            <text x={W - mR + 3} y={yPrimary(r.threshold) + 3} className="font-mono" style={{ fontSize: 9, fill: 'var(--status-danger)' }}>{thresholdLabel(r.threshold)}</text>
          </>
        )}

        {/* primary raw trace — soft hairline behind the avg (edge) */}
        {r.primary && <path d={linePath(r.primary.values, yPrimary)} fill="none" stroke="var(--text-3)" strokeWidth={policy ? 1.3 : 1} opacity={policy ? 0.8 : 0.45} />}
        {/* policy raw (pre-clamp) ghost */}
        {policy && r.setpointRaw && <path d={linePath(r.setpointRaw, yTemp)} fill="none" stroke="var(--text-3)" strokeWidth="1" strokeDasharray="3 3" />}
        {/* windowed avg — brightest, heaviest trace (edge) */}
        {r.avg && <path d={linePath(r.avg.values, yPrimary)} fill="none" stroke={policy ? 'var(--text-2)' : 'var(--text-1)'} strokeWidth={policy ? 1.8 : 2} />}

        {/* setpoint */}
        <path d={policy ? linePath(r.setpoint, yTemp) : stepPath} fill="none" stroke="var(--accent-cool)" strokeWidth="2.1" />

        {/* fire dots on the avg curve (edge) */}
        {!policy && r.fires.map((i, k) => {
          const yv = r.avg?.values[i] ?? r.primary?.values[i] ?? null
          return yv == null
            ? null
            : <circle key={`f${k}`} cx={x(i)} cy={yPrimary(yv)} r="4" fill="var(--status-danger)" stroke="var(--surface-code)" strokeWidth="1.5" />
        })}

        {/* event rail — carries all event density so the plot stays clean (edge) */}
        {!policy && (
          <g>
            <rect x={mL} y={railTop} width={iw} height={railH} rx={3} fill="var(--surface-active)" stroke="var(--border-2)" strokeWidth="1" />
            {r.suppressed.map((i, k) => (
              <line key={`rs${k}`} x1={x(i)} x2={x(i)} y1={railTop + 3.5} y2={railBottom - 3.5} stroke="var(--text-3)" strokeWidth="1" opacity="0.8" />
            ))}
            {r.fires.map((i, k) => (
              <line key={`rf${k}`} x1={x(i)} x2={x(i)} y1={railTop + 1.5} y2={railBottom - 1.5} stroke="var(--status-danger)" strokeWidth="1.8" />
            ))}
          </g>
        )}

        {/* axes labels */}
        {!policy && r.primaryAxis && (
          <>
            <text x={mL - 5} y={yPrimary(r.primaryAxis.max) + 3} textAnchor="end" className="font-mono" style={{ fontSize: 9, fill: 'var(--text-3)' }}>{Math.round(primaryLabel(r.primaryAxis.max))}</text>
            <text x={mL - 5} y={yPrimary(r.primaryAxis.min) - 1} textAnchor="end" className="font-mono" style={{ fontSize: 9, fill: 'var(--text-3)' }}>{Math.round(primaryLabel(r.primaryAxis.min))}</text>
          </>
        )}
        {/* Setpoint axis sits in its own column right of the threshold label so the two never overlap. */}
        <text x={W - 3} y={yTemp(policy ? sharedMax : tempA.max) + 8} textAnchor="end" className="font-mono" style={{ fontSize: 9, fill: 'var(--accent-cool)' }}>
          {Math.round(tempToDisplay(policy ? sharedMax : tempA.max, unit))}
          °
        </text>
        <text x={W - 3} y={yTemp(policy ? sharedMin : tempA.min)} textAnchor="end" className="font-mono" style={{ fontSize: 9, fill: 'var(--accent-cool)' }}>
          {Math.round(tempToDisplay(policy ? sharedMin : tempA.min, unit))}
          °
        </text>
      </svg>
    </div>
  )
}

function isIn(nowMin: number, w: { startMin: number, endMin: number }): boolean {
  if (w.startMin === w.endMin) return false
  if (w.startMin < w.endMin) return nowMin >= w.startMin && nowMin < w.endMin
  return nowMin >= w.startMin || nowMin < w.endMin
}

export function BacktestPanel({
  result, loading, message, nights, nightId, onNight, agg,
}: {
  result: BacktestResult | null
  loading: boolean
  message?: string
  nights: NightOption[]
  nightId: number | null
  onNight: (id: number) => void
  /** The rule's window aggregate, if any: sums and counts don't convert as readings. */
  agg?: string
}) {
  const r = result
  const { unit } = useTemperatureUnit()
  return (
    <div>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Icon.Flask size={14} className="text-icon" />
          <span className="sp-label">
            Backtest
            {r ? (r.mode === 'policy' ? ' · policy' : ' · edge') : ''}
          </span>
        </div>
        <NightPicker nights={nights} nightId={nightId} onNight={onNight} />
      </div>

      {loading && <div className="grid h-[160px] place-items-center rounded-ctl border border-line bg-code p-2 text-[12px] text-fg-3">Replaying…</div>}
      {!loading && message && <div className="rounded-ctl border border-dashed border-line-2 p-4 text-[13px] text-fg-2">{message}</div>}
      {!loading && !message && r && (
        <>
          <Chart r={r} unit={unit} agg={agg} />
          <div className="mt-3 flex flex-wrap items-center gap-3 text-[11px] text-fg-2">
            {r.avg && <Legend swatch={r.mode === 'edge' ? 'var(--text-1)' : 'var(--text-2)'}>{r.avg.label}</Legend>}
            {r.primary && <Legend swatch="var(--text-3)">{r.mode === 'policy' ? r.primary.label.toLowerCase() : `raw ${r.primary.label.toLowerCase()}`}</Legend>}
            {r.mode === 'policy' && r.setpointRaw && <Legend dashed swatch="var(--text-3)">pre-clamp</Legend>}
            {r.mode === 'edge' && r.threshold != null && <Legend dashed swatch="var(--status-danger)">threshold</Legend>}
            <Legend swatch="var(--accent-cool)">setpoint</Legend>
            {r.mode === 'edge' && (
              <>
                <Dot color="var(--status-danger)">fired</Dot>
                <Tick color="var(--text-3)">suppressed</Tick>
                <Block color="var(--text-3)">cooldown</Block>
              </>
            )}
          </div>
          <div className="mt-3 grid grid-cols-1 gap-2 min-[480px]:grid-cols-3">
            {r.mode === 'policy'
              ? (
                  <>
                    <Stat label="Mode" value="Continuous" tone="accent" />
                    <Stat label="Clamp hits" value={`${r.summary.clampHits}×`} tone={r.summary.clampHits ? 'red' : 'zinc'} />
                    <Stat label="Setpoint range" value={r.summary.setpointRange ? `${Math.round(tempToDisplay(r.summary.setpointRange[0], unit))}–${Math.round(tempToDisplay(r.summary.setpointRange[1], unit))}°${unit}` : '—'} />
                  </>
                )
              : (
                  <>
                    <Stat label="Would fire" value={`${r.summary.wouldFire}×`} tone="red" />
                    <Stat label="Suppressed (cooldown)" value={`${r.summary.suppressed}×`} />
                    <Stat label="Net effect" value={netEffectInUnit(r.summary.netEffect, unit) ?? '—'} tone="accent" />
                  </>
                )}
          </div>
        </>
      )}
    </div>
  )
}

function Legend({ swatch, dashed, children }: { swatch: string, dashed?: boolean, children: React.ReactNode }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      <span className={cn('h-0.5 w-4 rounded', dashed && 'border-t border-dashed')} style={dashed ? { borderColor: swatch } : { background: swatch }} />
      {children}
    </span>
  )
}
function Dot({ color, children }: { color: string, children: React.ReactNode }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      <span className="h-2 w-2 rounded-full" style={{ background: color }} />
      {children}
    </span>
  )
}
function Tick({ color, children }: { color: string, children: React.ReactNode }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      <span className="h-2.5 w-0.5" style={{ background: color }} />
      {children}
    </span>
  )
}
function Block({ color, children }: { color: string, children: React.ReactNode }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      <span className="h-2.5 w-3 rounded-sm" style={{ background: color, opacity: 0.18 }} />
      {children}
    </span>
  )
}
