import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({
  catalog: { data: undefined as unknown, isLoading: false, error: null as { message: string } | null },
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
  id, label: `${id} label`, note: `${id} note.`, capture,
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
}

const editor = () => screen.getByLabelText('Firmware record') as HTMLTextAreaElement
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
  api.catalog = { data: CATALOG, isLoading: false, error: null }
  api.setSource.mockClear()
  // Echo each record back as its own broadcast and normalized frame.
  api.mutate.mockReset().mockImplementation((input: { records: Array<Record<string, unknown>> }, opts: { onSuccess: (r: unknown) => void }) => {
    const echoed = input.records.map(r => ({
      wireBytes: 10, broadcast: r.type ? [r] : [], normalized: r.type ? [{ ...r, read: true }] : [], error: null,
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
    expect(screen.getByText('Cover: cover2 note. Hub: hub3 note.')).toBeTruthy()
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

    fireEvent.click(screen.getByRole('button', { name: 'Reset' }))
    expect(JSON.parse(editor().value)).toEqual({ type: 'capSense', bed: 'empty' })
    expect((screen.getByRole('button', { name: 'Reset' }) as HTMLButtonElement).disabled).toBe(true)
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

  it('highlights what the web app reads, and shows the broadcast frame only when it differs from the record', () => {
    render(<WorkshopTab />)
    settle()
    expect(screen.getByText(/only piezo records are converted/)).toBeTruthy()
    expect(screen.queryByText('Broadcast frame')).toBeNull()
    expect(screen.getByText('"read"').className).toContain('text-fg')
    expect(screen.getByText('true').className).toContain('accent-cool')

    api.results = [{ wireBytes: 4089, broadcast: [{ type: 'piezo-dual', left1: [20, 21] }], normalized: [{ type: 'piezo-dual', freq: 500 }], error: null }]
    fireEvent.change(editor(), { target: { value: '{"type":"piezo-sub"}' } })
    settle()
    expect(screen.getByText('4,089 bytes as CBOR on the wire')).toBeTruthy()
    expect(screen.getByText('20,21').className).toContain('accent-warm')
  })

  it('says so when a record decodes to nothing or the server rejects it', () => {
    api.results = [{ wireBytes: 0, broadcast: [], normalized: [], error: 'left.samples[0] must be a whole number from 0 to 65535' }]
    render(<WorkshopTab />)
    settle()
    expect(screen.getByText('left.samples[0] must be a whole number from 0 to 65535')).toBeTruthy()

    api.results = [{ wireBytes: 5, broadcast: [], normalized: [], error: null }]
    fireEvent.change(editor(), { target: { value: '{"ts":1}' } })
    settle()
    expect(screen.getByText('Nothing decoded. A record needs a type field.')).toBeTruthy()
  })

  it('shows a placeholder while loading and the failure when the catalog cannot load', () => {
    api.catalog = { data: undefined, isLoading: true, error: null }
    const { rerender } = render(<WorkshopTab />)
    expect(screen.queryByLabelText('Hub')).toBeNull()
    expect(api.setSource).not.toHaveBeenCalledWith(expect.any(Function))
    api.catalog = { data: undefined, isLoading: false, error: { message: 'pod unreachable' } }
    rerender(<WorkshopTab />)
    expect(screen.getByText('pod unreachable')).toBeTruthy()
  })
})
