import { readFile } from 'node:fs/promises'

/** The firmware image's build hash, written by Eight Sleep's build (see `scripts/bin/sp-info`). */
export const FIRMWARE_VERSION_PATH = '/etc/rat_version'

/** The 40-character hex build hash, or null when the content is anything else. */
export function parseFirmwareVersion(raw: string): string | null {
  const version = raw.trim()
  return /^[0-9a-f]{40}$/i.test(version) ? version.toLowerCase() : null
}

type ReadText = (path: string) => Promise<string>

const readText: ReadText = path => readFile(path, 'utf-8')

/**
 * One read of the version file. `settled` is true for an answer that will not
 * change while this process is alive: a parsed hash, or no such file. Any
 * other read error, or content that is not a hash, may be a bad moment.
 */
async function probeFirmwareVersion(path: string, read: ReadText): Promise<{ version: string | null, settled: boolean }> {
  try {
    const version = parseFirmwareVersion(await read(path))
    return { version, settled: version !== null }
  }
  catch (err) {
    return { version: null, settled: (err as NodeJS.ErrnoException)?.code === 'ENOENT' }
  }
}

/**
 * The pod's firmware build hash. Null off a pod (dev box, demo) and when the
 * file is unreadable or holds something other than a hash; never throws.
 */
export async function readFirmwareVersion(path: string = FIRMWARE_VERSION_PATH): Promise<string | null> {
  return (await probeFirmwareVersion(path, readText)).version
}

const versionState = globalThis as typeof globalThis & {
  __firmwareVersionPromise?: Promise<string | null> | null
}

/**
 * The firmware version, read once per process: the firmware cannot change
 * while this process is alive (a firmware update reboots the pod), and both
 * the Settings card and the MQTT bridge poll for it. A read that failed for
 * any reason other than a missing file is served once but not memoized, so
 * the next call retries.
 */
export function getFirmwareVersion(read: ReadText = readText): Promise<string | null> {
  versionState.__firmwareVersionPromise ??= probeFirmwareVersion(FIRMWARE_VERSION_PATH, read).then(({ version, settled }) => {
    if (!settled) versionState.__firmwareVersionPromise = null
    return version
  })
  return versionState.__firmwareVersionPromise
}

/** Test-only: forget the memoized read so each case sees a fresh process. */
export function _resetFirmwareVersionForTest(): void {
  versionState.__firmwareVersionPromise = null
}
