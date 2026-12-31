import { type TimeFormat } from '@/src/lib/timeFormat'
import { toC, toF, type TempUnit } from '@/src/lib/tempUtils'
/**
 * Builder model — the friendly WHEN/IF/THEN shape the editor edits, plus a
 * bidirectional mapping to the engine AST (src/automation/types.ts) that the
 * router stores and the engine evaluates.
 *
 * The engine model is narrower than the UI: a rule is one `trigger`
 * (tick | signalChange | timeOfDay) + one `condition` tree + `actions[]` whose
 * params are numeric expressions. The builder's WHEN/IF collapse into
 * trigger + an AND of conditions; "lower by 2°F" becomes
 * `setTemperature(currentTemperature − 2)`, "ambient + 3" becomes
 * `setTemperature(ambient.temperature + 3)`. All signals the engine sees are
 * numeric, so the catalog here is the numeric/back-testable subset of the full
 * catalog in docs/adr/0023-autopilot-reactive-automations.md. Enum/bool signals (sleep stage, occupancy)
 * are a later phase once those sources are wired.
 *
 * Round-trip contract: `fromAST(toAST(b))` preserves any rule the editor can
 * build. `toAST` resolves the `{side}` template against the rule's side.
 */

import type {
  Action,
  Condition,
  Expr,
  Side,
  Trigger,
} from '@/src/automation/types'

// ---------------------------------------------------------------------------
// Catalog
// ---------------------------------------------------------------------------

export type SignalKind = 'num'
export interface SignalDef {
  id: string // may contain the {side} template
  label: string
  unit: string
  /**
   * Temperature signal (stored and evaluated in °F). 'abs' is a reading that
   * converts with the 32° offset; 'delta' is a difference that only scales.
   */
  temp?: 'abs' | 'delta'
  kind: SignalKind
  group: 'Room' | 'Bed' | 'Bio' | 'Presence' | 'System'
  icon: string
  perSide?: boolean
  max?: number
  /** Live-only: no granular history, so it reads live but can't be back-tested. */
  liveOnly?: boolean
}

/** Numeric, engine-evaluable signals (subset wired for live read and/or backtest). */
export const SIGNALS: SignalDef[] = [
  { id: 'ambient.temperature', label: 'Ambient temp', unit: '°F', temp: 'abs', kind: 'num', group: 'Room', icon: 'Thermometer' },
  { id: 'ambient.humidity', label: 'Ambient humidity', unit: '%', kind: 'num', group: 'Room', icon: 'Droplet' },
  { id: 'ambient.light', label: 'Ambient light', unit: 'lux', kind: 'num', group: 'Room', icon: 'Moon' },
  { id: '{side}.currentTemperature', label: 'Current temp (level)', unit: '°F', temp: 'abs', kind: 'num', group: 'Bed', icon: 'Thermometer', perSide: true },
  { id: '{side}.targetTemperature', label: 'Target temp (level)', unit: '°F', temp: 'abs', kind: 'num', group: 'Bed', icon: 'Thermometer', perSide: true },
  { id: '{side}.surfaceTemp', label: 'Bed surface temp', unit: '°F', temp: 'abs', kind: 'num', group: 'Bed', icon: 'Thermometer', perSide: true },
  { id: '{side}.surfaceTemp.spread', label: 'Surface temp spread', unit: '°F', temp: 'delta', kind: 'num', group: 'Bed', icon: 'Thermometer', perSide: true },
  { id: '{side}.surfaceTemp.gradient', label: 'Surface temp gradient', unit: '°F', temp: 'delta', kind: 'num', group: 'Bed', icon: 'Thermometer', perSide: true },
  { id: '{side}.waterTemp', label: 'Water temp', unit: '°F', temp: 'abs', kind: 'num', group: 'Bed', icon: 'Droplet', perSide: true },
  { id: '{side}.movement', label: 'Movement', unit: '', kind: 'num', group: 'Bio', icon: 'Activity', perSide: true, max: 1000 },
  { id: '{side}.heartRate', label: 'Heart rate', unit: 'bpm', kind: 'num', group: 'Bio', icon: 'Heart', perSide: true },
  { id: '{side}.hrv', label: 'HRV', unit: 'ms', kind: 'num', group: 'Bio', icon: 'Pulse', perSide: true },
  { id: '{side}.breathingRate', label: 'Breathing rate', unit: 'brpm', kind: 'num', group: 'Bio', icon: 'Wind', perSide: true },
  // Capacitive presence sensing (not temperature): per-zone body-contact load.
  // Back-testable from the downsampled cap_sense_frames history (see automations
  // loadSeries); the live zone matrix is replayable too but not a scalar signal.
  // Virtual occupancy sensor: 1 = a person is in bed, 0 = empty or a light load
  // (pet). Live-only — the classified signal has no history table.
  { id: '{side}.presence', label: 'Presence (person)', unit: '', kind: 'num', group: 'Presence', icon: 'Bed', perSide: true, max: 1, liveOnly: true },
  { id: '{side}.presence.zones', label: 'Occupied zones', unit: '', kind: 'num', group: 'Presence', icon: 'Bed', perSide: true, max: 3, liveOnly: true },
  { id: '{side}.cap.max', label: 'Bed pressure (peak)', unit: '', kind: 'num', group: 'Presence', icon: 'Activity', perSide: true },
  { id: '{side}.cap.mean', label: 'Bed pressure (avg)', unit: '', kind: 'num', group: 'Presence', icon: 'Activity', perSide: true },
  { id: '{side}.cap.spread', label: 'Pressure spread', unit: '', kind: 'num', group: 'Presence', icon: 'Activity', perSide: true },
  { id: 'water.low', label: 'Water low', unit: '', kind: 'num', group: 'System', icon: 'Droplet' },
]

