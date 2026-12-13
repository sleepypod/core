import { describe, expect, it } from 'vitest'
import {
  bufferStats, cardFeed, editedPaths, fieldRows, fieldText, formatPayload, formatRate, isBuffer, listPaths, makeBuffer,
  parseFieldText, parsePayload, parseSamples, setField, shapeVerdict, stageFields, streamFrames, tokenizeJson,
} from '../workshopLogic'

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

describe('formatRate', () => {
  it('reads as hertz at a hertz or faster and as a period below', () => {
    expect(formatRate({ hz: 2 })).toBe('2 Hz')
    expect(formatRate({ hz: 1.04 })).toBe('1 Hz')
    expect(formatRate({ hz: 12.46 })).toBe('12.5 Hz')
    expect(formatRate({ hz: 1 / 16 })).toBe('every 16 s')
  })

  it('says when a type has arrived once or not at all', () => {
    expect(formatRate({ hz: null })).toBe('Seen once')
    expect(formatRate(undefined)).toBe('Not seen')
  })
})

describe('listPaths', () => {
  it('cuts a long list off with a count of the rest', () => {
    expect(listPaths(['a', 'b'])).toBe('a, b')
    expect(listPaths(['a', 'b', 'c', 'd'], 2)).toBe('a, b, +2 more')
  })
})

describe('shapeVerdict', () => {
  it('passes a shape that matches a capture, naming every capture it matches', () => {
    expect(shapeVerdict({ sources: ['Pod 2 cover', 'Pod 5 cover'], missing: [], extra: [], changed: [] }))
      .toEqual({ ok: true, text: 'Same as Pod 2 cover, Pod 5 cover', details: [] })
  })

  it('fails a shape that differs, naming the closest capture and each kind of difference', () => {
    expect(shapeVerdict({ sources: ['Pod 3 hub', 'Pod 5 hub'], missing: ['left.pump.rpm'], extra: ['left.pump.voltage', 'left.pump.current'], changed: ['mode (string → number)'] }))
      .toEqual({
        ok: false,
        text: 'Closest is Pod 3 hub',
        details: ['Missing: left.pump.rpm', 'New: left.pump.voltage, left.pump.current', 'Changed: mode (string → number)'],
      })
  })

  it('fails a type no capture holds', () => {
    expect(shapeVerdict(null)).toEqual({ ok: false, text: 'No capture of this type', details: [] })
  })
})

describe('field editing', () => {
  const record = { type: 'capSense', ts: 1, left: { out: 120, status: 'good' }, values: [1, 2], gone: undefined }

  it('lists every leaf in order, an array as one leaf and an undefined field as none', () => {
    expect(fieldRows(record)).toEqual([
      { path: ['type'], value: 'capSense' },
      { path: ['ts'], value: 1 },
      { path: ['left', 'out'], value: 120 },
      { path: ['left', 'status'], value: 'good' },
      { path: ['values'], value: [1, 2] },
    ])
  })

  it('replaces one leaf without touching the record it came from', () => {
    const next = setField(record, ['left', 'out'], 300)
    expect(next.left).toEqual({ out: 300, status: 'good' })
    expect(record.left.out).toBe(120)
    expect(setField({ type: 'x' }, ['left', 'out'], 1)).toEqual({ type: 'x', left: { out: 1 } })
  })

  it('shows a string bare and anything else as JSON', () => {
    expect(fieldText('good')).toBe('good')
    expect(fieldText(-32768)).toBe('-32768')
    expect(fieldText([1, 2])).toBe('[1,2]')
    expect(fieldText(null)).toBe('null')
  })

  it('reads typed text as a number, literal or array only when it is exactly one', () => {
    expect(parseFieldText('2950')).toBe(2950)
    expect(parseFieldText('-1.5')).toBe(-1.5)
    expect(parseFieldText('true')).toBe(true)
    expect(parseFieldText('null')).toBeNull()
    expect(parseFieldText('[1, 2.5]')).toEqual([1, 2.5])
    expect(parseFieldText('good')).toBe('good')
  })

  it('keeps a half-typed number as text, so it is not rewritten under the cursor', () => {
    for (const text of ['-', '1.', '1.0', '1e3', '[1, 2', '']) expect(parseFieldText(text)).toBe(text)
  })

  it('counts the fields that differ from the capture, added and removed ones included', () => {
    expect(editedPaths(record, record)).toEqual([])
    expect(editedPaths({ ...record, ts: 2, left: { out: 120 }, extra: true }, record)).toEqual(['ts', 'extra', 'left.status'])
  })
})

