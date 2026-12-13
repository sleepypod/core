import type { inferRouterOutputs } from '@trpc/server'
import type { AppRouter } from '@/src/server/routers/app'
import { StatusDot } from '@/src/components/ds'
import { formatRate, listPaths, shapeVerdict } from './workshopLogic'

type Workshop = inferRouterOutputs<AppRouter>['workshop']
type Result = Workshop['decode'][number]

export interface CoverageRow {
  key: string
  label: string
  /** Undefined until the record has been decoded. */
  result: Result | undefined
}

const CELL = 'px-2 py-1.5 align-top'

/**
 * One row per record of the pairing, saying how much of it the app
 * understands. `rates` is given only for this pod's own stream.
 */
export function WorkshopCoverage({ rows, rates, selected, onSelect }: {
  rows: CoverageRow[]
  rates?: Workshop['catalog']['live']['rates']
  selected: string
  onSelect: (key: string) => void
}) {
  const matched = rows.filter(r => r.result?.coverage?.known && shapeVerdict(r.result.coverage.match).ok).length
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3">
        <span className="text-[13px] font-medium">Coverage</span>
        <span className="text-xs text-fg-2">{`${matched} of ${rows.length} records are a known type with a captured shape`}</span>
      </div>
      <div className="overflow-x-auto rounded-lg border border-line-2">
        <table className="w-full min-w-[720px] border-collapse text-left text-xs">
          <thead className="text-fg-2">
            <tr>
              <th className={`${CELL} font-normal`}>Record</th>
              {rates && <th className={`${CELL} font-normal`}>Arrives</th>}
              <th className={`${CELL} font-normal`}>Shape</th>
              <th className={`${CELL} font-normal`}>Fields the app ignores</th>
              <th className={`${CELL} font-normal`}>Sensor values</th>
              <th className={`${CELL} font-normal`}>Card</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(({ key, label, result }) => {
              const coverage = result?.coverage
              const shape = coverage ? shapeVerdict(coverage.match) : null
              const spans = Object.entries(coverage?.spans ?? {})
              return (
                <tr key={key} className={`border-t border-line-2 ${key === selected ? 'bg-active' : ''}`}>
                  <td className={CELL}>
                    <button type="button" className="text-left font-medium underline-offset-2 hover:underline" aria-current={key === selected} onClick={() => onSelect(key)}>
                      {label}
                    </button>
                    {coverage && coverage.type !== label && <div className="font-mono text-fg-2">{coverage.type}</div>}
                    {coverage && !coverage.known && <StatusDot tone="warn" label="Unknown type: broadcast, not ingested" className="whitespace-normal" />}
                  </td>
                  {rates && <td className={`${CELL} whitespace-nowrap`}>{formatRate(rates[String(result?.broadcast[0]?.type)])}</td>}
                  {!coverage || !shape
                    ? <td className={`${CELL} text-fg-2`} colSpan={4}>{result ? result.error ?? 'Nothing decoded' : 'Decoding…'}</td>
                    : (
                        <>
                          <td className={CELL}>
                            <StatusDot tone={shape.ok ? 'ok' : 'warn'} label={shape.text} className="whitespace-normal" />
                            {shape.details.map(line => <div key={line} className="break-words font-mono text-fg-2">{line}</div>)}
                          </td>
                          <td className={`${CELL} break-words font-mono text-fg-2`}>
                            {coverage.unread === null ? 'Read whole' : coverage.unread.length === 0 ? 'None' : listPaths(coverage.unread)}
                          </td>
                          <td className={`${CELL} break-words font-mono text-fg-2`}>
                            {coverage.noSensor.length > 0 && <div>{`No sensor: ${listPaths(coverage.noSensor)}`}</div>}
                            {spans.map(([path, span]) => <div key={path}>{`${path} spans ${span.toLocaleString()} counts`}</div>)}
                            {coverage.noSensor.length === 0 && spans.length === 0 && 'All present'}
                          </td>
                          <td className={`${CELL} whitespace-nowrap`}>{coverage.renderedBy ?? <span className="text-fg-2">None here</span>}</td>
                        </>
                      )}
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
    </div>
  )
}