export const AGGS = ['avg', 'max', 'min', 'sum', 'count'] as const
export type UiAgg = typeof AGGS[number]

/** Display operators (UI) ↔ engine CompareOp. */
export const UI_OPS = ['>', '≥', '<', '≤', '==', '≠'] as const
export type UiOp = typeof UI_OPS[number]
const UI_TO_OP: Record<UiOp, '>' | '>=' | '<' | '<=' | '==' | '!='> = { '>': '>', '≥': '>=', '<': '<', '≤': '<=', '==': '==', '≠': '!=' }
const OP_TO_UI: Record<string, UiOp> = { '>': '>', '>=': '≥', '<': '<', '<=': '≤', '==': '==', '!=': '≠' }

export const ACTIONS = [
  { id: 'setTemperature', label: 'Set temperature' },
  { id: 'setPower', label: 'Set power' },
  { id: 'notify', label: 'Notify' },
] as const

// ---------------------------------------------------------------------------
// Builder model
// ---------------------------------------------------------------------------

export type WhenSpec
  = | { type: 'agg', agg: UiAgg, signal: string, window: number, op: UiOp, value: number }
    | { type: 'cond', signal: string, op: UiOp, value: number }
    | { type: 'change', signal: string }
    | { type: 'time', between: [string, string] }

export type IfSpec
  = | { type: 'time', between: [string, string] }
    | { type: 'cond', signal: string, op: UiOp, value: number }

export type ThenSpec
  = | { action: 'setTemperature', delta?: number, revert?: number, expr?: string, clamp: [number, number] }
    | { action: 'setPower', on: boolean }
    | { action: 'notify', message: string }

export interface BuilderRule {
  id?: number
  name: string
  enabled: boolean
  mode: 'dryrun' | 'active'
  side: 'left' | 'right' | 'both'
  priority: number
  when: WhenSpec
  ifs: IfSpec[]
  then: ThenSpec[]
  cooldown: number // minutes
}

export const DEFAULT_CLAMP: [number, number] = [60, 75]

