import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { formatOffset, TempControl } from '../TempControl'

afterEach(() => vi.restoreAllMocks())

describe('formatOffset', () => {
  it.each([
    [80, '0'],
    [83, '+3'],
    [76, '−4'],
    [55, '−25'],
    [110, '+30'],
    [75.6, '−4'],
  ])('%s°F → %s', (f, out) => {
    expect(formatOffset(f)).toBe(out)
  })
})

describe('TempControl display', () => {
  it.each([
    [75, '−4 · bed 75°F'],
    [null, '−4 · bed —'],
  ])('shows degrees with the offset from 80°F, not from the bed (%s)', (bedF, sub) => {
    render(<TempControl targetF={76} bedF={bedF} />)
    expect(screen.getByTestId('temp-numeral').textContent).toBe('76°')
    expect(screen.getByText(sub)).toBeTruthy()
  })

  it('shows the Celsius offset from neutral beside the bed reading in degrees mode', () => {
    render(<TempControl targetF={76} bedF={82} unit="C" />)
    expect(screen.getByTestId('temp-numeral').textContent).toBe('24°')
    expect(screen.getByText('−3 · bed 28°C')).toBeTruthy()
  })

  it('shows the offset from 80°F with degrees underneath in offset mode', () => {
    render(<TempControl display="offset" targetF={76} bedF={82} />)
    expect(screen.getByTestId('temp-numeral').textContent).toBe('−4')
    expect(screen.getByText('76°F · bed 82°F')).toBeTruthy()
    expect(screen.getByRole('slider').getAttribute('aria-valuetext')).toBe('−4 (76°F), cooling')
  })

  it('labels the slider scale in offsets', () => {
    render(<TempControl variant="slider" display="offset" targetF={84} bedF={null} />)
    expect(screen.getByTestId('temp-numeral').textContent).toBe('+4')
    for (const mark of ['+30', '0', '−25']) expect(screen.getByText(mark)).toBeTruthy()
    expect(screen.getByText('84°F · bed —')).toBeTruthy()
  })

  it('counts the offset in °C steps from neutral when the unit is Celsius', () => {
    // 76°F shows as 24°C, three whole degrees under the 27°C neutral.
    render(<TempControl display="offset" targetF={76} bedF={null} unit="C" />)
    expect(screen.getByTestId('temp-numeral').textContent).toBe('−3')
    expect(screen.getByTestId('temp-numeral').nextElementSibling?.textContent).toMatch(/^2\d°C · bed —$/)
  })
})

it.each(['dial', 'slider'] as const)('adjusts %s by keyboard with bounds and ignores disabled interaction', (variant) => {
  const onChange = vi.fn(), onCommit = vi.fn()
  const { rerender } = render(<TempControl variant={variant} targetF={80} onChange={onChange} onCommit={onCommit} />)
  const control = screen.getByRole('slider')
  for (const key of ['ArrowUp', 'ArrowRight']) {
    fireEvent.keyDown(control, { key })
    expect(onCommit).toHaveBeenLastCalledWith(81)
  }
  for (const key of ['ArrowDown', 'ArrowLeft']) {
    fireEvent.keyDown(control, { key })
    expect(onChange).toHaveBeenLastCalledWith(79)
  }
  fireEvent.keyDown(control, { key: 'Enter' })
  expect(onCommit).toHaveBeenCalledTimes(4)
  rerender(<TempControl variant={variant} targetF={110} onCommit={onCommit} />)
  fireEvent.keyDown(control, { key: 'ArrowUp' })
  expect(onCommit).toHaveBeenLastCalledWith(110)
  rerender(<TempControl variant={variant} targetF={55} onCommit={onCommit} />)
  fireEvent.keyDown(control, { key: 'ArrowDown' })
  expect(onCommit).toHaveBeenLastCalledWith(55)
  rerender(<TempControl variant={variant} targetF={80} power={false} onCommit={onCommit} />)
  fireEvent.keyDown(control, { key: 'ArrowUp' })
  fireEvent.pointerDown(control)
  expect(onCommit).toHaveBeenCalledTimes(6)
})

it.each(['dial', 'slider'] as const)('steps the %s by one visible Celsius offset and commits whole °F', (variant) => {
  const onChange = vi.fn(), onCommit = vi.fn()
  const props = { variant, display: 'offset', unit: 'C', onChange, onCommit } as const
  const { rerender } = render(<TempControl {...props} targetF={80} />)
  const control = screen.getByRole('slider')
  expect(control.getAttribute('aria-valuetext')).toBe('0 (27°C), holding')
  for (const [key, targetF, offset, celsius] of [
    ['ArrowUp', 82, '+1', 28],
    ['ArrowLeft', 81, '0', 27],
    ['ArrowDown', 79, '−1', 26],
    ['ArrowRight', 81, '0', 27],
  ] as const) {
    fireEvent.keyDown(control, { key })
    expect(onChange).toHaveBeenLastCalledWith(targetF)
    expect(onCommit).toHaveBeenLastCalledWith(targetF)
    rerender(<TempControl {...props} targetF={targetF} />)
    expect(screen.getByTestId('temp-numeral').textContent).toBe(offset)
    expect(control.getAttribute('aria-valuetext')).toBe(`${offset} (${celsius}°C), holding`)
  }
})

it.each(['dial', 'slider'] as const)('drags and commits the %s, clamping at its ends', (variant) => {
  const onChange = vi.fn(), onCommit = vi.fn()
  render(<TempControl variant={variant} targetF={80} onChange={onChange} onCommit={onCommit} />)
  const control = screen.getByRole('slider')
  Object.defineProperty(control, 'setPointerCapture', { value: vi.fn() })
  vi.spyOn(control, 'getBoundingClientRect').mockReturnValue({ x: 0, y: 0, left: 0, top: 0, width: 280, height: 250, right: 280, bottom: 250, toJSON: () => ({}) })
  const pointer = (type: string, x: number, y: number) => fireEvent(control, new MouseEvent(type, { bubbles: true, clientX: x, clientY: y }))
  pointer('pointermove', 280, 0)
  expect(onChange).not.toHaveBeenCalled()
  pointer('pointerdown', 280, 0)
  pointer('pointermove', 140, 280)
  pointer('pointermove', 130, 280)
  pointer('pointerup', 130, 280)
  expect(onCommit).toHaveBeenCalledOnce()
  expect(onCommit).toHaveBeenLastCalledWith(55)
  pointer('pointerdown', 150, 280)
  pointer('pointercancel', 150, 280)
  expect(onCommit).toHaveBeenCalledTimes(2)
  expect(onCommit).toHaveBeenLastCalledWith(variant === 'dial' ? 110 : 55)
})
