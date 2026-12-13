import { fireEvent, render, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { WorkshopCoverage, type CoverageRow } from '../WorkshopCoverage'

type Result = NonNullable<CoverageRow['result']>
type Coverage = NonNullable<Result['coverage']>

const coverage = (over: Partial<Coverage> = {}): Coverage => ({
  type: 'bedTemp', known: true, unread: [], noSensor: [], spans: {}, renderedBy: 'Bed temperature',
  match: { sources: ['Pod 2 cover'], missing: [], extra: [], changed: [] },
  ...over,
})
const result = (type: string, over: Partial<Coverage> | null = {}, error: string | null = null): Result => ({
  wireBytes: 1, payloadB64: '', broadcast: over ? [{ type }] : [], normalized: [], error,
  coverage: over ? coverage({ type, ...over }) : null,
})
const row = (label: string) => screen.getByRole('button', { name: label }).closest('tr') as HTMLElement

describe('WorkshopCoverage', () => {
  it('passes a known type with a captured shape and counts it', () => {
    render(<WorkshopCoverage rows={[{ key: 'a', label: 'bedTemp', result: result('bedTemp') }]} selected="a" onSelect={() => {}} />)
    expect(screen.getByText('1 of 1 records are a known type with a captured shape')).toBeTruthy()
    expect(within(row('bedTemp')).getByText('Same as Pod 2 cover').className).toContain('text-ok')
    expect(within(row('bedTemp')).getByText('None')).toBeTruthy()
    expect(within(row('bedTemp')).getByText('All present')).toBeTruthy()
    expect(within(row('bedTemp')).getByText('Bed temperature')).toBeTruthy()
  })

  it('flags a shape that differs, an unknown type, and a type with no capture, and counts none of them', () => {
    render(
      <WorkshopCoverage
        selected="a"
        onSelect={() => {}}
        rows={[
          { key: 'a', label: 'frzHealth', result: result('frzHealth', { match: { sources: ['Pod 5 hub'], missing: ['left.pump.rpm'], extra: ['left.pump.voltage'], changed: [] } }) },
          { key: 'b', label: 'blanketReadings', result: result('blanketReadings', { known: false, renderedBy: null, unread: null }) },
          { key: 'c', label: 'airQuality', result: result('airQuality', { known: false, match: null, renderedBy: null }) },
        ]}
      />,
    )
    expect(screen.getByText('0 of 3 records are a known type with a captured shape')).toBeTruthy()
    expect(within(row('frzHealth')).getByText('Closest is Pod 5 hub').className).toContain('text-warn')
    expect(within(row('frzHealth')).getByText('Missing: left.pump.rpm')).toBeTruthy()
    expect(within(row('frzHealth')).getByText('New: left.pump.voltage')).toBeTruthy()
    expect(within(row('blanketReadings')).getByText('Unknown type: broadcast, not ingested')).toBeTruthy()
    expect(within(row('blanketReadings')).getByText('Read whole')).toBeTruthy()
    expect(within(row('blanketReadings')).getByText('None here')).toBeTruthy()
    expect(within(row('airQuality')).getByText('No capture of this type')).toBeTruthy()
  })

  it('shows ignored fields, no-sensor values and sample spans', () => {
    render(
      <WorkshopCoverage
        selected="a"
        onSelect={() => {}}
        rows={[{ key: 'a', label: 'piezo · empty bed', result: result('piezo-sub', { unread: ['left.side', 'right.side'], noSensor: ['left.out'], spans: { left1: 3, right1: 1800 } }) }]}
      />,
    )
    const cells = within(row('piezo · empty bed'))
    expect(cells.getByText('piezo-sub')).toBeTruthy()
    expect(cells.getByText('left.side, right.side')).toBeTruthy()
    expect(cells.getByText('No sensor: left.out')).toBeTruthy()
    expect(cells.getByText('left1 spans 3 counts')).toBeTruthy()
    expect(cells.getByText('right1 spans 1,800 counts')).toBeTruthy()
  })

  it('says why a row has no coverage yet', () => {
    render(
      <WorkshopCoverage
        selected="a"
        onSelect={() => {}}
        rows={[
          { key: 'a', label: 'pending', result: undefined },
          { key: 'b', label: 'rejected', result: result('piezo-sub', null, 'left.samples[0] must be a whole number') },
          { key: 'c', label: 'typeless', result: result('', null) },
        ]}
      />,
    )
    expect(within(row('pending')).getByText('Decoding…')).toBeTruthy()
    expect(within(row('rejected')).getByText('left.samples[0] must be a whole number')).toBeTruthy()
    expect(within(row('typeless')).getByText('Nothing decoded')).toBeTruthy()
  })

  it('adds how often each type arrives when given rates, keyed by the broadcast type', () => {
    const rows = [{ key: 'a', label: 'piezo', result: result('piezo-dual', { type: 'piezo-sub' }) }, { key: 'b', label: 'bedTemp', result: result('bedTemp') }]
    const { rerender } = render(<WorkshopCoverage rows={rows} selected="a" onSelect={() => {}} />)
    expect(screen.queryByText('Arrives')).toBeNull()
    rerender(<WorkshopCoverage rows={rows} rates={{ 'piezo-dual': { hz: 1, seenAt: 1 } }} selected="a" onSelect={() => {}} />)
    expect(within(row('piezo')).getByText('1 Hz')).toBeTruthy()
    expect(within(row('bedTemp')).getByText('Not seen')).toBeTruthy()
  })

  it('marks the selected row and selects another on click', () => {
    const onSelect = vi.fn()
    render(<WorkshopCoverage rows={[{ key: 'a', label: 'one', result: result('bedTemp') }, { key: 'b', label: 'two', result: result('bedTemp') }]} selected="a" onSelect={onSelect} />)
    expect(row('one').className).toContain('bg-active')
    expect(row('two').className).not.toContain('bg-active')
    fireEvent.click(screen.getByRole('button', { name: 'two' }))
    expect(onSelect).toHaveBeenCalledWith('b')
  })
})