/** A fresh, valid blank rule for the editor. */
export function blankRule(): BuilderRule {
  return {
    name: 'New automation',
    enabled: true,
    mode: 'dryrun',
    side: 'both',
    priority: 0,
    when: { type: 'agg', agg: 'avg', signal: '{side}.movement', window: 10, op: '>', value: 200 },
    ifs: [{ type: 'time', between: ['23:00', '06:00'] }],
    then: [{ action: 'setTemperature', delta: -2, revert: 20, clamp: [...DEFAULT_CLAMP] }],
    cooldown: 30,
  }
}

// ---------------------------------------------------------------------------
// Side / signal-key resolution
// ---------------------------------------------------------------------------

function concreteSide(side: BuilderRule['side']): Side {
  return side === 'right' ? 'right' : 'left'
}

/** Resolve a `{side}.x` template to a concrete key using the rule side. */
export function resolveSignal(template: string, side: BuilderRule['side']): string {
  return template.replace('{side}', concreteSide(side))
}

/** Reverse: turn a concrete `left.x`/`right.x` back into `{side}.x` if it matches. */
function templatize(key: string, side: BuilderRule['side']): string {
  const s = concreteSide(side)
  return key.startsWith(`${s}.`) ? key.replace(`${s}.`, '{side}.') : key
}

// ---------------------------------------------------------------------------
// Expression parse / print (THEN expression mode)
// ---------------------------------------------------------------------------

const VAR_TO_SIGNAL: Record<string, string> = {
  ambient: 'ambient.temperature',
  current: '{side}.currentTemperature',
  target: '{side}.targetTemperature',
}
const SIGNAL_TO_VAR: Record<string, string> = {
  'ambient.temperature': 'ambient',
  '{side}.currentTemperature': 'current',
  '{side}.targetTemperature': 'target',
}

/** Parse "ambient + 3", "target - 2", "72", "current" → Expr (null if invalid). */
export function parseExpr(input: string, side: BuilderRule['side']): Expr | null {
  const s = input.trim()
  if (!s) return null
  // bare number
  if (/^-?\d+(\.\d+)?$/.test(s)) return { kind: 'literal', value: Number(s) }
  const m = /^([a-z]+)\s*(?:([+\-*/])\s*(-?\d+(?:\.\d+)?))?$/i.exec(s)
  if (!m) return null
  const varName = m[1].toLowerCase()
  const tmpl = VAR_TO_SIGNAL[varName]
  if (!tmpl) return null
  const signal: Expr = { kind: 'signal', signal: resolveSignal(tmpl, side) }
  if (!m[2]) return signal
  return { kind: 'binary', op: m[2] as '+' | '-' | '*' | '/', left: signal, right: { kind: 'literal', value: Number(m[3]) } }
}

/** Print an Expr back to the editor's variable syntax (best-effort). */
export function printExpr(e: Expr, side: BuilderRule['side']): string {
  switch (e.kind) {
    case 'literal':
      return String(e.value)
    case 'signal': {
      const t = templatize(e.signal, side)
      return SIGNAL_TO_VAR[t] ?? t
    }
    case 'binary':
      return `${printExpr(e.left, side)} ${e.op} ${printExpr(e.right, side)}`
    case 'clamp':
      return printExpr(e.value, side)
    default:
      return ''
  }
}

// ---------------------------------------------------------------------------
// builder → AST
// ---------------------------------------------------------------------------

export interface RuleAST {
  name: string
  enabled: boolean
  side: Side | null
  priority: number
  dryRun: boolean
  cooldownMin: number | null
  trigger: Trigger
  conditions: Condition
  actions: Action[]
}

function whenToTrigger(when: WhenSpec, side: BuilderRule['side']): Trigger {
  if (when.type === 'change') return { kind: 'signalChange', signal: resolveSignal(when.signal, side) }
  // agg / cond / time are all evaluated on the global tick; the time/threshold
  // lives in the condition tree.
  return { kind: 'tick', everyMin: 1 }
}

