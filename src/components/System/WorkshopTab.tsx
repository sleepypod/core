'use client'

import { useEffect, useMemo, useState } from 'react'
import { FlaskConical, RotateCcw } from 'lucide-react'
import { trpc } from '@/src/utils/trpc'
import { Button, Card, CardHeader, InlineError, SelectValue, Skeleton } from '@/src/components/ds'
import { formatPayload, parsePayload } from './workshopLogic'

function Pane({ title, hint, children }: { title: string, hint: string, children: string }) {
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3">
        <span className="text-[13px] font-medium">{title}</span>
        <span className="text-xs text-fg-2">{hint}</span>
      </div>
      <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-active p-3 font-mono text-xs">{children}</pre>
    </div>
  )
}

/**
 * Payload workshop: pick a hub and cover pairing and one of its field records,
 * edit the record, and see what the pod would broadcast and the app would read.
 */
export function WorkshopTab() {
  const catalog = trpc.workshop.catalog.useQuery({}, { staleTime: Infinity, refetchOnWindowFocus: false })
  const { mutate, data, error, isPending } = trpc.workshop.decode.useMutation()
  const [interfaceId, setInterfaceId] = useState<string | null>(null)
  const [recordId, setRecordId] = useState<string | null>(null)
  // null until the record is edited, so a new selection shows its own payload.
  const [edited, setEdited] = useState<string | null>(null)

  const iface = catalog.data?.find(i => i.id === interfaceId) ?? catalog.data?.[0]
  const selected = iface?.records.find(r => r.id === recordId) ?? iface?.records[0]
  const source = useMemo(() => selected ? formatPayload(selected.record) : '', [selected])
  const text = edited ?? source
  const parsed = useMemo(() => parsePayload(text), [text])

  useEffect(() => {
    if (!selected || 'error' in parsed) return
    const timer = setTimeout(() => mutate({ record: parsed.record }), 250)
    return () => clearTimeout(timer)
  }, [mutate, parsed, selected])

  if (catalog.isLoading) return <Skeleton className="h-64 rounded-card" />
  if (!iface || !selected) return <InlineError>{catalog.error?.message ?? 'No payloads available'}</InlineError>

  const problem = 'error' in parsed ? parsed.error : error?.message
  return (
    <Card>
      <CardHeader
        icon={FlaskConical}
        title="Payload workshop"
        subtitle="Edit a field record and see how this build decodes it. Nothing is stored or sent to the pod."
      />
      <div className="mt-4 flex flex-wrap items-center gap-2">
        <SelectValue
          label="Interface"
          value={iface.id}
          options={(catalog.data ?? []).map(i => ({ value: i.id, label: i.label }))}
          onChange={(id) => {
            setInterfaceId(id)
            setRecordId(null)
            setEdited(null)
          }}
        />
        <SelectValue
          label="Record"
          value={selected.id}
          options={iface.records.map(r => ({ value: r.id, label: r.label }))}
          onChange={(id) => {
            setRecordId(id)
            setEdited(null)
          }}
        />
        <Button size="sm" icon={RotateCcw} disabled={edited === null || edited === source} onClick={() => setEdited(null)}>
          Reset
        </Button>
      </div>
      <p className="mt-2 text-xs text-fg-2 text-pretty">{iface.note}</p>

      <div className="mt-4 grid grid-cols-1 gap-4 min-[900px]:grid-cols-2">
        <div className="flex min-w-0 flex-col gap-1.5">
          <div className="flex flex-wrap items-baseline justify-between gap-x-3">
            <label htmlFor="workshop-payload" className="text-[13px] font-medium">Firmware record</label>
            <span className="text-xs text-fg-2">Sample buffers are shown as number arrays</span>
          </div>
          <textarea
            id="workshop-payload"
            value={text}
            onChange={e => setEdited(e.target.value)}
            spellCheck={false}
            aria-invalid={'error' in parsed}
            className="h-[36rem] w-full resize-y rounded-lg border border-line-2 bg-transparent p-3 font-mono text-xs outline-none focus-visible:border-fg"
          />
        </div>
        <div className={`flex min-w-0 flex-col gap-4 ${problem || isPending ? 'opacity-60' : ''}`} aria-live="polite">
          {problem && <InlineError>{problem}</InlineError>}
          {data && data.broadcast.length === 0 && (
            <InlineError>Nothing decoded. A record needs a type field.</InlineError>
          )}
          {data && data.broadcast.length > 0 && (
            <>
              <Pane title="Broadcast frame" hint={`${data.wireBytes.toLocaleString()} bytes as CBOR on the wire`}>
                {data.broadcast.map(formatPayload).join('\n')}
              </Pane>
              <Pane title="Web app reads" hint="After normalizeFrame">
                {data.normalized.map(formatPayload).join('\n')}
              </Pane>
            </>
          )}
        </div>
      </div>
    </Card>
  )
}
