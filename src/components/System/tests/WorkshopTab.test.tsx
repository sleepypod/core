import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({
  catalog: { data: undefined as unknown, isLoading: false, error: null as { message: string } | null },
  decode: { mutate: vi.fn(), data: undefined as unknown, error: null as { message: string } | null, isPending: false },
}))

vi.mock('@/src/utils/trpc', () => ({
  trpc: {
    workshop: {
      catalog: { useQuery: () => api.catalog },
      decode: { useMutation: () => api.decode },
    },
  },
}))

import { WorkshopTab } from '../WorkshopTab'

const CATALOG = [
  {
    id: 'pod2',
    label: 'Pod 3 hub + Pod 2 cover',
    note: 'Field capture.',
    records: [
      { id: 'bedTemp', label: 'bedTemp', record: { type: 'bedTemp', amb: 2141 } },
      { id: 'capSense', label: 'capSense', record: { type: 'capSense', left: { cen: 146 } } },
    ],
  },
  { id: 'pod5', label: 'Pod 5', note: 'Other capture.', records: [{ id: 'frzTemp', label: 'frzTemp', record: { type: 'frzTemp', hs: 2531 } }] },
]

const editor = () => screen.getByLabelText('Firmware record') as HTMLTextAreaElement
const settle = () => act(() => vi.advanceTimersByTime(250))

beforeEach(() => {
  vi.useFakeTimers()
  api.catalog = { data: CATALOG, isLoading: false, error: null }
  api.decode = { mutate: vi.fn(), data: undefined, error: null, isPending: false }
})

afterEach(() => {
  vi.useRealTimers()
})

describe('WorkshopTab', () => {
  it('opens on the first record of the first interface and decodes it', () => {
    render(<WorkshopTab />)
    expect((screen.getByLabelText('Interface') as HTMLSelectElement).value).toBe('pod2')
    expect(JSON.parse(editor().value)).toEqual({ type: 'bedTemp', amb: 2141 })
    expect(screen.getByText('Field capture.')).toBeTruthy()
    expect(api.decode.mutate).not.toHaveBeenCalled()
    settle()
    expect(api.decode.mutate).toHaveBeenCalledWith({ record: { type: 'bedTemp', amb: 2141 } })
  })

  it('decodes an edit once typing pauses, and Reset restores the capture', () => {
    render(<WorkshopTab />)
    settle()
    api.decode.mutate.mockClear()
    fireEvent.change(editor(), { target: { value: '{"type":"bedTemp","amb":3000}' } })
    expect(api.decode.mutate).not.toHaveBeenCalled()
    settle()
    expect(api.decode.mutate).toHaveBeenCalledWith({ record: { type: 'bedTemp', amb: 3000 } })

    fireEvent.click(screen.getByRole('button', { name: 'Reset' }))
    expect(JSON.parse(editor().value)).toEqual({ type: 'bedTemp', amb: 2141 })
    expect((screen.getByRole('button', { name: 'Reset' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('shows a JSON problem instead of decoding it', () => {
    render(<WorkshopTab />)
    settle()
    api.decode.mutate.mockClear()
    fireEvent.change(editor(), { target: { value: '[1, 2]' } })
    settle()
    expect(api.decode.mutate).not.toHaveBeenCalled()
    expect(screen.getByText('A record is a JSON object')).toBeTruthy()
    expect(editor().getAttribute('aria-invalid')).toBe('true')
  })

  it('switching record or interface drops the edit and loads that payload', () => {
    render(<WorkshopTab />)
    fireEvent.change(editor(), { target: { value: '{"type":"edited"}' } })
    fireEvent.change(screen.getByLabelText('Record'), { target: { value: 'capSense' } })
    expect(JSON.parse(editor().value)).toEqual({ type: 'capSense', left: { cen: 146 } })

    fireEvent.change(screen.getByLabelText('Interface'), { target: { value: 'pod5' } })
    expect(JSON.parse(editor().value)).toEqual({ type: 'frzTemp', hs: 2531 })
    expect(screen.getByText('Other capture.')).toBeTruthy()
  })

  it('renders the broadcast and normalized frames with the wire size', () => {
    api.decode.data = { wireBytes: 4089, broadcast: [{ type: 'piezo-dual', left1: [20, 21] }], normalized: [{ type: 'piezo-dual', freq: 500 }] }
    render(<WorkshopTab />)
    expect(screen.getByText('4,089 bytes as CBOR on the wire')).toBeTruthy()
    expect(screen.getByText(/"left1": \[20,21\]/)).toBeTruthy()
    expect(screen.getByText(/"freq": 500/)).toBeTruthy()
  })

  it('says so when a record decodes to nothing or the server rejects it', () => {
    api.decode.data = { wireBytes: 5, broadcast: [], normalized: [] }
    api.decode.error = { message: 'left.samples[0] must be a whole number from 0 to 65535' }
    render(<WorkshopTab />)
    expect(screen.getByText('Nothing decoded. A record needs a type field.')).toBeTruthy()
    expect(screen.getByText('left.samples[0] must be a whole number from 0 to 65535')).toBeTruthy()
  })

  it('shows a placeholder while loading and the failure when the catalog cannot load', () => {
    api.catalog = { data: undefined, isLoading: true, error: null }
    const { rerender } = render(<WorkshopTab />)
    expect(screen.queryByLabelText('Interface')).toBeNull()
    api.catalog = { data: undefined, isLoading: false, error: { message: 'pod unreachable' } }
    rerender(<WorkshopTab />)
    expect(screen.getByText('pod unreachable')).toBeTruthy()
  })
})