function whenToCondition(when: WhenSpec, side: BuilderRule['side']): Condition | null {
  switch (when.type) {
    case 'agg':
      return {
        kind: 'compare',
        op: UI_TO_OP[when.op],
        left: { kind: 'window', fn: when.agg, signal: resolveSignal(when.signal, side), lastMin: when.window },
        right: { kind: 'literal', value: when.value },
      }
    case 'cond':
      return {
        kind: 'compare',
        op: UI_TO_OP[when.op],
        left: { kind: 'signal', signal: resolveSignal(when.signal, side) },
        right: { kind: 'literal', value: when.value },
      }
    case 'time':
      return { kind: 'timeBetween', start: when.between[0], end: when.between[1] }
    case 'change':
      return null
  }
}

function ifToCondition(c: IfSpec, side: BuilderRule['side']): Condition {
  if (c.type === 'time') return { kind: 'timeBetween', start: c.between[0], end: c.between[1] }
  return {
    kind: 'compare',
    op: UI_TO_OP[c.op],
    left: { kind: 'signal', signal: resolveSignal(c.signal, side) },
    right: { kind: 'literal', value: c.value },
  }
}

function thenToAction(t: ThenSpec, side: BuilderRule['side']): Action {
  if (t.action === 'notify') return { kind: 'notify', message: t.message || 'Autopilot notification' }
  if (t.action === 'setPower') return { kind: 'setPower', on: t.on }
  // setTemperature — amount (delta) or expression
  let temp: Expr
  if (t.expr != null) {
    temp = parseExpr(t.expr, side) ?? { kind: 'literal', value: 72 }
  }
  else {
    const delta = t.delta ?? 0
    temp = delta === 0
      ? { kind: 'signal', signal: resolveSignal('{side}.currentTemperature', side) }
      : {
          kind: 'binary',
          op: delta < 0 ? '-' : '+',
          left: { kind: 'signal', signal: resolveSignal('{side}.currentTemperature', side) },
          right: { kind: 'literal', value: Math.abs(delta) },
        }
  }
  const action: Extract<Action, { kind: 'setTemperature' }> = {
    kind: 'setTemperature',
    temp,
    clamp: { min: t.clamp[0], max: t.clamp[1] },
  }
  if (t.expr == null && t.revert) action.durationSec = t.revert * 60
  return action
}

export function toAST(b: BuilderRule): RuleAST {
  const conds: Condition[] = []
  const whenCond = whenToCondition(b.when, b.side)
  if (whenCond) conds.push(whenCond)
  for (const c of b.ifs) conds.push(ifToCondition(c, b.side))
  return {
    name: b.name.trim() || 'Untitled automation',
    enabled: b.enabled,
    side: b.side === 'both' ? null : b.side,
    priority: b.priority,
    dryRun: b.mode === 'dryrun',
    cooldownMin: b.cooldown > 0 ? b.cooldown : null,
    trigger: whenToTrigger(b.when, b.side),
    conditions: { kind: 'and', conditions: conds },
    actions: b.then.map(t => thenToAction(t, b.side)),
  }
}

// ---------------------------------------------------------------------------
// AST → builder
// ---------------------------------------------------------------------------

function astSide(side: Side | null): BuilderRule['side'] {
  return side ?? 'both'
}

/** Compares whose left is a window aggregate or plain signal, with literal right. */
function asThresholdCompare(c: Condition): { signal: string, windowed: boolean, agg?: UiAgg, window?: number, op: UiOp, value: number } | null {
  if (c.kind !== 'compare') return null
  const right = c.right.kind === 'literal' ? c.right.value : null
  if (right == null) return null
  const op = OP_TO_UI[c.op] ?? '>'
  if (c.left.kind === 'window') {
    return { signal: c.left.signal, windowed: true, agg: c.left.fn as UiAgg, window: c.left.lastMin, op, value: right }
  }
  if (c.left.kind === 'signal') {
    return { signal: c.left.signal, windowed: false, op, value: right }
  }
  return null
}