describe('sample buffers', () => {
  const quiet = Array.from({ length: 1000 }, (_, i) => 2068 + (i % 3))
  const loud = Array.from({ length: 500 }, (_, i) => (i % 2 ? 1000 : -3000))

  it('treats only a long number array as a buffer', () => {
    expect(isBuffer(quiet)).toBe(true)
    expect(isBuffer([1, 2, 3, 4])).toBe(false)
    expect(isBuffer(Array.from({ length: 20 }, () => 'a'))).toBe(false)
    expect(isBuffer('samples')).toBe(false)
  })

  it('measures a buffer', () => {
    expect(bufferStats(quiet)).toEqual({ min: 2068, max: 2070, mean: 2069 })
    expect(bufferStats(loud)).toEqual({ min: -3000, max: 1000, mean: -1000 })
  })

  it('makes a flat buffer of the same length at the mean', () => {
    expect(makeBuffer('flat', quiet)).toEqual(Array.from({ length: 1000 }, () => 2069))
  })

  it('makes a step and a sine that stay visible on a dead channel and keep a live one’s range', () => {
    const step = makeBuffer('step', quiet)
    expect([step[0], step[499], step[500], step[999]]).toEqual([2019, 2019, 2119, 2119])
    const sine = makeBuffer('sine', quiet)
    expect(sine).toHaveLength(1000)
    expect(bufferStats(sine)).toMatchObject({ min: 2019, max: 2119 })
    expect(sine.every(Number.isInteger)).toBe(true)
    expect(bufferStats(makeBuffer('sine', loud))).toMatchObject({ min: -3000, max: 1000 })
  })

  it('reads pasted numbers however they are separated, and nothing else', () => {
    expect(parseSamples('1, 2,3\n4\t-5.5')).toEqual([1, 2, 3, 4, -5.5])
    expect(parseSamples('[10, 20]')).toEqual([10, 20])
    expect(parseSamples('1, two, 3')).toBeNull()
    expect(parseSamples('  ')).toBeNull()
  })
})

describe('stageFields', () => {
  const firmware = { type: 'piezo-sub', ts: 5, freq: 1000, part: 0, left: { gain: 405, samples: Array.from({ length: 1000 }, () => 2068) } }
  const broadcast = { type: 'piezo-dual', ts: 9, freq: 500, left1: Array.from({ length: 500 }, () => 20), source: 'piezo-sub' }

  it('shows the first fields of the first stage, unmarked', () => {
    expect(stageFields([firmware], null, 3)).toEqual({
      changes: 0,
      fields: [
        { path: 'type', text: '"piezo-sub"', changed: false },
        { path: 'ts', text: '5', changed: false },
        { path: 'freq', text: '1000', changed: false },
      ],
    })
  })

  it('shows what a later stage changed and dropped, a buffer as its mean and length, and ignores ts', () => {
    expect(stageFields([broadcast], [firmware])).toEqual({
      changes: 7,
      fields: [
        { path: 'type', text: '"piezo-dual"', changed: true },
        { path: 'freq', text: '500', changed: true },
        { path: 'left1', text: '~20 × 500', changed: true },
        { path: 'source', text: '"piezo-sub"', changed: true },
        { path: 'part', text: 'dropped', changed: true },
        { path: 'left.gain', text: 'dropped', changed: true },
      ],
    })
  })

  it('shows a stage that changed nothing as its own fields, unmarked', () => {
    const { fields, changes } = stageFields([{ ...broadcast, ts: 10 }], [broadcast])
    expect(changes).toBe(0)
    expect(fields.map(f => f.path)).toEqual(['type', 'ts', 'freq', 'left1', 'source'])
    expect(fields.every(f => !f.changed)).toBe(true)
  })

  it('shortens a long value', () => {
    expect(stageFields([{ type: 'log', msg: 'x'.repeat(60) }], null).fields[1].text).toBe(`"${'x'.repeat(26)}…`)
  })
})

