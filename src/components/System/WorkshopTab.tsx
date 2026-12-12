'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import { FlaskConical, RotateCcw } from 'lucide-react'
import type { inferRouterOutputs } from '@trpc/server'
import type { AppRouter } from '@/src/server/routers/app'
import { trpc } from '@/src/utils/trpc'
import { setSensorStreamSource } from '@/src/hooks/useSensorStream'
import { Button, Card, CardHeader, InlineError, SectionLabel, SelectValue, Skeleton } from '@/src/components/ds'
import { BedTempMatrix } from '@/src/components/Sensors/BedTempMatrix'
import { FreezerHealthCard } from '@/src/components/Sensors/FreezerHealthCard'
import { PiezoWaveform } from '@/src/components/Sensors/PiezoWaveform'
import { PresenceCard } from '@/src/components/Sensors/PresenceCard'
import { formatPayload, parsePayload, streamFrames, tokenizeJson, type JsonToken } from './workshopLogic'
import { createWorkshopSocket } from './workshopSocket'

type Decoded = inferRouterOutputs<AppRouter>['workshop']['decode']

/** Id the server gives this pod's own hub and cover (payloadWorkshop LIVE_SOURCE). */
const LIVE = 'live'

const TOKEN_CLASS: Record<JsonToken['kind'], string> = {
  key: 'text-fg',
  string: 'text-[var(--status-ok)]',
  number: 'text-[var(--accent-warm)]',
  literal: 'text-[var(--accent-cool)]',
  plain: 'text-fg-2',
}

function Pane({ title, hint, json }: { title: string, hint: string, json: string }) {
  const tokens = useMemo(() => tokenizeJson(json), [json])
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3">
        <span className="text-[13px] font-medium">{title}</span>
        <span className="text-xs text-fg-2">{hint}</span>
      </div>
      <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-active p-3 font-mono text-xs">
        {tokens.map((t, i) => <span key={i} className={TOKEN_CLASS[t.kind]}>{t.text}</span>)}
      </pre>
    </div>
  )
}

/**
 * Payload workshop: pick a hub and a cover, edit their field records, and the
 * sensor cards below render them as if that hardware were streaming. While
 * the tab is open the app's sensor stream comes from these records, not the pod.
 */
