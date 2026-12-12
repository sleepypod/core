type Frame = Record<string, unknown>

/** JSON with objects indented and number arrays kept on one line, so a 1,000-sample buffer stays readable. */
export function formatPayload(value: unknown): string {
  const inline: string[] = []
  const text = JSON.stringify(value, (_key, v: unknown) => {
    if (!Array.isArray(v) || v.length === 0 || !v.every(x => typeof x === 'number' || x === null)) return v
    inline.push(JSON.stringify(v))
    return `\u0000${inline.length - 1}`
  }, 2)
  return (text ?? 'null').replace(/"\\u0000(\d+)"/g, (_match, i: string) => inline[Number(i)])
}

/** Parse the editor text. A record must be a JSON object. */
export function parsePayload(text: string): { record: Frame } | { error: string } {
  let value: unknown
  try {
    value = JSON.parse(text)
  }
  catch (error) {
    return { error: error instanceof Error ? error.message : 'Not valid JSON' }
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return { error: 'A record is a JSON object' }
  return { record: value as Frame }
}

export interface JsonToken {
  text: string
  kind: 'key' | 'string' | 'number' | 'literal' | 'plain'
}

const JSON_TOKEN = /("(?:\\.|[^"\\])*")(\s*:)?|\b(?:true|false|null)\b|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g

/** Split JSON text into coloured runs. A run of numbers and separators stays one token, so a long sample array is one span. */
export function tokenizeJson(text: string): JsonToken[] {
  const tokens: JsonToken[] = []
  const push = (chunk: string, kind: JsonToken['kind']) => {
    if (!chunk) return
    const last = tokens.at(-1)
    // Fold "1,2,3" into one number token instead of one span per sample.
    if (kind === last?.kind && (kind === 'number' || kind === 'plain')) last.text += chunk
    else if (kind === 'plain' && chunk === ',' && last?.kind === 'number') last.text += chunk
    else tokens.push({ text: chunk, kind })
  }
  let at = 0
  for (const match of text.matchAll(JSON_TOKEN)) {
    push(text.slice(at, match.index), 'plain')
    const [whole, quoted, colon] = match
    if (quoted && colon) {
      push(quoted, 'key')
      push(colon, 'plain')
    }
    else {
      push(whole, quoted ? 'string' : /^[tfn]/.test(whole) ? 'literal' : 'number')
    }
    at = match.index + whole.length
  }
  push(text.slice(at), 'plain')
  return tokens
}

/**
 * The frames to stream for a pairing: one per type. When several records
 * share a type (capSense for an empty bed and for each side), the one being
 * edited wins, so picking a variant switches what the cards show.
 */
export function streamFrames(results: ReadonlyArray<{ broadcast: Frame[] } | undefined>, selected: number): Frame[] {
  const byType = new Map<unknown, Frame>()
  const add = (result: { broadcast: Frame[] } | undefined, replace: boolean) => {
    for (const frame of result?.broadcast ?? []) if (replace || !byType.has(frame.type)) byType.set(frame.type, frame)
  }
  results.forEach(result => add(result, false))
  add(results[selected], true)
  return [...byType.values()]
}
