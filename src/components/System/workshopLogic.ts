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
export function parsePayload(text: string): { record: Record<string, unknown> } | { error: string } {
  let value: unknown
  try {
    value = JSON.parse(text)
  }
  catch (error) {
    return { error: error instanceof Error ? error.message : 'Not valid JSON' }
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return { error: 'A record is a JSON object' }
  return { record: value as Record<string, unknown> }
}