export function fromAST(row: RuleAST & { id?: number }): BuilderRule {
  const side = astSide(row.side)
  const conds = row.conditions.kind === 'and' ? row.conditions.conditions : [row.conditions]

  // Pull out a time-window condition and the first threshold compare.
  const timeIdx = conds.findIndex(c => c.kind === 'timeBetween')
  const time = timeIdx >= 0 ? conds[timeIdx] : null
  const compares = conds.filter((c): c is Extract<Condition, { kind: 'compare' }> => c.kind === 'compare')

  // WHEN
  let when: WhenSpec
  let consumedCompare: Condition | null = null
  if (row.trigger.kind === 'signalChange') {
    when = { type: 'change', signal: templatize(row.trigger.signal, side) }
  }
  else if (compares.length > 0 && asThresholdCompare(compares[0])) {
    const t = asThresholdCompare(compares[0]) as NonNullable<ReturnType<typeof asThresholdCompare>>
    consumedCompare = compares[0]
    when = t.windowed
      ? { type: 'agg', agg: t.agg ?? 'avg', signal: templatize(t.signal, side), window: t.window ?? 10, op: t.op, value: t.value }
      : { type: 'cond', signal: templatize(t.signal, side), op: t.op, value: t.value }
  }
  else if (time && time.kind === 'timeBetween') {
    when = { type: 'time', between: [time.start, time.end] }
  }
  else {
    when = { type: 'cond', signal: templatize('{side}.movement', side), op: '>', value: 200 }
  }

  // IFs: every condition not consumed by WHEN.
  const ifs: IfSpec[] = []
  for (const c of conds) {
    if (c === consumedCompare) continue
    if (c.kind === 'timeBetween') {
      if (when.type === 'time' && c.start === when.between[0] && c.end === when.between[1]) continue
      ifs.push({ type: 'time', between: [c.start, c.end] })
    }
    else if (c.kind === 'compare') {
      const t = asThresholdCompare(c)
      if (t && !t.windowed) ifs.push({ type: 'cond', signal: templatize(t.signal, side), op: t.op, value: t.value })
    }
  }

  // THEN
  const then: ThenSpec[] = row.actions.map((a): ThenSpec => {
    if (a.kind === 'notify') return { action: 'notify', message: a.message }
    if (a.kind === 'setPower') return { action: 'setPower', on: a.on }
    const clamp: [number, number] = a.clamp ? [a.clamp.min, a.clamp.max] : [...DEFAULT_CLAMP]
    // Recognise the "currentTemperature ± n" delta shape; else expose as expression.
    const t = a.temp
    // Zero delta is encoded by toAST as a bare currentTemperature signal.
    if (t.kind === 'signal' && t.signal === resolveSignal('{side}.currentTemperature', side)) {
      return {
        action: 'setTemperature',
        delta: 0,
        revert: a.durationSec ? Math.round(a.durationSec / 60) : undefined,
        clamp,
      }
    }
    if (t.kind === 'binary' && t.left.kind === 'signal'
      && t.left.signal === resolveSignal('{side}.currentTemperature', side)
      && t.right.kind === 'literal' && (t.op === '+' || t.op === '-')) {
      return {
        action: 'setTemperature',
        delta: (t.op === '-' ? -1 : 1) * t.right.value,
        revert: a.durationSec ? Math.round(a.durationSec / 60) : undefined,
        clamp,
      }
    }
    return { action: 'setTemperature', expr: printExpr(t, side), clamp }
  })

  return {
    id: row.id,
    name: row.name,
    enabled: row.enabled,
    mode: row.dryRun ? 'dryrun' : 'active',
    side,
    priority: row.priority,
    when,
    ifs,
    then: then.length ? then : [{ action: 'notify', message: '' }],
    cooldown: row.cooldownMin ?? 0,
  }
}

// ---------------------------------------------------------------------------
// Natural-language sentence
// ---------------------------------------------------------------------------

export interface SentenceChunk { text: string, hot?: boolean, mono?: boolean }

export function sigLabel(id: string): string {
  const base = id.replace('{side}.', '')
  const s = SIGNALS.find(x => x.id === id || x.id === `{side}.${base}`)
  return s ? s.label : base
}
function sigDef(id: string): SignalDef | undefined {
  const templ = id.replace(/^(left|right)\./, '{side}.')
  return SIGNALS.find(x => x.id === id || x.id === templ)
}

