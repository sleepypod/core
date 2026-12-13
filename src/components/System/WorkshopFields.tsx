import { useState } from 'react'
import { Button } from '@/src/components/ds'
import { bufferStats, editedPaths, fieldRows, fieldText, isBuffer, makeBuffer, parseFieldText, parseSamples, setField, type BufferShape } from './workshopLogic'

type Frame = Record<string, unknown>

const HINTS: Record<string, string> = {
  ts: 'replaced with the current time while streaming',
  freq: 'Hz',
}

const INPUT = 'w-full rounded-lg border border-line-2 bg-transparent px-2.5 py-1.5 font-mono text-xs outline-none focus-visible:border-fg'

/** A sample buffer drawn small: one point per pixel column at most. */
function Sparkline({ values, className }: { values: number[], className: string }) {
  const { min, max } = bufferStats(values)
  const step = Math.ceil(values.length / 120)
  const picked = values.filter((_, i) => i % step === 0)
  const points = picked.map((v, i) => `${(i / Math.max(1, picked.length - 1) * 120).toFixed(1)},${(max === min ? 10 : 18 - (v - min) / (max - min) * 16).toFixed(1)}`)
  return (
    <svg viewBox="0 0 120 20" className={`h-5 w-[120px] shrink-0 ${className}`} aria-hidden>
      <polyline points={points.join(' ')} fill="none" stroke="currentColor" strokeWidth="1" />
    </svg>
  )
}

/**
 * A record as one row per field. A sample buffer collapses to a sparkline
 * with its length and range, and is replaced whole (flat, sine, step, or
 * pasted values) instead of edited sample by sample.
 */
export function WorkshopFields({ record, capture, onChange }: {
  record: Frame
  capture: Frame
  onChange: (record: Frame) => void
}) {
  const [pasting, setPasting] = useState<{ path: string, text: string } | null>(null)
  const edited = new Set(editedPaths(record, capture))
  const captured = new Map(fieldRows(capture).map(r => [r.path.join('.'), r.value]))

  return (
    <div className="flex flex-col">
      {fieldRows(record).map(({ path, value }) => {
        const name = path.join('.')
        const isEdited = edited.has(name)
        const was = captured.get(name)
        return (
          <div key={name} className={`flex flex-wrap items-center gap-x-3 gap-y-1.5 border-t border-line px-[18px] py-2 ${isEdited ? 'bg-active' : ''}`}>
            <label htmlFor={`workshop-field-${name}`} className={`w-32 shrink-0 break-all font-mono text-xs ${isEdited ? 'text-cool' : 'text-fg-2'}`}>{name}</label>
            {isBuffer(value)
              ? (
                  <>
                    <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border border-line-2 px-2.5 py-1.5 font-mono text-xs">
                      <Sparkline values={value} className={name.startsWith('right') ? 'text-warm' : 'text-cool'} />
                      <span>{`${value.length.toLocaleString()} samples`}</span>
                      <span className="text-fg-2">{`min ${bufferStats(value).min} · max ${bufferStats(value).max}`}</span>
                      {isEdited && <span className="text-cool">edited</span>}
                    </div>
                    <select
                      id={`workshop-field-${name}`}
                      aria-label={`Replace ${name}`}
                      value=""
                      onChange={(e) => {
                        if (e.target.value === 'paste') setPasting({ path: name, text: '' })
                        else if (e.target.value) onChange(setField(record, path, makeBuffer(e.target.value as BufferShape, value)))
                      }}
                      className="cursor-pointer rounded-ctl border border-line-2 bg-transparent px-2.5 py-1.5 text-xs outline-none"
                    >
                      <option value="">Replace buffer</option>
                      <option value="flat">Flat</option>
                      <option value="sine">Sine</option>
                      <option value="step">Step</option>
                      <option value="paste">Paste values</option>
                    </select>
                    {pasting?.path === name && (
                      <div className="flex basis-full flex-col gap-1.5">
                        <textarea
                          aria-label={`Values for ${name}`}
                          value={pasting.text}
                          onChange={e => setPasting({ path: name, text: e.target.value })}
                          placeholder="Numbers separated by commas or spaces"
                          spellCheck={false}
                          className={`${INPUT} h-20 resize-y`}
                        />
                        <div className="flex gap-2">
                          <Button
                            size="sm"
                            disabled={!parseSamples(pasting.text)}
                            onClick={() => {
                              onChange(setField(record, path, parseSamples(pasting.text)))
                              setPasting(null)
                            }}
                          >
                            Use these values
                          </Button>
                          <Button size="sm" variant="ghost" onClick={() => setPasting(null)}>Cancel</Button>
                        </div>
                      </div>
                    )}
                  </>
                )
              : (
                  <>
                    <input
                      id={`workshop-field-${name}`}
                      value={fieldText(value)}
                      onChange={e => onChange(setField(record, path, parseFieldText(e.target.value)))}
                      spellCheck={false}
                      className={`${INPUT} max-w-64 flex-1 ${typeof value === 'string' ? 'text-ok' : 'text-warm'} ${isEdited ? 'border-cool' : ''}`}
                    />
                    <span className={`min-w-0 break-all text-xs ${isEdited ? 'text-cool' : 'text-fg-2'}`}>
                      {[HINTS[name], isEdited && (was === undefined ? 'added' : `edited, capture was ${fieldText(was)}`)].filter(Boolean).join(' · ')}
                    </span>
                  </>
                )}
          </div>
        )
      })}
    </div>
  )
}
