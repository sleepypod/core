import { Fragment, useMemo, useState } from 'react'
import { ArrowRight } from 'lucide-react'
import { formatPayload, stageFields, tokenizeJson, type JsonToken } from './workshopLogic'

type Frame = Record<string, unknown>

const TOKEN_CLASS: Record<JsonToken['kind'], string> = {
  key: 'text-fg',
  string: 'text-[var(--status-ok)]',
  number: 'text-[var(--accent-warm)]',
  literal: 'text-[var(--accent-cool)]',
  plain: 'text-fg-2',
}

function Json({ frames }: { frames: Frame[] }) {
  const tokens = useMemo(() => tokenizeJson(frames.map(formatPayload).join('\n')), [frames])
  return (
    <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-active p-3 font-mono text-xs">
      {tokens.map((t, i) => <span key={i} className={TOKEN_CLASS[t.kind]}>{t.text}</span>)}
    </pre>
  )
}

/**
 * A record's journey in three cards: as the firmware sends it, as the stream
 * broadcasts it, and as the web app reads it. Each later card lists the
 * fields that differ from the one before, so a conversion is visible without
 * comparing JSON by eye.
 */
export function WorkshopStages({ record, broadcast, normalized, wireBytes }: {
  record: Frame
  broadcast: Frame[]
  normalized: Frame[]
  wireBytes: number
}) {
  const [raw, setRaw] = useState<number | null>(null)
  const stages = [
    { title: 'Firmware record', via: null, frames: [record], before: null, same: '' },
    { title: 'Broadcast frame', via: 'stream decode', frames: broadcast, before: [record], same: 'Sent as it is' },
    { title: 'Web app reads', via: 'normalizeFrame', frames: normalized, before: broadcast, same: 'Read as it is' },
  ]
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3">
        <span className="text-[15px] font-medium">What happens to this record</span>
        <span className="text-xs text-fg-2">{`${wireBytes.toLocaleString()} bytes as CBOR on the wire`}</span>
      </div>
      <div className="flex flex-col gap-2 @min-[640px]:flex-row @min-[640px]:items-stretch">
        {stages.map((stage, i) => {
          const { fields, changes } = stageFields(stage.frames, stage.before)
          return (
            <Fragment key={stage.title}>
              {stage.via && (
                <div className="flex shrink-0 items-center gap-1.5 font-mono text-[11px] text-fg-2 @min-[640px]:flex-col @min-[640px]:justify-center">
                  {stage.via}
                  <ArrowRight size={14} className="rotate-90 @min-[640px]:rotate-0" />
                </div>
              )}
              <div className={`flex min-w-0 flex-1 flex-col gap-1.5 rounded-lg border p-3 ${changes > 0 ? 'border-cool' : 'border-line-2'}`}>
                <span className="sp-label">{`${i + 1} · ${stage.title}`}</span>
                {stage.before && changes === 0 && <span className="text-xs text-fg-2">{stage.same}</span>}
                {fields.map(f => (
                  <div key={f.path} className={`break-all font-mono text-xs ${f.changed ? 'rounded bg-active px-1' : ''}`}>
                    <span className="text-fg">{f.path}</span>
                    {' '}
                    <span className={f.changed ? 'text-cool' : 'text-warm'}>{f.text}</span>
                  </div>
                ))}
                {changes > fields.length && <span className="text-xs text-fg-2">{`+${changes - fields.length} more changed`}</span>}
                <button type="button" className="mt-auto self-start pt-1 text-xs text-cool underline underline-offset-2" aria-expanded={raw === i} onClick={() => setRaw(raw === i ? null : i)}>
                  {raw === i ? 'Hide raw' : 'View raw'}
                </button>
              </div>
            </Fragment>
          )
        })}
      </div>
      {raw !== null && <Json frames={stages[raw].frames} />}
    </div>
  )
}
