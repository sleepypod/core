import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({
  catalog: { data: undefined as unknown, isLoading: false, error: null as { message: string } | null, refetch: vi.fn() },
  mutate: vi.fn(),
  results: [] as unknown[],
  setSource: vi.fn(),
}))

vi.mock('@/src/utils/trpc', () => ({
  trpc: {
    workshop: {
      catalog: { useQuery: () => api.catalog },
      decode: { useMutation: () => ({ mutate: api.mutate }) },
    },
  },
}))
vi.mock('@/src/hooks/useSensorStream', () => ({ setSensorStreamSource: api.setSource }))
vi.mock('@/src/components/Sensors/BedTempMatrix', () => ({ BedTempMatrix: () => <div data-testid="card-bedtemp" /> }))
vi.mock('@/src/components/Sensors/FreezerHealthCard', () => ({ FreezerHealthCard: () => <div data-testid="card-freezer" /> }))
vi.mock('@/src/components/Sensors/PresenceCard', () => ({ PresenceCard: () => <div data-testid="card-presence" /> }))
vi.mock('@/src/components/Sensors/PiezoWaveform', () => ({ PiezoWaveform: () => <div data-testid="card-piezo" /> }))

import { WorkshopTab } from '../WorkshopTab'

const source = (id: string, capture: string, records: Array<Record<string, unknown>>, labels?: string[]) => ({
  id, label: `${id} label`, note: `${id} note`, quirks: id === 'cover2' ? ['Left piezo dead'] : [], capture,
  records: records.map((record, i) => ({ id: labels?.[i] ?? String(record.type), label: labels?.[i] ?? String(record.type), record })),
})

const CATALOG = {
  hubs: [
    source('hub3', 'a', [{ type: 'frzHealth', fan: 1 }]),
    source('hub5', 'b', [{ type: 'frzTemp', hs: 2531 }]),
    source('live', 'live', [{ type: 'frzTherm', left: 0 }]),
  ],
  covers: [
    source('cover2', 'a', [{ type: 'capSense', bed: 'empty' }, { type: 'capSense', bed: 'right' }, { type: 'bedTemp', amb: 2141 }], ['cap empty', 'cap right', 'bedTemp']),
    source('cover5', 'b', [{ type: 'capSense2', v: 1 }]),
    source('live', 'live', [{ type: 'bedTemp2', mcu: 30 }]),
  ],
  live: { rates: { bedTemp2: { hz: 0.0625, seenAt: 1 }, frzTherm: { hz: 2, seenAt: 1 } }, undecoded: null as number | null },
}

/** The raw JSON editor, switching to it from the field list when needed. */
const editor = () => {
  if (!screen.queryByLabelText('Firmware record')) fireEvent.click(screen.getByRole('tab', { name: 'Raw JSON' }))
  return screen.getByLabelText('Firmware record') as HTMLTextAreaElement
}
const select = (label: string) => screen.getByLabelText(label) as HTMLSelectElement
const settle = () => act(() => vi.advanceTimersByTime(250))
const sent = () => api.mutate.mock.calls.at(-1)?.[0] as { records: Array<Record<string, unknown>> }
/** Frames the workshop socket would emit right now. */
const streamed = () => {
  const factory = api.setSource.mock.calls.findLast(c => c[0])?.[0] as () => { send: (m: string) => void, onmessage: (e: { data: string }) => void }
  const socket = factory()
  const frames: Array<Record<string, unknown>> = []
  socket.onmessage = e => frames.push(JSON.parse(e.data) as Record<string, unknown>)
  act(() => vi.advanceTimersByTime(0))
  socket.send(JSON.stringify({ type: 'subscribe' }))
  return frames.filter(f => f.type !== 'subscribed').map((frame) => {
    const copy = { ...frame }
    delete copy.ts
    return copy
  })
}

beforeEach(() => {
  vi.useFakeTimers()
  api.catalog = { data: structuredClone(CATALOG), isLoading: false, error: null, refetch: vi.fn() }
  api.setSource.mockClear()
  // Echo each record back as its own broadcast and normalized frame.
  api.mutate.mockReset().mockImplementation((input: { records: Array<Record<string, unknown>> }, opts: { onSuccess: (r: unknown) => void }) => {
    const echoed = input.records.map(r => ({
      wireBytes: 10, payloadB64: 'b64', broadcast: r.type ? [r] : [], normalized: r.type ? [{ ...r, read: true }] : [], coverage: null, error: null,
    }))
    opts.onSuccess(api.results.length > 0 ? api.results : echoed)
  })
  api.results = []
})