/** Unit suffix for a signal; temperature signals follow the user's unit. */
export function sigUnit(id: string, unit: TempUnit = 'F'): string {
  const s = sigDef(id)
  if (!s) return ''
  return s.temp ? `°${unit}` : s.unit
}

const round2 = (v: number) => Math.round(v * 100) / 100

/** A whole-degree-ish °F difference in the user's unit (1.8°F → 1°C). */
export function tempDeltaToDisplay(deltaF: number, unit: TempUnit): number {
  return unit === 'C' ? round2((deltaF * 5) / 9) : deltaF
}

/** A difference typed in the user's unit, back to °F for storage. */
export function tempDeltaFromDisplay(delta: number, unit: TempUnit): number {
  return unit === 'C' ? round2((delta * 9) / 5) : delta
}

/** An absolute °F temperature in the user's unit. */
export function tempToDisplay(f: number, unit: TempUnit): number {
  return unit === 'C' ? round2(toC(f)) : f
}

/** An absolute temperature typed in the user's unit, back to °F for storage. */
export function tempFromDisplay(v: number, unit: TempUnit): number {
  return unit === 'C' ? round2(toF(v)) : v
}

/** A signal's stored value (°F for temperatures) in the user's unit; others pass through. */
export function sigValueToDisplay(id: string, value: number, unit: TempUnit): number {
  const kind = sigDef(id)?.temp
  if (kind === 'abs') return tempToDisplay(value, unit)
  if (kind === 'delta') return tempDeltaToDisplay(value, unit)
  return value
}

/** A value typed for a signal in the user's unit, back to the stored unit. */
export function sigValueFromDisplay(id: string, value: number, unit: TempUnit): number {
  const kind = sigDef(id)?.temp
  if (kind === 'abs') return tempFromDisplay(value, unit)
  if (kind === 'delta') return tempDeltaFromDisplay(value, unit)
  return value
}

/** Rounded for reading: whole numbers past 100, one decimal below. */
function fmtNum(v: number): string {
  return Math.abs(v) >= 100 ? String(Math.round(v)) : String(Math.round(v * 10) / 10)
}

/**
 * A windowed sum of absolute temperatures can't convert as one reading (each
 * sample carries the 32° offset), and a count isn't a temperature at all, so
 * both stay as stored: sums read in °F, counts are unitless.
 */
function convertsAsReading(agg: string | undefined): boolean {
  return agg !== 'sum' && agg !== 'count'
}

/** A compared value (optionally a window aggregate) in the user's unit. */
export function aggValueToDisplay(id: string, agg: string | undefined, value: number, unit: TempUnit): number {
  return convertsAsReading(agg) ? sigValueToDisplay(id, value, unit) : value
}

/** A compared value typed in the user's unit, back to the stored unit. */
export function aggValueFromDisplay(id: string, agg: string | undefined, value: number, unit: TempUnit): number {
  return convertsAsReading(agg) ? sigValueFromDisplay(id, value, unit) : value
}

/** Unit suffix for a compared value: sums stay °F, counts have none. */
export function aggUnit(id: string, agg: string | undefined, unit: TempUnit): string {
  if (agg === 'count') return ''
  return sigUnit(id, agg === 'sum' ? 'F' : unit)
}

/**
 * Text for a compared value: temperatures that were converted read rounded,
 * anything else keeps the precision the rule compares against.
 */
export function fmtCompared(id: string, agg: string | undefined, value: number, unit: TempUnit): string {
  const shown = aggValueToDisplay(id, agg, value, unit)
  return `${shown === value ? String(value) : fmtNum(shown)}${aggUnit(id, agg, unit)}`
}

/** A clamp bound in whole display degrees (whole °C for Celsius). */
export function clampToDisplay(f: number, unit: TempUnit): number {
  return unit === 'C' ? Math.round(toC(f)) : f
}

