import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import {
  _resetFirmwareVersionForTest,
  FIRMWARE_VERSION_PATH,
  getFirmwareVersion,
  parseFirmwareVersion,
  readFirmwareVersion,
} from '../firmwareVersion'

const HASH = 'cb31cf9d05e15197723d53491dd99d27331a0357'

describe('parseFirmwareVersion', () => {
  it('accepts a 40-character hex hash', () => {
    expect(parseFirmwareVersion(HASH)).toBe(HASH)
  })

  it('trims surrounding whitespace and the trailing newline', () => {
    expect(parseFirmwareVersion(`${HASH}\n`)).toBe(HASH)
    expect(parseFirmwareVersion(`  ${HASH}\r\n`)).toBe(HASH)
  })

  it('lowercases an uppercase hash', () => {
    expect(parseFirmwareVersion(HASH.toUpperCase())).toBe(HASH)
  })

  it.each([
    ['empty', ''],
    ['whitespace only', ' \n'],
    ['too short', HASH.slice(0, 39)],
    ['too long', `${HASH}0`],
    ['non-hex character', `${HASH.slice(0, 39)}g`],
    ['a second line', `${HASH}\n${HASH}`],
    ['text around the hash', `version ${HASH}`],
    ['markup', '<html>404</html>'],
  ])('rejects %s', (_name, raw) => {
    expect(parseFirmwareVersion(raw)).toBeNull()
  })
})

describe('readFirmwareVersion', () => {
  const dir = mkdtempSync(join(tmpdir(), 'firmware-version-'))
  const file = (name: string, content: string) => {
    const path = join(dir, name)
    writeFileSync(path, content)
    return path
  }
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  it('reads /etc/rat_version by default', () => {
    expect(FIRMWARE_VERSION_PATH).toBe('/etc/rat_version')
  })

  it('returns the hash from a file with a trailing newline', async () => {
    expect(await readFirmwareVersion(file('valid', `${HASH}\n`))).toBe(HASH)
  })

  it('returns null when the file is missing', async () => {
    expect(await readFirmwareVersion(join(dir, 'absent'))).toBeNull()
  })

  it('returns null when the path cannot be read as a file', async () => {
    expect(await readFirmwareVersion(dir)).toBeNull()
  })

  it('returns null for garbage', async () => {
    expect(await readFirmwareVersion(file('garbage', 'not a hash\n'))).toBeNull()
  })
})

describe('getFirmwareVersion', () => {
  it('reads once per process, across module instances, until reset', async () => {
    _resetFirmwareVersionForTest()
    const first = getFirmwareVersion()
    expect(getFirmwareVersion()).toBe(first)
    // No /etc/rat_version on the machine running the tests.
    expect(await first).toBeNull()

    vi.resetModules()
    const reloaded = await import('../firmwareVersion')
    expect(reloaded.getFirmwareVersion()).toBe(first)

    _resetFirmwareVersionForTest()
    expect(getFirmwareVersion()).not.toBe(first)
    _resetFirmwareVersionForTest()
  })
})
