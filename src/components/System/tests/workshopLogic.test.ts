import { describe, expect, it } from 'vitest'
import { formatPayload, parsePayload } from '../workshopLogic'

describe('formatPayload', () => {
  it('indents objects and keeps number arrays on one line', () => {
    expect(formatPayload({ type: 'piezo-dual', left1: [1, -2, 3], left: { values: [1.5, null] }, tags: ['a'], none: [] }))
      .toBe([
        '{',
        '  "type": "piezo-dual",',
        '  "left1": [1,-2,3],',
        '  "left": {',
        '    "values": [1.5,null]',
        '  },',
        '  "tags": [',
        '    "a"',
        '  ],',
        '  "none": []',
        '}',
      ].join('\n'))
  })

  it('round-trips through the parser', () => {
    const record = { type: 'capSense', ts: 1, left: { out: 120, status: 'good' }, samples: [0, 65535] }
    expect(parsePayload(formatPayload(record))).toEqual({ record })
  })

  it('prints a missing value as null', () => {
    expect(formatPayload(undefined)).toBe('null')
  })
})

describe('parsePayload', () => {
  it('reports broken JSON with the parser message', () => {
    expect(parsePayload('{ "type": ')).toEqual({ error: expect.stringMatching(/JSON/) })
  })

  it('accepts only an object as a record', () => {
    for (const text of ['[1, 2]', '3', 'null', '"capSense"']) {
      expect(parsePayload(text)).toEqual({ error: 'A record is a JSON object' })
    }
  })
})
