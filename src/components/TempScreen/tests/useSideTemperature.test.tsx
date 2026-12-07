import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({ setTemp: vi.fn(), setPower: vi.fn() }))
vi.mock('@/src/utils/trpc', () => ({
  trpc: {
    device: {
      setTemperature: { useMutation: () => ({ mutate: m.setTemp, isPending: false }) },
      setPower: { useMutation: () => ({ mutate: m.setPower, isPending: false }) },
    },
  },
}))
import { useSideTemperature } from '../useSideTemperature'

const sideStatus = { currentTemperature: 74, targetTemperature: 75, targetLevel: 10 }

function commit(holdMinutes: number, offWhenHoldEnds?: boolean) {
  const { result } = renderHook(() => useSideTemperature('left', sideStatus, holdMinutes, vi.fn(), false, offWhenHoldEnds))
  act(() => result.current.commitTemp(77))
  return m.setTemp.mock.calls.at(-1)?.[0]
}

beforeEach(() => m.setTemp.mockReset())
afterEach(cleanup)

describe('useSideTemperature set point payload', () => {
  it('sends no hardware duration unless the hold is asked to turn the side off', () => {
    expect(commit(120)).toEqual({ side: 'left', temperature: 77, holdMinutes: 120 })
    expect(commit(120, false)).toEqual({ side: 'left', temperature: 77, holdMinutes: 120 })
    // 30 min is the server default and stays implicit.
    expect(commit(30)).toEqual({ side: 'left', temperature: 77 })
  })

  it('bounds the hardware run to the hold, in seconds, when turning off at hold end', () => {
    expect(commit(120, true)).toEqual({ side: 'left', temperature: 77, holdMinutes: 120, duration: 7200 })
    expect(commit(15, true)).toEqual({ side: 'left', temperature: 77, holdMinutes: 15, duration: 900 })
    // The default hold is sent explicitly so hold and cutoff cannot drift apart.
    expect(commit(30, true)).toEqual({ side: 'left', temperature: 77, holdMinutes: 30, duration: 1800 })
  })

  it('applies the option to pooled −/+ steps as well', () => {
    vi.useFakeTimers()
    try {
      const { result } = renderHook(() => useSideTemperature('right', sideStatus, 60, vi.fn(), false, true))
      act(() => result.current.stepTemp(76))
      act(() => result.current.stepTemp(77))
      expect(m.setTemp).not.toHaveBeenCalled()
      act(() => {
        vi.advanceTimersByTime(500)
      })
      expect(m.setTemp).toHaveBeenCalledExactlyOnceWith(
        { side: 'right', temperature: 77, holdMinutes: 60, duration: 3600 },
        expect.anything(),
      )
    }
    finally {
      vi.useRealTimers()
    }
  })
})
