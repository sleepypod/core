import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { BacktestPanel, netEffectInUnit } from '../BacktestPanel'
import type { BacktestResult } from '@/src/automation/backtest'
const tempUnit = vi.hoisted(() => ({ value: 'F' as 'F' | 'C' }))
vi.mock('@/src/hooks/useTemperatureUnit', () => ({ useTemperatureUnit: () => ({ unit: tempUnit.value }) }))
const mock = vi.hoisted(() => ({ timeFormat: '12h' as '12h' | '24h' }))
vi.mock('@/src/providers/TimeFormatProvider', () => ({ useTimeFormat: () => mock.timeFormat }))
const result = {
  mode: 'edge', clockMin: [1320, 1380, 0, 60, 120, 420], primaryAxis: { min: 0, max: 300 }, tempAxis: { min: 60, max: 85 },
  primary: { label: 'Movement', values: [10, null, 200, 250, 100, 50] }, avg: { label: 'Average', values: [10, 20, 200, 250, 100, 50] },
  setpoint: [80, null, 78, 76, 76, 80], suppressed: [1, 2, 4], fires: [0, 3], threshold: 150,
  timeWindow: { startMin: 1380, endMin: 120 }, clamp: { min: 65, max: 80 },
  summary: { wouldFire: 2, suppressed: 3, netEffect: '-4°F', clampHits: 1, setpointRange: [65, 80] },
} as BacktestResult
it('selects recorded nights and renders loading, message and insufficient data states', () => {
  const props = { nights: [{ sleepRecordId: 1, label: 'Last night', date: 'Sep 28' }], nightId: 1, onNight: vi.fn() }
  const { rerender } = render(<BacktestPanel {...props} result={null} loading />)
  fireEvent.click(screen.getByRole('button', { name: /Last night/ }))
  expect(props.onNight).toHaveBeenCalledWith(1)
  expect(screen.getByText('Replaying…')).toBeTruthy()
  rerender(<BacktestPanel {...props} result={null} loading={false} message="No nights available" />)
  expect(screen.getByText('No nights available')).toBeTruthy()
  rerender(<BacktestPanel {...props} result={{ ...result, clockMin: [0] }} loading={false} />)
  expect(screen.getByText('Not enough data in this window to replay.')).toBeTruthy()
})
it.each(['edge', 'policy'] as const)('renders %s traces with gaps, windows and clamp summaries', (mode) => {
  const r = { ...result, mode, setpointRaw: [80, null, 85, 90, 85, 75] }
  const { container, rerender } = render(<BacktestPanel result={r} loading={false} nights={[]} nightId={null} onNight={vi.fn()} />)
  expect(screen.getByText(mode === 'edge' ? '-4°F' : 'Continuous')).toBeTruthy()
  expect(container.querySelectorAll('path').length).toBeGreaterThan(2)
  for (const path of container.querySelectorAll('path')) expect(path.getAttribute('d')).not.toContain('NaN')
  rerender(<BacktestPanel result={{ ...r, primary: null, avg: null, primaryAxis: null, tempAxis: null, threshold: null, timeWindow: { startMin: 0, endMin: 120 }, summary: { ...r.summary, clampHits: 0, setpointRange: null, netEffect: null } }} loading={false} nights={[]} nightId={null} onNight={vi.fn()} />)
  expect(screen.getByText('—')).toBeTruthy()
})
it('labels the replay axis in the pod clock format, midnight as 00:00 in 24-hour mode', () => {
  const props = { result, loading: false, nights: [], nightId: null, onNight: vi.fn() }
  mock.timeFormat = '12h'
  const { rerender } = render(<BacktestPanel {...props} />)
  for (const label of ['10p', '11p', '12a', '1a', '2a', '7a']) expect(screen.getByText(label)).toBeTruthy()
  mock.timeFormat = '24h'
  rerender(<BacktestPanel {...props} />)
  for (const label of ['22:00', '23:00', '00:00', '01:00', '02:00', '07:00']) expect(screen.getByText(label)).toBeTruthy()
  mock.timeFormat = '12h'
})

afterEach(() => {
  tempUnit.value = 'F'
})
it('re-expresses the net effect and setpoint range in Celsius', () => {
  expect(netEffectInUnit('+9°F · 20m', 'C')).toBe('+5°C · 20m')
  expect(netEffectInUnit('-4°F', 'F')).toBe('-4°F')
  expect(netEffectInUnit(null, 'C')).toBeNull()
  tempUnit.value = 'C'
  render(<BacktestPanel result={{ ...result, mode: 'policy', setpointRaw: [80, null, 85, 90, 85, 75] }} loading={false} nights={[]} nightId={null} onNight={vi.fn()} />)
  expect(screen.getByText('18–27°C')).toBeTruthy()
  expect(screen.queryByText(/°F/)).toBeNull()
})
it.each(['F', 'C'] as const)('preserves fractional movement thresholds in °%s mode', (unit) => {
  tempUnit.value = unit
  render(<BacktestPanel result={{ ...result, threshold: 0.04 }} loading={false} nights={[]} nightId={null} onNight={vi.fn()} />)
  expect(screen.getByText('0.04')).toBeTruthy()
})
it('labels the threshold in the user unit, and leaves a windowed sum in °F', () => {
  tempUnit.value = 'C'
  const r = { ...result, primary: { key: 'ambient.temperature', label: 'Ambient temp', values: [70, null, 72, 77, 75, 71] }, threshold: 76.04, primaryAxis: { min: 0, max: 100, unit: '°F' } } as BacktestResult
  const { rerender } = render(<BacktestPanel result={r} loading={false} nights={[]} nightId={null} onNight={vi.fn()} />)
  const y = screen.getByText('24.5').getAttribute('y')
  expect(screen.queryByText('76.04')).toBeNull()
  rerender(<BacktestPanel result={r} agg="sum" loading={false} nights={[]} nightId={null} onNight={vi.fn()} />)
  expect(screen.getByText('76.04').getAttribute('y')).toBe(y)
})
