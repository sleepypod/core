import { readFile } from 'node:fs/promises'

/** The firmware image's build hash, written by Eight Sleep's build (see `scripts/bin/sp-info`). */
export const FIRMWARE_VERSION_PATH = '/etc/rat_version'

/** The 40-character hex build hash, or null when the content is anything else. */
export function parseFirmwareVersion(raw: string): string | null {
  const version = raw.trim()
  return /^[0-9a-f]{40}$/i.test(version) ? version.toLowerCase() : null
}

/**
 * The pod's firmware build hash. Null off a pod (dev box, demo) and when the
 * file is unreadable or holds something other than a hash; never throws.
 */
export async function readFirmwareVersion(path: string = FIRMWARE_VERSION_PATH): Promise<string | null> {
  try {
    return parseFirmwareVersion(await readFile(path, 'utf-8'))
  }
  catch {
    return null
  }
}

const versionState = globalThis as typeof globalThis & {
  __firmwareVersionPromise?: Promise<string | null> | null
}

/**
 * `readFirmwareVersion`, once per process: the firmware cannot change while
 * this process is alive (a firmware update reboots the pod), and both the
 * Settings card and the MQTT bridge poll for it.
 */
export function getFirmwareVersion(): Promise<string | null> {
  versionState.__firmwareVersionPromise ??= readFirmwareVersion()
  return versionState.__firmwareVersionPromise
}

/** Test-only: forget the memoized read so each case sees a fresh process. */
export function _resetFirmwareVersionForTest(): void {
  versionState.__firmwareVersionPromise = null
}
