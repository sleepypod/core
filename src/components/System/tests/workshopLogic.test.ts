import { describe, expect, it } from 'vitest'
import { formatPayload, parsePayload, streamFrames, tokenizeJson } from '../workshopLogic'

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

describe('tokenizeJson', () => {
  const kinds = (text: string) => tokenizeJson(text).map(t => [t.kind, t.text])

  it('tells keys, strings, numbers and literals apart', () => {
    expect(kinds('{"type": "capSense", "ts": -1.5e3, "ok": true, "none": null}')).toEqual([
      ['plain', '{'], ['key', '"type"'], ['plain', ': '], ['string', '"capSense"'], ['plain', ', '],
      ['key', '"ts"'], ['plain', ': '], ['number', '-1.5e3'], ['plain', ', '],
      ['key', '"ok"'], ['plain', ': '], ['literal', 'true'], ['plain', ', '],
      ['key', '"none"'], ['plain', ': '], ['literal', 'null'], ['plain', '}'],
    ])
  })

  it('keeps a sample array as one number run instead of a span per sample', () => {
    expect(kinds('"left1": [20,-21,22]')).toEqual([
      ['key', '"left1"'], ['plain', ': ['], ['number', '20,-21,22'], ['plain', ']'],
    ])
  })

  it('reads a quoted colon or escaped quote as part of the string', () => {
    expect(kinds('"msg": "a \\"b\\": 1"')).toEqual([['key', '"msg"'], ['plain', ': '], ['string', '"a \\"b\\": 1"']])
  })

  it('loses no text', () => {
    const text = formatPayload({ type: 'piezo-dual', left1: [1, 2], left: { values: [1.5, null] }, note: 'x: 1' })
    expect(tokenizeJson(text).map(t => t.text).join('')).toBe(text)
  })
})

describe('streamFrames', () => {
  const result = (...types: string[]) => ({ broadcast: types.map((type, i) => ({ type, n: i })) })

  it('streams one frame per type, the first record of a type by default', () => {
    const empty = { broadcast: [{ type: 'capSense', bed: 'empty' }] }
    const right = { broadcast: [{ type: 'capSense', bed: 'right' }] }
    expect(streamFrames([result('piezo-dual'), empty, right, result('bedTemp')], 0)).toEqual([
      { type: 'piezo-dual', n: 0 }, { type: 'capSense', bed: 'empty' }, { type: 'bedTemp', n: 0 },
    ])
  })

  it('lets the record being edited replace another of its type', () => {
    const empty = { broadcast: [{ type: 'capSense', bed: 'empty' }] }
    const right = { broadcast: [{ type: 'capSense', bed: 'right' }] }
    expect(streamFrames([empty, right], 1)).toEqual([{ type: 'capSense', bed: 'right' }])
  })

  it('skips records that decoded to nothing or are still pending', () => {
    expect(streamFrames([undefined, { broadcast: [] }, result('frzTemp')], 0)).toEqual([{ type: 'frzTemp', n: 0 }])
    expect(streamFrames([], 3)).toEqual([])
  })
})
