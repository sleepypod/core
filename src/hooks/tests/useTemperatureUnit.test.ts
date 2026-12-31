/**
 * Tests for useTemperatureUnit — reads the user's preferred unit from
 * settings.getAll and exposes Celsius→display conversion helpers. Internal
 * data is always Celsius; the hook converts at display time.
 */

import { renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

const trpcMock = vi.hoisted(() => {
  const state: {
    data?: { device: { temperatureUnit?: string } }
    isError: boolean
    isFetched: boolean
  } = { isError: false, isFetched: false }
  return {
    state,
    trpc: {
      settings: {
        getAll: { useQuery: vi.fn(() => ({ ...state })) },
      },
    },
  }
})

vi.mock('@/src/utils/trpc', () => ({ trpc: trpcMock.trpc }))

import { useTemperatureUnit } from '../useTemperatureUnit'

afterEach(() => {
  trpcMock.state.data = undefined
  trpcMock.state.isError = false
  trpcMock.state.isFetched = false
})

describe('useTemperatureUnit', () => {
  it('refreshes the temperature preference once per minute', () => {
    renderHook(() => useTemperatureUnit())
    expect(trpcMock.trpc.settings.getAll.useQuery).toHaveBeenLastCalledWith(
      {},
      { staleTime: 60_000, refetchInterval: 60_000 },
    )
  })

  it('defaults to Fahrenheit when settings are unavailable', () => {
    const { result } = renderHook(() => useTemperatureUnit())
    expect(result.current.unit).toBe('F')
    expect(result.current.suffix).toBe('°F')
  })

  it('keeps the fallback editor ready through a refetch after an initial failure', () => {
    const { result, rerender } = renderHook(() => useTemperatureUnit())
    expect(result.current.ready).toBe(false)
    trpcMock.state.isFetched = true
    trpcMock.state.isError = true
    rerender()
    expect(result.current.ready).toBe(true)
    expect(result.current.unit).toBe('F')
    // A second observer starts a retry with no cached data.
    trpcMock.state.isError = false
    rerender()
    expect(result.current.ready).toBe(true)
    expect(result.current.unit).toBe('F')
    trpcMock.state.data = { device: { temperatureUnit: 'C' } }
    rerender()
    expect(result.current.ready).toBe(true)
    expect(result.current.unit).toBe('C')
  })

  it('uses Celsius when settings prefer C', () => {
    trpcMock.state.data = { device: { temperatureUnit: 'C' } }
    const { result } = renderHook(() => useTemperatureUnit())
    expect(result.current.ready).toBe(true)
    expect(result.current.unit).toBe('C')
    expect(result.current.suffix).toBe('°C')
  })

  describe('convert (Celsius → preferred unit)', () => {
    it('converts Celsius to Fahrenheit', () => {
      const { result } = renderHook(() => useTemperatureUnit())
      expect(result.current.convert(0)).toBe(32)
      expect(result.current.convert(100)).toBe(212)
      expect(result.current.convert(20)).toBe(68)
    })

    it('returns Celsius unchanged when unit is C', () => {
      trpcMock.state.data = { device: { temperatureUnit: 'C' } }
      const { result } = renderHook(() => useTemperatureUnit())
      expect(result.current.convert(20)).toBe(20)
    })

    it('returns null for null/undefined input', () => {
      const { result } = renderHook(() => useTemperatureUnit())
      expect(result.current.convert(null)).toBeNull()
      expect(result.current.convert(undefined)).toBeNull()
    })
  })

  describe('formatTemp', () => {
    it('formats with one decimal and unit suffix', () => {
      const { result } = renderHook(() => useTemperatureUnit())
      expect(result.current.formatTemp(20)).toBe('68.0°F')
    })

    it('returns -- for null/undefined', () => {
      const { result } = renderHook(() => useTemperatureUnit())
      expect(result.current.formatTemp(null)).toBe('--')
      expect(result.current.formatTemp(undefined)).toBe('--')
    })
  })

  describe('formatTempShort', () => {
    it('rounds to integer with degree suffix only', () => {
      const { result } = renderHook(() => useTemperatureUnit())
      expect(result.current.formatTempShort(20)).toBe('68°')
      expect(result.current.formatTempShort(0)).toBe('32°')
    })

    it('returns -- for null/undefined', () => {
      const { result } = renderHook(() => useTemperatureUnit())
      expect(result.current.formatTempShort(null)).toBe('--')
    })
  })

  describe('formatConverted', () => {
    it('formats an already-converted value with the preferred unit suffix', () => {
      const { result } = renderHook(() => useTemperatureUnit())
      expect(result.current.formatConverted(72.345)).toBe('72.3°F')
    })

    it('returns -- for null/undefined', () => {
      const { result } = renderHook(() => useTemperatureUnit())
      expect(result.current.formatConverted(null)).toBe('--')
      expect(result.current.formatConverted(undefined)).toBe('--')
    })
  })
})
