'use client'

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { ClipboardCopy, RefreshCw, RotateCcw } from 'lucide-react'
import type { inferRouterOutputs } from '@trpc/server'
import type { AppRouter } from '@/src/server/routers/app'
import { trpc } from '@/src/utils/trpc'
import { setSensorStreamSource } from '@/src/hooks/useSensorStream'
import { Button, Card, InlineError, SegmentedControl, SelectValue, Skeleton } from '@/src/components/ds'
import { BedTempMatrix } from '@/src/components/Sensors/BedTempMatrix'
import { FreezerHealthCard } from '@/src/components/Sensors/FreezerHealthCard'
import { PiezoWaveform } from '@/src/components/Sensors/PiezoWaveform'
import { PresenceCard } from '@/src/components/Sensors/PresenceCard'
import { WorkshopCoverage } from './WorkshopCoverage'
import { WorkshopFields } from './WorkshopFields'
import { WorkshopStages } from './WorkshopStages'
import { cardFeed, editedPaths, formatPayload, parsePayload, streamFrames, type WorkshopCard } from './workshopLogic'
import { createWorkshopSocket } from './workshopSocket'

type Workshop = inferRouterOutputs<AppRouter>['workshop']
type Decoded = Workshop['decode']
type Source = Workshop['catalog']['hubs'][number]

/** Id the server gives this pod's own hub and cover (payloadWorkshop LIVE_SOURCE). */
const LIVE = 'live'

/** "Pod 3 hub · NATS firmware" → "Pod 3 hub". */
const shortName = (source: Source) => source.id === LIVE ? 'This pod' : source.label.split(' · ')[0]

function Labelled({ label, children }: { label: string, children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1">
      <span className="sp-label">{label}</span>
      {children}
    </div>
  )
}

function Quirks({ side, source }: { side: string, source: Source }) {
  return (
    <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">
      <span className="sp-label">{`${side} · ${source.note}`}</span>
      {source.quirks.map(quirk => <span key={quirk} className="rounded bg-warn-bg px-1.5 py-0.5 text-xs text-warn">{quirk}</span>)}
    </div>
  )
}

/** A sensor card under a badge saying where its data comes from, with whatever about it would mislead. */
function CardSlot({ feed, live, children }: { feed: ReturnType<typeof cardFeed>, live: boolean, children: ReactNode }) {
  const badge = feed.source === null
    ? 'This pod · real sensor'
    : `${live ? 'Latest frame' : 'Fixture'} · ${feed.selected ? 'this record' : feed.source}`
  return (
    <div className={`flex flex-col gap-1.5 rounded-card ${feed.selected ? 'outline outline-1 outline-offset-2 outline-cool' : ''}`}>
      <span className={`self-end rounded px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-[0.06em] ${feed.source === null ? 'text-ok' : 'bg-warn-bg text-warn'}`}>{badge}</span>
      {children}
      {feed.notes.map(note => <p key={note} className="rounded-lg bg-warn-bg px-2.5 py-1.5 text-xs text-warn text-pretty">{note}</p>)}
    </div>
  )
}

/**
 * Payload workshop: pick a hub and a cover, edit their records, and the
 * sensor cards beside the editor render them as if that hardware were
 * streaming. While the tab is open the app's sensor stream comes from these
 * records, not the pod.
 */
