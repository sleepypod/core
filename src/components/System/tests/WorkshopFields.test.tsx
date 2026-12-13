import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { WorkshopFields } from '../WorkshopFields'

const samples = Array.from({ length: 1000 }, (_, i) => 2067 + (i % 5))
const capture = { type: 'piezo-sub', ts: 5, freq: 1000, left: { gain: 405, samples } }

function setup(record: Record<string, unknown> = capture) {
  const onChange = vi.fn()
  render(<WorkshopFields record={record} capture={capture} onChange={onChange} />)
  return onChange
}
const input = (name: string) => screen.getByLabelText(name) as HTMLInputElement

describe('WorkshopFields', () => {
  it('gives each field a row, with a buffer collapsed to its length and range', () => {
    setup()
    expect(input('type').value).toBe('piezo-sub')
    expect(input('left.gain').value).toBe('405')
    expect(screen.getByText('1,000 samples')).toBeTruthy()
    expect(screen.getByText('min 2067 · max 2071')).toBeTruthy()
    expect(screen.getByText('Hz')).toBeTruthy()
    expect(screen.queryByDisplayValue(/2067/)).toBeNull()
  })

  it('reports a typed number as a number and typed text as text', () => {
    const onChange = setup()
    fireEvent.change(input('left.gain'), { target: { value: '300' } })
    expect(onChange).toHaveBeenLastCalledWith({ ...capture, left: { gain: 300, samples } })
    fireEvent.change(input('type'), { target: { value: 'piezo-dual' } })
    expect(onChange).toHaveBeenLastCalledWith({ ...capture, type: 'piezo-dual' })
  })

  it('marks an edited field with what the capture held', () => {
    setup({ ...capture, freq: 500, extra: 1 })
    expect(screen.getByText('Hz · edited, capture was 1000')).toBeTruthy()
    expect(screen.getByText('added')).toBeTruthy()
    expect(input('freq').className).toContain('border-cool')
    expect(input('ts').className).not.toContain('border-cool')
  })

  it('replaces a buffer with a generated one of the same length', () => {
    const onChange = setup()
    fireEvent.change(screen.getByLabelText('Replace left.samples'), { target: { value: 'flat' } })
    const next = onChange.mock.lastCall?.[0] as typeof capture
    expect(next.left.samples).toEqual(Array.from({ length: 1000 }, () => 2069))
    expect(next.left.gain).toBe(405)
  })

  it('replaces a buffer with pasted values, once they are all numbers', () => {
    const onChange = setup()
    fireEvent.change(screen.getByLabelText('Replace left.samples'), { target: { value: 'paste' } })
    const use = screen.getByRole('button', { name: 'Use these values' }) as HTMLButtonElement
    expect(use.disabled).toBe(true)
    fireEvent.change(screen.getByLabelText('Values for left.samples'), { target: { value: '1, 2, x' } })
    expect(use.disabled).toBe(true)
    fireEvent.change(screen.getByLabelText('Values for left.samples'), { target: { value: '1, 2 3' } })
    fireEvent.click(use)
    expect(onChange).toHaveBeenLastCalledWith({ ...capture, left: { gain: 405, samples: [1, 2, 3] } })
    expect(screen.queryByLabelText('Values for left.samples')).toBeNull()
  })

  it('cancels a paste without changing the record', () => {
    const onChange = setup()
    fireEvent.change(screen.getByLabelText('Replace left.samples'), { target: { value: 'paste' } })
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByLabelText('Values for left.samples')).toBeNull()
    expect(onChange).not.toHaveBeenCalled()
  })

  it('says a replaced buffer is edited', () => {
    setup({ ...capture, left: { gain: 405, samples: samples.map(() => 2069) } })
    expect(screen.getByText('edited')).toBeTruthy()
    expect(screen.getByText('min 2069 · max 2069')).toBeTruthy()
  })
})