describe('cardFeed', () => {
  const input = (source: string, broadcast: Array<Record<string, unknown>>, extra: { normalized?: Array<Record<string, unknown>>, spans?: Record<string, number> } = {}) =>
    ({ source, broadcast, normalized: extra.normalized ?? broadcast, spans: extra.spans ?? {} })
  const zones = (value: number | null) => ({
    leftOuterTemp: value, leftCenterTemp: value, leftInnerTemp: value, rightOuterTemp: value, rightCenterTemp: value, rightInnerTemp: value,
  })

  it('falls back to the pod when no record feeds the card', () => {
    expect(cardFeed('piezo', [input('Pod 2 cover', [{ type: 'capSense' }]), undefined], 0)).toEqual({ source: null, selected: false, notes: [] })
  })

  it('names the hub or cover feeding the card, and marks the card the selected record feeds', () => {
    const records = [input('Pod 5 cover', [{ type: 'piezo-dual' }], { spans: { left1: 5000 } }), input('Pod 5 hub', [{ type: 'frzTemp' }, { type: 'frzHealth', left: { pump: { rpm: 0 } } }])]
    expect(cardFeed('piezo', records, 1)).toEqual({ source: 'Pod 5 cover', selected: false, notes: [] })
    expect(cardFeed('piezo', records, 0)).toEqual({ source: 'Pod 5 cover', selected: true, notes: [] })
    expect(cardFeed('freezer', records, 1)).toEqual({ source: 'Pod 5 hub', selected: true, notes: [] })
  })

  it('warns that a quiet piezo channel can still look busy', () => {
    const { notes } = cardFeed('piezo', [input('Pod 2 cover', [{ type: 'piezo-dual' }], { spans: { left1: 3, right1: 18 } })], 0)
    expect(notes).toEqual(['left1 spans 3 counts and right1 spans 18 counts in this record: a dead, unloaded or perfectly still piezo. The waveform draws it flat or as amplified noise, depending on its scale.'])
  })

  it('reads the piezo spans of the selected record when several records share the type', () => {
    const records = [input('Pod 2 cover', [{ type: 'piezo-dual' }], { spans: { left1: 3 } }), input('Pod 2 cover', [{ type: 'piezo-dual' }], { spans: { left1: 900 } })]
    expect(cardFeed('piezo', records, 1).notes).toEqual([])
    expect(cardFeed('piezo', records, 0).notes).toHaveLength(1)
  })

  it('says which freezer readings are not from the fixture', () => {
    const { notes } = cardFeed('freezer', [input('Pod 3 hub', [{ type: 'frzHealth', left: { pump: { voltage: 12 } } }])], 0)
    expect(notes).toEqual([
      'This hub sends no pump rpm, so 0 rpm here does not mean a stalled pump.',
      'No frzTemp record in this pairing, so the temperatures are this pod’s own.',
    ])
  })

  it('explains a blank bed matrix, and says nothing once a zone reads', () => {
    const blank = input('Pod 2 cover', [{ type: 'bedTemp' }], { normalized: [{ type: 'bedTemp', ...zones(null) }] })
    expect(cardFeed('bedTemp', [blank], 0).notes).toEqual(['All six bed zones report no sensor, so the matrix is blank.'])
    const one = input('Pod 2 cover', [{ type: 'bedTemp' }], { normalized: [{ type: 'bedTemp', ...zones(null), leftCenterTemp: 29.5 }] })
    expect(cardFeed('bedTemp', [one], 0).notes).toEqual([])
  })

  it('always says where the presence label comes from', () => {
    expect(cardFeed('presence', [input('Pod 5 cover', [{ type: 'capSense2' }])], 0).notes).toHaveLength(1)
  })
})