export function WorkshopTab() {
  const catalog = trpc.workshop.catalog.useQuery({}, { staleTime: Infinity, refetchOnWindowFocus: false })
  const { mutate } = trpc.workshop.decode.useMutation()
  const [hubId, setHubId] = useState<string | null>(null)
  const [coverId, setCoverId] = useState<string | null>(null)
  const [recordKey, setRecordKey] = useState<string | null>(null)
  const [view, setView] = useState<'fields' | 'raw'>('fields')
  // Edited text per record; a record absent here shows its capture.
  const [edits, setEdits] = useState<Record<string, string>>({})
  // Fixture text shown for manual copying when the clipboard is unavailable (plain http).
  const [fixture, setFixture] = useState<{ key: string, text: string, copied: boolean } | null>(null)

  const hub = catalog.data?.hubs.find(h => h.id === hubId) ?? catalog.data?.hubs[0]
  const cover = catalog.data?.covers.find(c => c.id === coverId) ?? catalog.data?.covers[0]
  const records = useMemo(() => [cover, hub].flatMap((source, i) => (source?.records ?? []).map(r => ({
    key: `${i === 0 ? 'cover' : 'hub'}:${r.id}`,
    label: r.label,
    capture: r.record,
    source: formatPayload(r.record),
    from: source ? shortName(source) : '',
  }))), [cover, hub])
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
  const setText = (key: string, text: string, source: string) => setEdits((prev) => {
    const rest = Object.fromEntries(Object.entries(prev).filter(([k]) => k !== key))
    return text === source ? rest : { ...rest, [key]: text }
  })

  const live = hub.id === LIVE || cover.id === LIVE
  const text = edits[selected.key] ?? selected.source
  const current = parsed[selectedIndex]
  const result = results?.[selectedIndex]
  const problem = 'error' in current ? current.error : result?.error
  const editedCount = parsed.reduce((n, p, i) => n + ('error' in p ? 1 : editedPaths(p.record, records[i].capture).length), 0)
  const feeds = records.map((r, i) => results?.[i] && { source: r.from, broadcast: results[i].broadcast, normalized: results[i].normalized, spans: results[i].coverage?.spans ?? {} })
  const feed = (card: WorkshopCard) => cardFeed(card, feeds, selectedIndex)

  const undecoded = catalog.data?.live.undecoded ?? 0

  const copyFixture = async () => {
    if (!result?.payloadB64 || 'error' in current) return
    const entry = JSON.stringify({ type: current.record.type, payloadB64: result.payloadB64 })
    let copied = false
    try {
      await navigator.clipboard.writeText(entry)
      copied = true
    }
    catch { /* no clipboard on plain http: show the text to copy by hand */ }
    setFixture({ key: selected.key, text: entry, copied })
  }

  return (
    <div className="flex flex-col gap-3.5">
      <p role="status" className="rounded-ctl border border-warn-line bg-warn-bg px-3 py-2.5 text-[13px] text-warn text-pretty">
        <strong className="font-medium">
          {live ? 'This tab is replaying this pod’s latest frame of each type, not its live stream.' : 'This tab is showing fixture records, not this pod.'}
        </strong>
        {' Edit a record and the cards render it as if that hardware were streaming. Nothing is stored or sent to the pod.'}
      </p>

      <Card>
        <div className="flex flex-wrap items-end gap-2">
          <Labelled label="Hub">
            <SelectValue
              label="Hub"
              value={hub.id}
              options={(catalog.data?.hubs ?? []).map(h => ({ value: h.id, label: h.label }))}
              onChange={choose(setHubId, setCoverId)}
            />
          </Labelled>
          <Labelled label="Cover">
            <SelectValue
              label="Cover"
              value={cover.id}
              options={(catalog.data?.covers ?? []).map(c => ({ value: c.id, label: c.label }))}
              onChange={choose(setCoverId, setHubId)}
            />
          </Labelled>
          <Labelled label="Record">
            <SelectValue
              label="Record"
              value={selected.key}
              options={records.map(r => ({ value: r.key, label: r.label }))}
              onChange={setRecordKey}
            />
          </Labelled>
          {editedCount > 0 && (
            <span className="rounded-full border border-cool px-2 py-1 font-mono text-[11px] text-cool">
              {editedCount === 1 ? '1 field edited' : `${editedCount} fields edited`}
            </span>
          )}
          <Button size="sm" icon={RotateCcw} disabled={!(selected.key in edits)} onClick={() => setText(selected.key, selected.source, selected.source)}>
            Reset to capture
          </Button>
          <Button size="sm" icon={ClipboardCopy} disabled={!result?.payloadB64 || 'error' in current} onClick={() => void copyFixture()}>
            {fixture?.key === selected.key && fixture.copied ? 'Copied' : 'Copy as test fixture'}
          </Button>
          {live && <Button size="sm" icon={RefreshCw} onClick={() => void catalog.refetch()}>Read the pod again</Button>}
        </div>
        {fixture?.key === selected.key && !fixture.copied && (
          <textarea
            aria-label="Test fixture entry"
            readOnly
            value={fixture.text}
            onFocus={e => e.target.select()}
            className="h-16 w-full rounded-lg border border-line-2 bg-transparent p-2 font-mono text-xs outline-none"
          />
        )}
        <div className="flex flex-wrap gap-x-6 gap-y-2">
          <Quirks side="Hub" source={hub} />
          <Quirks side="Cover" source={cover} />
        </div>
        {hub.capture !== cover.capture && (
          <p className="text-xs text-fg-2 text-pretty">This hub and cover were not captured together, so the pairing is assembled from two captures.</p>
        )}
        <WorkshopCoverage
          rows={records.map((r, i) => ({ key: r.key, label: r.label, result: results?.[i] }))}
          rates={live ? catalog.data?.live.rates : undefined}
          selected={selected.key}
          onSelect={setRecordKey}
        />
        {live && undecoded > 0 && (
          <p className="text-xs text-warn text-pretty">
            {`${undecoded.toLocaleString()} NATS messages decoded to nothing since the pod started, so the firmware is sending something that is not in this table.`}
          </p>
        )}
      </Card>

      <div className="grid grid-cols-1 items-start gap-3.5 @min-[960px]:grid-cols-[minmax(0,1fr)_380px]">
        <div className="flex min-w-0 flex-col gap-3.5">
          <Card className="px-0 pb-0">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-2 px-[18px]">
              <span className="text-[15px] font-medium">Firmware record</span>
              <span className="font-mono text-xs text-fg-2">{'error' in current ? '' : String(current.record.type)}</span>
              <SegmentedControl
                size="sm"
                ariaLabel="Editor view"
                className="ml-auto"
                value={view}
                onChange={setView}
                options={[{ value: 'fields', label: 'Fields' }, { value: 'raw', label: 'Raw JSON' }]}
              />
            </div>
            {view === 'raw' || 'error' in current
              ? (
                  <div className="px-[18px]">
                    <textarea
                      aria-label="Firmware record"
                      value={text}
                      onChange={e => setText(selected.key, e.target.value, selected.source)}
                      spellCheck={false}
                      aria-invalid={'error' in current}
                      className="h-96 w-full resize-y rounded-lg border border-line-2 bg-transparent p-3 font-mono text-xs outline-none focus-visible:border-fg"
                    />
                  </div>
                )
              : (
                  <WorkshopFields
                    record={current.record}
                    capture={selected.capture}
                    onChange={record => setText(selected.key, formatPayload(record), selected.source)}
                  />
                )}
            <div className="border-t border-line px-[18px] py-2.5" aria-live="polite">
              {problem
                ? <InlineError>{problem}</InlineError>
                : result && result.broadcast.length === 0
                  ? <InlineError>Nothing decoded. A record needs a type field.</InlineError>
                  : <span className="text-xs text-fg-2">Sample buffers are replaced whole here; switch to Raw JSON to edit one by hand.</span>}
            </div>
          </Card>

          {result && result.broadcast.length > 0 && !('error' in current) && (
            <Card className={problem ? 'opacity-60' : ''}>
              <WorkshopStages record={current.record} broadcast={result.broadcast} normalized={result.normalized} wireBytes={result.wireBytes} />
            </Card>
          )}
        </div>

        <div className="flex min-w-0 flex-col gap-3.5">
          <div className="flex flex-wrap items-baseline justify-between gap-x-3">
            <span className="text-[15px] font-medium">What the cards render</span>
            <span className="text-xs text-fg-2">These records, once a second</span>
          </div>
          <CardSlot feed={feed('piezo')} live={live}><PiezoWaveform enabled /></CardSlot>
          <CardSlot feed={feed('presence')} live={live}><PresenceCard /></CardSlot>
          <CardSlot feed={feed('freezer')} live={live}><FreezerHealthCard /></CardSlot>
          <CardSlot feed={feed('bedTemp')} live={live}><BedTempMatrix /></CardSlot>
        </div>
      </div>
    </div>
  )
}
