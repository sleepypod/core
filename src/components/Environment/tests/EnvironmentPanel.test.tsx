import { render, screen } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { EnvironmentPanel } from '../EnvironmentPanel'

const queries = vi.hoisted(() => ({
  history: vi.fn(() => ({ data: [] })),
  latest: vi.fn(({ unit }: { unit: 'C' | 'F' }) => ({
    data: unit === 'C'
      ? { leftCenterTemp: 25, rightCenterTemp: 30, ambientTemp: 20 }
      : { leftCenterTemp: 77, rightCenterTemp: 86, ambientTemp: 68 },
  })),
  summary: vi.fn(() => ({ data: undefined })),
}))

vi.mock('@/src/hooks/useSide', () => ({ useSide: () => ({ side: 'left' }) }))
vi.mock('@/src/utils/trpc', () => ({ trpc: {
  settings: { getAll: { useQuery: () => ({ data: { device: { temperatureUnit: 'C' } } }) } },
  environment: {
    getBedTemp: { useQuery: queries.history },
    getLatestBedTemp: { useQuery: queries.latest },
    getSummary: { useQuery: queries.summary },
  },
} }))

it('uses the saved unit for every environment query and respects an explicit override', () => {
  const { rerender } = render(<EnvironmentPanel />)
  for (const query of Object.values(queries)) {
    expect(query).toHaveBeenLastCalledWith(expect.objectContaining({ unit: 'C' }), expect.anything())
  }
  expect(screen.getByText('25°C')).toBeTruthy()
  expect(screen.getByText('20°C')).toBeTruthy()

  rerender(<EnvironmentPanel unit="F" dualSide />)
  for (const query of Object.values(queries)) {
    expect(query).toHaveBeenLastCalledWith(expect.objectContaining({ unit: 'F' }), expect.anything())
  }
  for (const reading of ['77°F', '86°F', '68°F']) expect(screen.getByText(reading)).toBeTruthy()
})