export function WorkshopTab() {
  const catalog = trpc.workshop.catalog.useQuery({}, { staleTime: Infinity, refetchOnWindowFocus: false })
  const { mutate } = trpc.workshop.decode.useMutation()
  const [hubId, setHubId] = useState<string | null>(null)
  const [coverId, setCoverId] = useState<string | null>(null)
  const [recordKey, setRecordKey] = useState<string | null>(null)
  // Edited text per record; a record absent here shows its capture.
  const [edits, setEdits] = useState<Record<string, string>>({})

  const hub = catalog.data?.hubs.find(h => h.id === hubId) ?? catalog.data?.hubs[0]
  const cover = catalog.data?.covers.find(c => c.id === coverId) ?? catalog.data?.covers[0]
  const records = useMemo(() => [
    ...(cover?.records ?? []).map(r => ({ key: `cover:${r.id}`, label: r.label, source: formatPayload(r.record) })),
    ...(hub?.records ?? []).map(r => ({ key: `hub:${r.id}`, label: r.label, source: formatPayload(r.record) })),
  ], [cover, hub])
  const selectedIndex = Math.max(0, records.findIndex(r => r.key === recordKey))
  const selected = records[selectedIndex]
  const parsed = useMemo(() => records.map(r => parsePayload(edits[r.key] ?? r.source)), [records, edits])

  // Results are kept with the records they answer, so a pairing change never shows the last pairing's frames.
  const [decoded, setDecoded] = useState<{ records: typeof records, results: Decoded } | null>(null)
  const results = decoded?.records === records ? decoded.results : undefined

  useEffect(() => {
    if (records.length === 0) return
    const payload = parsed.map(p => 'error' in p ? {} : p.record)
    const timer = setTimeout(() => mutate({ records: payload }, { onSuccess: r => setDecoded({ records, results: r }) }), 250)
    return () => clearTimeout(timer)
  }, [mutate, parsed, records])

  const frames = useRef<Array<Record<string, unknown>>>([])
  useEffect(() => {
    frames.current = results ? streamFrames(results, selectedIndex) : []
  }, [results, selectedIndex])

  // A new pairing restarts the stream so no frame type from the last one lingers on a card.
  const pairing = hub && cover ? `${hub.id}/${cover.id}` : null
  useEffect(() => {
    if (!pairing) return
    frames.current = []
    setSensorStreamSource(() => createWorkshopSocket(() => frames.current))
  }, [pairing])
  useEffect(() => () => setSensorStreamSource(null), [])

  if (catalog.isLoading) return <Skeleton className="h-64 rounded-card" />
  if (!hub || !cover || !selected) return <InlineError>{catalog.error?.message ?? 'No payloads available'}</InlineError>

  const choose = (set: (id: string) => void, other: (id: string) => void) => (id: string) => {
    set(id)
    // This pod's hub and cover come as a pair.
    if (id === LIVE && catalog.data?.hubs.some(h => h.id === LIVE) && catalog.data.covers.some(c => c.id === LIVE)) other(LIVE)
    setRecordKey(null)
    setEdits({})
  }
  const text = edits[selected.key] ?? selected.source
  const current = parsed[selectedIndex]
  const result = results?.[selectedIndex]
  const problem = 'error' in current ? current.error : result?.error
  const unchanged = result && !('error' in current) && JSON.stringify(result.broadcast) === JSON.stringify([current.record])

  return (
    <div className="flex flex-col gap-3.5">
      <Card>
        <CardHeader
          icon={FlaskConical}
          title="Payload workshop"
          subtitle="Edit a field record and the cards below render it as if that hardware were streaming. While this tab is open, the sensor stream comes from these records, not from the pod. Nothing is stored or sent to the pod."
        />
        <div className="mt-4 flex flex-wrap items-center gap-2">
          <SelectValue
            label="Hub"
            value={hub.id}
            options={(catalog.data?.hubs ?? []).map(h => ({ value: h.id, label: h.label }))}
            onChange={choose(setHubId, setCoverId)}
          />
          <SelectValue
            label="Cover"
            value={cover.id}
            options={(catalog.data?.covers ?? []).map(c => ({ value: c.id, label: c.label }))}
            onChange={choose(setCoverId, setHubId)}
          />
          <SelectValue
            label="Record"
            value={selected.key}
            options={records.map(r => ({ value: r.key, label: r.label }))}
            onChange={setRecordKey}
          />
          <Button
            size="sm"
            icon={RotateCcw}
            disabled={!(selected.key in edits) || text === selected.source}
            onClick={() => setEdits(prev => Object.fromEntries(Object.entries(prev).filter(([key]) => key !== selected.key)))}
          >
            Reset
          </Button>
        </div>
        <p className="mt-2 text-xs text-fg-2 text-pretty">
          {`Cover: ${cover.note} Hub: ${hub.note}`}
          {hub.capture !== cover.capture && ' This hub and cover were not captured together, so the pairing is assembled from two captures.'}
        </p>

        <div className="mt-4 grid grid-cols-1 gap-4 min-[900px]:grid-cols-2">
          <div className="flex min-w-0 flex-col gap-1.5">
            <div className="flex flex-wrap items-baseline justify-between gap-x-3">
              <label htmlFor="workshop-payload" className="text-[13px] font-medium">Firmware record</label>
              <span className="text-xs text-fg-2">Sample buffers are shown as number arrays</span>
            </div>
            <textarea
              id="workshop-payload"
              value={text}
              onChange={e => setEdits(prev => ({ ...prev, [selected.key]: e.target.value }))}
              spellCheck={false}
              aria-invalid={'error' in current}
              className="h-96 w-full resize-y rounded-lg border border-line-2 bg-transparent p-3 font-mono text-xs outline-none focus-visible:border-fg"
            />
          </div>
          <div className={`flex min-w-0 flex-col gap-4 ${problem ? 'opacity-60' : ''}`} aria-live="polite">
            {problem && <InlineError>{problem}</InlineError>}
            {result && !result.error && result.broadcast.length === 0 && !('error' in current) && (
              <InlineError>Nothing decoded. A record needs a type field.</InlineError>
            )}
            {result && result.broadcast.length > 0 && (
              <>
                {unchanged
                  ? <p className="text-xs text-fg-2">The stream sends this record as it is; only piezo records are converted.</p>
                  : (
                      <Pane
                        title="Broadcast frame"
                        hint={`${result.wireBytes.toLocaleString()} bytes as CBOR on the wire`}
                        json={result.broadcast.map(formatPayload).join('\n')}
                      />
                    )}
                <Pane title="Web app reads" hint="After normalizeFrame" json={result.normalized.map(formatPayload).join('\n')} />
              </>
            )}
          </div>
        </div>
      </Card>

      <SectionLabel>Sensor cards, fed by these records once a second</SectionLabel>
      <p className="-mt-2 text-xs text-fg-2 text-pretty">
        In bed or empty comes from this pod’s own occupancy sensor, and a card with no record of its type falls back to this pod’s stored readings.
      </p>
      <div className="grid grid-flow-row-dense gap-3.5 @min-[640px]:grid-cols-2 @min-[960px]:grid-cols-3">
        <BedTempMatrix />
        <PresenceCard />
        <FreezerHealthCard />
        <PiezoWaveform enabled className="@min-[640px]:col-span-2" />
      </div>
    </div>
  )
}
