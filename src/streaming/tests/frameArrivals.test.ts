import { describe, expect, it } from 'vitest'
import { FrameArrivals } from '../frameArrivals'

describe('FrameArrivals', () => {
  it('has no rate for a type until two frames have arrived', () => {
    const arrivals = new FrameArrivals()
    expect(arrivals.rates()).toEqual({})
    arrivals.record('bedTemp', 1000)
    expect(arrivals.rates()).toEqual({ bedTemp: { hz: null, seenAt: 1000 } })
  })

  it('reports each type at its own rate', () => {
    const arrivals = new FrameArrivals()
    for (let i = 0; i < 5; i++) arrivals.record('capSense', 1000 + i * 500)
    arrivals.record('bedTemp', 1000)
    arrivals.record('bedTemp', 17000)
    expect(arrivals.rates()).toEqual({
      capSense: { hz: 2, seenAt: 3000 },
      bedTemp: { hz: 1 / 16, seenAt: 17000 },
    })
  })

  it('measures over the latest frames only, so a change of rate shows', () => {
    const arrivals = new FrameArrivals(3)
    for (const at of [0, 10_000, 20_000, 20_500, 21_000]) arrivals.record('piezo-dual', at)
    expect(arrivals.rates()['piezo-dual']).toEqual({ hz: 2, seenAt: 21_000 })
  })
})