afterEach(() => {
  vi.useRealTimers()
})

describe('WorkshopTab', () => {
  it('opens on the first hub and cover, lists the cover records then the hub records, and decodes them all', () => {
    render(<WorkshopTab />)
    expect(select('Hub').value).toBe('hub3')
    expect(select('Cover').value).toBe('cover2')
    expect([...select('Record').options].map(o => o.textContent)).toEqual(['cap empty', 'cap right', 'bedTemp', 'frzHealth'])
    expect(JSON.parse(editor().value)).toEqual({ type: 'capSense', bed: 'empty' })
    expect(screen.getByText('Cover · cover2 note')).toBeTruthy()
    expect(screen.getByText('Hub · hub3 note')).toBeTruthy()
    expect(screen.getByText('Left piezo dead')).toBeTruthy()
    settle()
    expect(sent().records).toEqual([
      { type: 'capSense', bed: 'empty' }, { type: 'capSense', bed: 'right' }, { type: 'bedTemp', amb: 2141 }, { type: 'frzHealth', fan: 1 },
    ])
  })

  it('takes over the sensor stream while open and hands it back on leaving', () => {
    const view = render(<WorkshopTab />)
    expect(api.setSource).toHaveBeenCalledTimes(1)
    expect(api.setSource.mock.calls[0][0]).toBeTypeOf('function')
    for (const id of ['card-bedtemp', 'card-presence', 'card-freezer', 'card-piezo']) expect(screen.getByTestId(id)).toBeTruthy()
    view.unmount()
    expect(api.setSource).toHaveBeenLastCalledWith(null)
  })

  it('streams one frame per type, and picking a variant switches which one', () => {
    render(<WorkshopTab />)
    settle()
    expect(streamed()).toEqual([{ type: 'capSense', bed: 'empty' }, { type: 'bedTemp', amb: 2141 }, { type: 'frzHealth', fan: 1 }])
    fireEvent.change(select('Record'), { target: { value: 'cover:cap right' } })
    expect(streamed()[0]).toEqual({ type: 'capSense', bed: 'right' })
  })

  it('streams an edit once typing pauses, and Reset restores the capture', () => {
    render(<WorkshopTab />)
    settle()
    fireEvent.change(editor(), { target: { value: '{"type":"capSense","bed":"edited"}' } })
    settle()
    expect(sent().records[0]).toEqual({ type: 'capSense', bed: 'edited' })
    expect(streamed()[0]).toEqual({ type: 'capSense', bed: 'edited' })

    fireEvent.click(screen.getByRole('button', { name: 'Reset to capture' }))
    expect(JSON.parse(editor().value)).toEqual({ type: 'capSense', bed: 'empty' })
    expect((screen.getByRole('button', { name: 'Reset to capture' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('keeps an edit to one record while another is selected', () => {
    render(<WorkshopTab />)
    fireEvent.change(editor(), { target: { value: '{"type":"capSense","bed":"edited"}' } })
    fireEvent.change(select('Record'), { target: { value: 'hub:frzHealth' } })
    expect(JSON.parse(editor().value)).toEqual({ type: 'frzHealth', fan: 1 })
    fireEvent.change(select('Record'), { target: { value: 'cover:cap empty' } })
    expect(JSON.parse(editor().value)).toEqual({ type: 'capSense', bed: 'edited' })
  })

  it('shows a JSON problem and leaves that record out of the stream', () => {
    render(<WorkshopTab />)
    settle()
    fireEvent.change(editor(), { target: { value: '[1, 2]' } })
    settle()
    expect(screen.getByText('A record is a JSON object')).toBeTruthy()
    expect(editor().getAttribute('aria-invalid')).toBe('true')
    expect(sent().records[0]).toEqual({})
    expect(streamed()[0]).toEqual({ type: 'capSense', bed: 'right' })
  })

  it('changing the hub or cover restarts the stream, drops edits, and flags a pairing from two captures', () => {
    render(<WorkshopTab />)
    settle()
    fireEvent.change(editor(), { target: { value: '{"type":"edited"}' } })
    fireEvent.change(select('Cover'), { target: { value: 'cover5' } })
    expect(api.setSource).toHaveBeenCalledTimes(2)
    expect(streamed()).toEqual([])
    expect(JSON.parse(editor().value)).toEqual({ type: 'capSense2', v: 1 })
    expect(screen.getByText(/not captured together/)).toBeTruthy()
    settle()
    expect(streamed()).toEqual([{ type: 'capSense2', v: 1 }, { type: 'frzHealth', fan: 1 }])

    fireEvent.change(select('Hub'), { target: { value: 'hub5' } })
    expect(screen.queryByText(/not captured together/)).toBeNull()
  })

  it('choosing this pod for one side selects it for both', () => {
    render(<WorkshopTab />)
    fireEvent.change(select('Cover'), { target: { value: 'live' } })
    expect(select('Hub').value).toBe('live')
    expect([...select('Record').options].map(o => o.textContent)).toEqual(['bedTemp2', 'frzTherm'])
  })

  it('says the stream is simulated, with fixtures or with this pod\u2019s latest frames', () => {
    render(<WorkshopTab />)
    expect(screen.getByRole('status').textContent).toContain('showing fixture records, not this pod')
    fireEvent.change(select('Hub'), { target: { value: 'live' } })
    expect(screen.getByRole('status').textContent).toContain('replaying this pod\u2019s latest frame of each type')
  })

  it('opens on the field list, and an edit there streams like one typed as JSON', () => {
    render(<WorkshopTab />)
    expect(screen.queryByLabelText('Firmware record')).toBeNull()
    fireEvent.change(screen.getByLabelText('bed'), { target: { value: 'left' } })
    expect(screen.getByText('1 field edited')).toBeTruthy()
    expect(screen.getByText('edited, capture was empty')).toBeTruthy()
    settle()
    expect(streamed()[0]).toEqual({ type: 'capSense', bed: 'left' })
    expect(JSON.parse(editor().value)).toEqual({ type: 'capSense', bed: 'left' })
  })

  it('counts edits across records, and typing the capture back clears one', () => {
    render(<WorkshopTab />)
    expect(screen.queryByText(/edited$/)).toBeNull()
    fireEvent.change(screen.getByLabelText('bed'), { target: { value: 'left' } })
    fireEvent.change(select('Record'), { target: { value: 'hub:frzHealth' } })
    fireEvent.change(screen.getByLabelText('fan'), { target: { value: '2' } })
    expect(screen.getByText('2 fields edited')).toBeTruthy()
    fireEvent.change(screen.getByLabelText('fan'), { target: { value: '1' } })
    expect(screen.getByText('1 field edited')).toBeTruthy()
    expect((screen.getByRole('button', { name: 'Reset to capture' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('falls back to the JSON editor when the record is not valid JSON', () => {
    render(<WorkshopTab />)
    fireEvent.change(editor(), { target: { value: '{"type":' } })
    fireEvent.click(screen.getByRole('tab', { name: 'Fields' }))
    expect(screen.getByLabelText('Firmware record')).toBeTruthy()
    expect(screen.queryByLabelText('bed')).toBeNull()
  })

  it('shows the record\u2019s three stages once decoded, with the raw frames one click away', () => {
    api.results = [{ wireBytes: 4089, payloadB64: 'b64', broadcast: [{ type: 'piezo-dual', left1: [20, 21] }], normalized: [{ type: 'piezo-dual', left1: [20, 21] }], coverage: null, error: null }]
    render(<WorkshopTab />)
    expect(screen.queryByText('What happens to this record')).toBeNull()
    settle()
    expect(screen.getByText('4,089 bytes as CBOR on the wire')).toBeTruthy()
    // Stage 2 changed the type; stage 3 read it unchanged.
    expect(screen.getAllByText('"piezo-dual"').map(el => el.className.includes('text-cool'))).toEqual([true, false])
    expect(screen.getByText('Read as it is')).toBeTruthy()
    fireEvent.click(screen.getAllByRole('button', { name: 'View raw' })[1])
    expect(screen.getByText('20,21').className).toContain('accent-warm')
  })

  it('badges each card with where its data comes from', () => {
    render(<WorkshopTab />)
    settle()
    const badge = (card: string) => screen.getByTestId(card).parentElement?.firstElementChild?.textContent
    expect(badge('card-presence')).toBe('Fixture · this record')
    expect(badge('card-bedtemp')).toBe('Fixture · cover2 label')
    expect(badge('card-freezer')).toBe('Fixture · hub3 label')
    expect(badge('card-piezo')).toBe('This pod · real sensor')
    fireEvent.change(select('Hub'), { target: { value: 'live' } })
    settle()
    expect(badge('card-bedtemp')).toBe('Latest frame · this record')
    expect(badge('card-freezer')).toBe('Latest frame · This pod')
  })

  it('lists every record in the coverage table, where a row selects its record', () => {
    render(<WorkshopTab />)
    settle()
    expect(screen.getByText('0 of 4 records are a known type with a captured shape')).toBeTruthy()
    expect(screen.queryByText('Arrives')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'bedTemp' }))
    expect(select('Record').value).toBe('cover:bedTemp')
  })

  it('shows arrival rates and a way to read the pod again only for this pod, and warns of undecoded messages', () => {
    (api.catalog.data as typeof CATALOG).live.undecoded = 1200
    render(<WorkshopTab />)
    expect(screen.queryByRole('button', { name: 'Read the pod again' })).toBeNull()
    expect(screen.queryByText(/decoded to nothing/)).toBeNull()
    fireEvent.change(select('Hub'), { target: { value: 'live' } })
    settle()
    expect(screen.getByText('every 16 s')).toBeTruthy()
    expect(screen.getByText('2 Hz')).toBeTruthy()
    expect(screen.getByText(/^1,200 NATS messages decoded to nothing/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Read the pod again' }))
    expect(api.catalog.refetch).toHaveBeenCalledTimes(1)
  })

  it('copies the selected record as a fixture entry, or shows it to copy by hand without a clipboard', async () => {
    vi.useRealTimers()
    const writeText = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } })
    try {
      const view = render(<WorkshopTab />)
      const copy = () => screen.getByRole('button', { name: /Copy as test fixture|Copied/ }) as HTMLButtonElement
      expect(copy().disabled).toBe(true)
      await waitFor(() => expect(copy().disabled).toBe(false))
      fireEvent.click(copy())
      await screen.findByRole('button', { name: 'Copied' })
      expect(writeText).toHaveBeenCalledWith('{"type":"capSense","payloadB64":"b64"}')
      expect(screen.queryByLabelText('Test fixture entry')).toBeNull()
      view.unmount()

      writeText.mockRejectedValue(new Error('insecure context'))
      render(<WorkshopTab />)
      await waitFor(() => expect(copy().disabled).toBe(false))
      fireEvent.click(copy())
      expect(((await screen.findByLabelText('Test fixture entry')) as HTMLTextAreaElement).value).toBe('{"type":"capSense","payloadB64":"b64"}')
    }
    finally {
      vi.unstubAllGlobals()
    }
  })

  it('says so when a record decodes to nothing or the server rejects it', () => {
    api.results = [{ wireBytes: 0, payloadB64: '', broadcast: [], normalized: [], coverage: null, error: 'left.samples[0] must be a whole number from 0 to 65535' }]
    render(<WorkshopTab />)
    settle()
    // Under the editor and on the record's coverage row.
    expect(screen.getAllByText('left.samples[0] must be a whole number from 0 to 65535')).toHaveLength(2)

    api.results = [{ wireBytes: 5, payloadB64: 'b64', broadcast: [], normalized: [], coverage: null, error: null }]
    fireEvent.change(editor(), { target: { value: '{"ts":1}' } })
    settle()
    expect(screen.getByText('Nothing decoded. A record needs a type field.')).toBeTruthy()
  })

  it('shows a placeholder while loading and the failure when the catalog cannot load', () => {
    api.catalog = { data: undefined, isLoading: true, error: null, refetch: vi.fn() }
    const { rerender } = render(<WorkshopTab />)
    expect(screen.queryByLabelText('Hub')).toBeNull()
    expect(api.setSource).not.toHaveBeenCalledWith(expect.any(Function))
    api.catalog = { data: undefined, isLoading: false, error: { message: 'pod unreachable' }, refetch: vi.fn() }
    rerender(<WorkshopTab />)
    expect(screen.getByText('pod unreachable')).toBeTruthy()
  })
})
