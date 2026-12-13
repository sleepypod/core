/** Receive times of the last few frames of each type, for reporting how often each one arrives. */
export class FrameArrivals {
  private times = new Map<string, number[]>()

  constructor(private kept = 8) {}

  record(type: string, now = Date.now()): void {
    const times = this.times.get(type) ?? []
    times.push(now)
    if (times.length > this.kept) times.shift()
    this.times.set(type, times)
  }

  /** Rate over the kept frames of each type. `hz` is null until two have arrived. */
  rates(): Record<string, { hz: number | null, seenAt: number }> {
    return Object.fromEntries([...this.times].map(([type, at]) => {
      const span = at[at.length - 1] - at[0]
      return [type, { hz: span > 0 ? (at.length - 1) * 1000 / span : null, seenAt: at[at.length - 1] }]
    }))
  }
}
