import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createWorkshopSocket } from '../workshopSocket'

type Message = Record<string, unknown>

function open(frames: () => Message[]) {
  const socket = createWorkshopSocket(frames)
  const received: Message[] = []
  socket.onmessage = e => received.push(JSON.parse(e.data as string) as Message)
  const opened = vi.fn()
  socket.onopen = opened
  return { socket, received, opened }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date(1_800_000_000_500))
})

afterEach(() => {
  vi.useRealTimers()
})

describe('workshop socket', () => {
  it('opens on the next tick and stays silent until subscribed', () => {
    const { socket, received, opened } = open(() => [{ type: 'capSense', ts: 1 }])
    expect(socket.readyState).toBe(0)
    vi.advanceTimersByTime(0)
    expect(socket.readyState).toBe(1)
    expect(opened).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(3000)
    expect(received).toEqual([])
  })

  it('on subscribe, names its sensors and emits the frames stamped with the present second, then once a second', () => {
    const { socket, received } = open(() => [{ type: 'capSense', ts: 1, left: 5 }, { type: 'frzTemp', ts: 2 }])
    vi.advanceTimersByTime(0)
    socket.send(JSON.stringify({ type: 'subscribe', snapshot: true }))
    expect(received).toEqual([
      { type: 'subscribed', sensors: ['capSense', 'frzTemp'] },
      { type: 'capSense', ts: 1_800_000_000, left: 5 },
      { type: 'frzTemp', ts: 1_800_000_000 },
    ])
    vi.advanceTimersByTime(1000)
    expect(received.slice(3)).toEqual([
      { type: 'capSense', ts: 1_800_000_001, left: 5 },
      { type: 'frzTemp', ts: 1_800_000_001 },
    ])
  })

  it('picks up edited frames on the next second, and a second subscribe does not double the rate', () => {
    let frames: Message[] = [{ type: 'capSense', left: 5 }]
    const { socket, received } = open(() => frames)
    vi.advanceTimersByTime(0)
    socket.send(JSON.stringify({ type: 'subscribe' }))
    socket.send(JSON.stringify({ type: 'subscribe' }))
    received.length = 0
    frames = [{ type: 'capSense', left: 9 }]
    vi.advanceTimersByTime(1000)
    expect(received).toEqual([{ type: 'capSense', ts: 1_800_000_001, left: 9 }])
  })

  it('answers the scrubber requests with no history', () => {
    const { socket, received } = open(() => [])
    vi.advanceTimersByTime(0)
    socket.send(JSON.stringify({ type: 'get_time_range' }))
    socket.send(JSON.stringify({ type: 'seek', timestamp: 5 }))
    socket.send(JSON.stringify({ type: 'get_waveform', timestamp: 5, requestId: 7 }))
    socket.send(JSON.stringify({ type: 'unknown' }))
    expect(received).toEqual([
      { type: 'time_range', min: 0, max: 0, file: null },
      { type: 'seek_complete' },
      { type: 'waveform', requestId: 7, frames: [] },
    ])
  })

  it('stops emitting and reports the close once', () => {
    const { socket, received } = open(() => [{ type: 'capSense' }])
    const closed = vi.fn()
    socket.onclose = closed
    vi.advanceTimersByTime(0)
    socket.send(JSON.stringify({ type: 'subscribe' }))
    received.length = 0
    socket.close()
    socket.close()
    vi.advanceTimersByTime(5000)
    expect(socket.readyState).toBe(3)
    expect(closed).toHaveBeenCalledTimes(1)
    expect(received).toEqual([])
  })

  it('never opens if closed first', () => {
    const { socket, opened } = open(() => [])
    socket.close()
    vi.advanceTimersByTime(10)
    expect(opened).not.toHaveBeenCalled()
  })
})