/** A clamp bound typed in the user's unit, as the whole °F the server requires. */
export function clampFromDisplay(v: number, unit: TempUnit): number {
  return Math.round(unit === 'C' ? toF(v) : v)
}

function opWord(op: UiOp): string {
  return ({ '>': 'rises above', '≥': 'is at least', '<': 'drops below', '≤': 'is at most', '==': 'equals', '≠': 'differs from' } as Record<UiOp, string>)[op]
}

export function fmtClock(hhmm: string, timeFormat: TimeFormat = '12h'): string {
  if (timeFormat === '24h') return hhmm
  const [h, m] = hhmm.split(':').map(Number)
  const ap = h < 12 ? 'am' : 'pm'
  let hh = h % 12
  if (hh === 0) hh = 12
  return `${hh}${m ? `:${String(m).padStart(2, '0')}` : ''}${ap}`
}

/** Assemble the plain-English "reads as" sentence with highlightable spans. */
export function buildSentence(r: BuilderRule, timeFormat: TimeFormat = '12h', unit: TempUnit = 'F'): SentenceChunk[] {
  const out: SentenceChunk[] = []
  const val = (id: string, v: number, agg?: string) => fmtCompared(id, agg, v, unit)
  const sideShort = r.side === 'both' ? '' : `${r.side}-side `
  out.push({ text: 'When ' })
  const w = r.when
  if (w.type === 'agg') {
    out.push({ text: `${sideShort}${sigLabel(w.signal).toLowerCase()} `, hot: true })
    out.push({ text: `${w.agg === 'avg' ? 'averages' : w.agg} ` })
    out.push({ text: `${opWord(w.op)} ${val(w.signal, w.value, w.agg)}`, hot: true })
    out.push({ text: ` over the last ` })
    out.push({ text: `${w.window} min`, hot: true })
  }
  else if (w.type === 'cond') {
    out.push({ text: `${sideShort}${sigLabel(w.signal).toLowerCase()} `, hot: true })
    out.push({ text: `${opWord(w.op)} ${val(w.signal, w.value)}`, hot: true })
  }
  else if (w.type === 'change') {
    out.push({ text: `${sideShort}${sigLabel(w.signal).toLowerCase()} `, hot: true })
    out.push({ text: `changes`, hot: true })
  }
  else {
    out.push({ text: `the clock reaches ` })
    out.push({ text: `${fmtClock(w.between[0], timeFormat)}–${fmtClock(w.between[1], timeFormat)}`, hot: true })
  }
  for (const c of r.ifs) {
    out.push({ text: ', and ' })
    if (c.type === 'time') out.push({ text: `it's between ${fmtClock(c.between[0], timeFormat)}–${fmtClock(c.between[1], timeFormat)}`, hot: true })
    else out.push({ text: `${sigLabel(c.signal).toLowerCase()} ${opWord(c.op)} ${val(c.signal, c.value)}`, hot: true })
  }
  out.push({ text: ', ' })
  r.then.forEach((a, i) => {
    if (i) out.push({ text: ' and ' })
    if (a.action === 'setTemperature') {
      if (a.expr != null) {
        out.push({ text: `set temperature to ` })
        out.push({ text: a.expr, hot: true, mono: true })
        out.push({ text: ` (${unit === 'C' ? 'expression in °F, ' : ''}clamped ${clampToDisplay(a.clamp[0], unit)}–${clampToDisplay(a.clamp[1], unit)}°${unit})` })
      }
      else {
        const delta = a.delta ?? 0
        out.push({ text: `${delta < 0 ? 'lower' : 'raise'} temperature by ` })
        out.push({ text: `${fmtNum(tempDeltaToDisplay(Math.abs(delta), unit))}°${unit}`, hot: true })
        if (a.revert) out.push({ text: ` for ${a.revert} min then revert` })
      }
    }
    else if (a.action === 'notify') {
      out.push({ text: `send a notification` })
    }
    else {
      out.push({ text: `turn power ${a.on ? 'on' : 'off'}`, hot: true })
    }
  })
  if (r.cooldown) {
    out.push({ text: `. Then wait ` })
    out.push({ text: `${r.cooldown} min`, hot: true })
    out.push({ text: ` before firing again` })
  }
  out.push({ text: '.' })
  return out
}

