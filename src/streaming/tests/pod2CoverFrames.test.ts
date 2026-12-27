// @vitest-environment node
/**
 * Field frames from a Pod 3 hub + Pod 2 cover on NATS firmware (rawmem.*).
 * See fixtures/natsFramesPod2Cover.json for provenance and ground truth: all
 * five record types this pairing publishes, with the bed empty and with a
 * still sleeper on each side in turn.
 *
 * These pin the wire shapes so the piezo-sub decoder, the no-sensor bed
 * temperatures and the cover-liveness override keep matching what this
 * hardware actually publishes.
 */
import { describe, expect, it } from 'vitest'
import fixtures from './fixtures/natsFramesPod2Cover.json'
import { __test__ as piezo } from '../piezoStream'
import { capSideChannels, normalizeFrame } from '../normalizeFrame'
import { disconnectedCovers } from '@/src/components/diagnostics/dashboardLogic'
import type { SensHealthFrame } from '@/src/hooks/useSensorStream'

const decode = piezo.decodeSensorFrames
const bytes = (b64: string) => Buffer.from(b64, 'base64')
const capSense = [...fixtures.capSenseEmpty, ...fixtures.capSenseRightOccupied, ...fixtures.capSenseLeftOccupied]

describe('Pod 3 hub + Pod 2 cover NATS frames', () => {
  it('every non-piezo payload decodes to its recorded value through the shared decoder', () => {
    for (const f of [...fixtures.bedTemp, ...fixtures.sensHealth, ...fixtures.frzHealth, ...capSense]) {
      const frames = decode(bytes(f.payloadB64))
      expect(frames).toHaveLength(1)
      expect(frames[0]).toEqual(f.decoded)
    }
  })

  it('piezo-sub decodes to a 500 Hz piezo-dual frame with the samples the modules produce', () => {
    const [frame] = decode(bytes(fixtures.piezoSub[0].payloadB64))
    expect(frame).toMatchObject({
      type: 'piezo-dual',
      ts: fixtures.piezoSub[0].decoded.ts,
      freq: 500,
      source: 'piezo-sub',
      sourceGain: { left: 405, right: 405 },
    })
    expect(frame.left1).toEqual(fixtures.expectedPiezoDual.left1)
    expect(frame.right1).toEqual(fixtures.expectedPiezoDual.right1)
    expect(frame.left2).toBeUndefined()
    expect(frame.right2).toBeUndefined()
  })

  it('consecutive piezo-sub records keep one baseline, so the record boundary does not step', () => {
    const [a, b] = fixtures.piezoSub.map(f => decode(bytes(f.payloadB64))[0])
    expect(b.ts).toBe((a.ts as number) + 1)
    const mean = (v: number[]) => v.reduce((s, x) => s + x, 0) / v.length
    // The dead left channel is flat ADC noise: both records sit on the same count.
    expect(Math.abs(mean(a.left1 as number[]) - mean(b.left1 as number[]))).toBeLessThan(1)
    expect(new Set([...(a.left1 as number[]), ...(b.left1 as number[])]).size).toBeLessThanOrEqual(4)
  })

  it('bedTemp keeps ambient, MCU and humidity and drops every no-sensor bed zone', () => {
    for (const f of fixtures.bedTemp) {
      expect(Object.values(f.decoded.left)).toEqual([-32768, -32768, -32768, -32768])
      expect(Object.values(f.decoded.right)).toEqual([-32768, -32768, -32768, -32768])
      const frame = normalizeFrame(f.decoded)
      expect(frame).toMatchObject({
        leftOuterTemp: null, leftCenterTemp: null, leftInnerTemp: null,
        rightOuterTemp: null, rightCenterTemp: null, rightInnerTemp: null,
      })
      expect(frame.ambientTemp).toBeCloseTo(f.decoded.amb / 100)
      expect(frame.mcuTemp).toBeCloseTo(f.decoded.mcu / 100)
      expect(frame.humidity).toBeCloseTo(f.decoded.hu / 100)
    }
  })

  it('capSense arrives in the Pod 3 dialect and unwraps to [out,out,cen,cen,in,in]', () => {
    const f = fixtures.capSenseEmpty[0].decoded
    expect(f.left.status).toBe('good')
    expect(capSideChannels(f.left)).toEqual([f.left.out, f.left.out, f.left.cen, f.left.cen, f.left.in, f.left.in])
    expect(capSideChannels(f.right)).toEqual(
      [f.right.out, f.right.out, f.right.cen, f.right.cen, f.right.in, f.right.in])
  })

  it('the occupied side reads well above the empty bed on its centre channel', () => {
    const cen = (run: typeof fixtures.capSenseEmpty, side: 'left' | 'right') =>
      run.reduce((s, f) => s + f.decoded[side].cen, 0) / run.length
    const empty = { left: cen(fixtures.capSenseEmpty, 'left'), right: cen(fixtures.capSenseEmpty, 'right') }
    expect(cen(fixtures.capSenseRightOccupied, 'right')).toBeGreaterThan(empty.right + 200)
    expect(Math.abs(cen(fixtures.capSenseRightOccupied, 'left') - empty.left)).toBeLessThan(5)
    expect(cen(fixtures.capSenseLeftOccupied, 'left')).toBeGreaterThan(empty.left + 100)
    // A sleeper on the left also lifts the right a little, far less than their own side.
    expect(cen(fixtures.capSenseLeftOccupied, 'right') - empty.right).toBeLessThan(50)
  })

  it('sensHealth reports both covers unlinked, which live cover frames override', () => {
    const health = fixtures.sensHealth[0].decoded as SensHealthFrame
    expect(disconnectedCovers(health)).toEqual(['left', 'right'])
    // capSense from the same capture window proves the cover is live.
    expect(disconnectedCovers(health, [{ ts: fixtures.capSenseEmpty[0].decoded.ts }])).toEqual([])
  })

  it('frzHealth pumps report voltage and current only, so pump rpm and duty read zero', () => {
    const wire = fixtures.frzHealth[0].decoded
    expect(wire.left.pump).toEqual({ mode: 'voltage', voltage: 0, current: expect.any(Number) })
    expect(normalizeFrame(wire)).toMatchObject({
      left: { pumpRpm: 0, pumpDuty: 0, tecCurrent: wire.left.tec.current, flowrate: 0 },
      right: { pumpRpm: 0, pumpDuty: 0, tecCurrent: wire.right.tec.current, flowrate: 0 },
      fan: { rpm: 0, bottomRpm: wire.fan.bottom.rpm },
    })
  })
})
