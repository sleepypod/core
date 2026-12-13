type Frame = Record<string, unknown>

/**
 * Stands in for the pod's sensor WebSocket while the payload workshop is open.
 * Once a second it emits the workshop's current broadcast frames, stamped with
 * the present time, so the real sensor cards render them as a live stream.
 */
class WorkshopSocket {
  readyState: number = 0
  onopen: (() => void) | null = null
  onmessage: ((event: { data: string }) => void) | null = null
  onclose: (() => void) | null = null
  onerror: (() => void) | null = null

  private timer: ReturnType<typeof setInterval> | null = null

  constructor(private frames: () => ReadonlyArray<Frame>) {
    setTimeout(() => {
      if (this.readyState !== 0) return
      this.readyState = 1
      this.onopen?.()
    }, 0)
  }

  send(raw: string) {
    const msg = JSON.parse(raw) as { type: string, timestamp?: number, requestId?: number }
    switch (msg.type) {
      case 'subscribe':
        this.emit({ type: 'subscribed', sensors: this.frames().map(f => f.type) })
        this.tick()
        this.timer ??= setInterval(() => this.tick(), 1000)
        break
      case 'get_time_range':
        // No history to scrub: the stream is the current records on repeat.
        this.emit({ type: 'time_range', min: 0, max: 0, file: null })
        break
      case 'seek':
        this.emit({ type: 'seek_complete' })
        break
      case 'get_waveform':
        this.emit({ type: 'waveform', requestId: msg.requestId, frames: [] })
        break
    }
  }

  close() {
    if (this.readyState === 3) return
    this.readyState = 3
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    setTimeout(() => this.onclose?.(), 0)
  }

  private tick() {
    const ts = Math.floor(Date.now() / 1000)
    for (const frame of this.frames()) this.emit({ ...frame, ts })
  }

  private emit(payload: unknown) {
    if (this.readyState !== 1) return
    this.onmessage?.({ data: JSON.stringify(payload) })
  }
}

export function createWorkshopSocket(frames: () => ReadonlyArray<Frame>): WebSocket {
  return new WorkshopSocket(frames) as unknown as WebSocket
}