// ---------------------------------------------------------------------------
// Live signals + templates
// ---------------------------------------------------------------------------

/**
 * Signals the engine reads live today (ADR 0023): per-side temperature/level,
 * presence and water.low. Other biometric, ambient and enum signals are
 * backtest only, so a rule reading them can never fire on the bed yet.
 */
export const LIVE_SIGNALS: ReadonlySet<string> = new Set([
  '{side}.currentTemperature',
  '{side}.targetTemperature',
  '{side}.currentLevel',
  '{side}.presence',
  '{side}.presence.zones',
  'water.low',
])

/** Signal ids (templated) a rule's WHEN/IF read, in first-seen order. */
export function ruleSignals(r: BuilderRule): string[] {
  const out: string[] = []
  const add = (s: string) => {
    if (!out.includes(s)) out.push(s)
  }
  if (r.when.type !== 'time') add(r.when.signal)
  for (const c of r.ifs) if (c.type === 'cond') add(c.signal)
  return out
}

/** Lower-cased labels of the signals a rule reads that have no live source. */
export function missingLiveSignals(r: BuilderRule): string[] {
  return ruleSignals(r).filter(s => !LIVE_SIGNALS.has(s)).map(s => sigLabel(s).toLowerCase())
}

export type TemplateId = 'hold-room' | 'restless' | 'water-low'

export interface RuleTemplate {
  id: TemplateId
  title: string
  description: string
  rule: () => BuilderRule
}

export const TEMPLATES: readonly RuleTemplate[] = [
  {
    id: 'hold-room',
    title: 'Hold room +3°F',
    description: 'Between 11 PM and 6 AM, keep the bed 3°F above room temperature.',
    rule: () => ({
      ...blankRule(),
      name: 'Hold room +3°F',
      when: { type: 'time', between: ['23:00', '06:00'] },
      ifs: [],
      then: [{ action: 'setTemperature', expr: 'ambient + 3', clamp: [60, 85] }],
      cooldown: 0,
    }),
  },
  {
    id: 'restless',
    title: 'Cool when restless',
    description: 'If movement stays high for 10 minutes, lower the bed 2°F for 20 minutes.',
    rule: () => ({
      ...blankRule(),
      name: 'Cool when restless',
      when: { type: 'agg', agg: 'avg', signal: '{side}.movement', window: 10, op: '>', value: 200 },
      ifs: [],
      then: [{ action: 'setTemperature', delta: -2, revert: 20, clamp: [...DEFAULT_CLAMP] }],
      cooldown: 30,
    }),
  },
  {
    id: 'water-low',
    title: 'Tell me when water is low',
    description: 'Send a notification when the water tank reads low.',
    rule: () => ({
      ...blankRule(),
      name: 'Tell me when water is low',
      when: { type: 'change', signal: 'water.low' },
      ifs: [{ type: 'cond', signal: 'water.low', op: '==', value: 1 }],
      then: [{ action: 'notify', message: 'The water tank is low.' }],
      cooldown: 0,
    }),
  },
]

/** A template's prefilled rule, or null for an unknown id. */
export function templateRule(id: string | null | undefined, unit: TempUnit = 'F'): BuilderRule | null {
  const rule = TEMPLATES.find(t => t.id === id)?.rule()
  return rule ? { ...rule, name: localizeTempText(rule.name, unit) } : null
}

/** Template copy's "3°F" differences in the user's unit ("1.7°C"). */
export function localizeTempText(text: string, unit: TempUnit): string {
  if (unit === 'F') return text
  return text.replace(/(\d+(?:\.\d+)?)°F/g, (_, n: string) => `${fmtNum(tempDeltaToDisplay(Number(n), unit))}°C`)
}
