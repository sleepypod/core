// @vitest-environment node
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const installScriptPath = resolve('scripts/install')
const relocationHelpersPath = resolve('scripts/lib/relocation-helpers')

interface PartitionLayout {
  rootTotal: number
  rootAvail: number
  persistentMounted?: boolean
  persistentTotal?: number
  persistentAvail?: number
  /** Extra mount points reported by df/mountpoint (e.g. for --swap-dir tests). */
  extraMounts?: Record<string, { total: number, avail: number }>
}

let tempDir: string

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'sp-partition-'))
  mkdirSync(join(tempDir, 'etc'), { recursive: true })
  writeFileSync(join(tempDir, 'etc/fstab'), '')
})

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true })
})

/** Builds bash stubs for df and mountpoint so the real scripts evaluate any pod layout. */
function makeFsStubs(layout: PartitionLayout): string {
  const persistentMounted = layout.persistentMounted ?? true
  const persistentTotal = layout.persistentTotal ?? 0
  const persistentAvail = layout.persistentAvail ?? 0

  const extraDfCases = Object.entries(layout.extraMounts ?? {})
    .map(([path, { total, avail }]) => [
      `    '${path}') printf 'Filesystem 1M-blocks Used Available Use%% Mounted on\\n/dev/mock %d %d %d 0%% %s\\n' ${total} ${Math.max(0, total - avail)} ${avail} '${path}' ;;`,
      `    '${path}'/*) return 1 ;;`,
    ].join('\n'))
    .join('\n')

  return `
mountpoint() {
  if [ "$1" = "-q" ]; then
    case "$2" in
      /persistent) [ "${persistentMounted ? '1' : '0'}" = "1" ] ;;
      *) return 1 ;;
    esac
    return $?
  fi
  return 1
}

df() {
  local target=""
  for arg in "$@"; do
    case "$arg" in
      -*) ;;
      *) target="$arg" ;;
    esac
  done
  case "$target" in
    /persistent|/persistent/*)
      printf 'Filesystem 1M-blocks Used Available Use%% Mounted on\\n/dev/mmcblk0p8 %d %d %d 0%% /persistent\\n' ${persistentTotal} ${Math.max(0, persistentTotal - persistentAvail)} ${persistentAvail}
      ;;
${extraDfCases}
    *)
      printf 'Filesystem 1M-blocks Used Available Use%% Mounted on\\n/dev/mmcblk0p5 %d %d %d 0%% /\\n' ${layout.rootTotal} ${Math.max(0, layout.rootTotal - layout.rootAvail)} ${layout.rootAvail}
      ;;
  esac
}
`
}

function sliceSection(source: string, startPattern: RegExp, endPattern: RegExp, label: string): string {
  const startMatch = source.match(startPattern)
  if (!startMatch || startMatch.index === undefined) {
    throw new Error(`Could not find start of ${label} in scripts/install`)
  }
  const rest = source.slice(startMatch.index)
  const endMatch = rest.match(endPattern)
  if (!endMatch || endMatch.index === undefined) {
    throw new Error(`Could not find end of ${label} in scripts/install`)
  }
  return rest.slice(0, endMatch.index)
}

function runDataDirPicker(layout: PartitionLayout, args: string[] = [], env: Record<string, string> = {}) {
  const source = readFileSync(installScriptPath, 'utf8')
  const section = sliceSection(
    source,
    /^NODE_MODULES_DIR=/m,
    /^# Restore mode —/m,
    'DATA_DIR picker',
  ).replaceAll('/etc/sleepypod/data-dir', join(tempDir, 'etc/sleepypod-data-dir'))

  const script = [
    'set -euo pipefail',
    makeFsStubs(layout),
    `set -- ${args.map(a => `'${a.replaceAll('\'', '\'\\\'\'')}'`).join(' ')}`,
    section,
    'printf "DATA_DIR=%s\\nDATA_DIR_REASON=%s\\n" "$DATA_DIR" "$DATA_DIR_REASON"',
  ].join('\n')

  const result = spawnSync('/bin/bash', ['-c', script], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
  })
  expect(result.status, result.stderr).toBe(0)
  return {
    dataDir: result.stdout.match(/^DATA_DIR=(.*)$/m)?.[1] ?? '',
    reason: result.stdout.match(/^DATA_DIR_REASON=(.*)$/m)?.[1] ?? '',
  }
}

function runSwapSetup(layout: PartitionLayout, swapDir = '') {
  const source = readFileSync(installScriptPath, 'utf8')
  const fstabPath = join(tempDir, 'etc/fstab')
  const callLogPath = join(tempDir, 'calls.log')
  const helper = sliceSection(
    source,
    /^_prefer_persistent_partition\(\)/m,
    /^# Resolve DATA_DIR/m,
    '_prefer_persistent_partition helper',
  )
  const section = sliceSection(
    source,
    /^# Ensure swap exists/m,
    /^# ={20,}\n# Install Node\.js/m,
    'swap setup',
  ).replaceAll('/etc/fstab', fstabPath)

  const script = [
    'set -euo pipefail',
    makeFsStubs(layout),
    helper,
    `CALL_LOG='${callLogPath}'`,
    `: > "$CALL_LOG"`,
    'swapon() {',
    '  if [ "${1:-}" = "--show=NAME" ]; then return 1; fi',
    '  echo "swapon $*" >> "$CALL_LOG"',
    '}',
    'swapoff() { echo "swapoff $*" >> "$CALL_LOG"; }',
    'fallocate() { echo "fallocate $*" >> "$CALL_LOG"; }',
    'dd() { echo "dd $*" >> "$CALL_LOG"; }',
    'chmod() { echo "chmod $*" >> "$CALL_LOG"; }',
    'mkswap() { echo "mkswap $*" >> "$CALL_LOG"; }',
    'rm() { echo "rm $*" >> "$CALL_LOG"; }',
    `SWAP_DIR='${swapDir.replaceAll('\'', '\'\\\'\'')}'`,
    section,
    'printf "SWAP_SIZE_MB=%s\\nSWAPFILE=%s\\nSWAP_TARGET=%s\\nSWAP_REASON=%s\\n" "${SWAP_SIZE_MB:-}" "${SWAPFILE:-}" "${swap_target_dir:-}" "${swap_reason:-}"',
  ].join('\n')

  const result = spawnSync('/bin/bash', ['-c', script], {
    encoding: 'utf8',
    env: process.env,
  })
  expect(result.status, result.stderr).toBe(0)
  const calls = readFileSync(callLogPath, 'utf8').trim().split('\n').filter(Boolean)
  const fstab = readFileSync(fstabPath, 'utf8').trim()
  return {
    stdout: result.stdout,
    stderr: result.stderr,
    calls,
    fstab,
    swapSizeMb: Number(result.stdout.match(/^SWAP_SIZE_MB=(.*)$/m)?.[1] ?? 'NaN'),
    swapfile: result.stdout.match(/^SWAPFILE=(.*)$/m)?.[1] ?? '',
    swapTarget: result.stdout.match(/^SWAP_TARGET=(.*)$/m)?.[1] ?? '',
    swapReason: result.stdout.match(/^SWAP_REASON=(.*)$/m)?.[1] ?? '',
  }
}

function runNodeModulesPicker(layout: PartitionLayout) {
  const script = [
    'set -euo pipefail',
    `source '${relocationHelpersPath}'`,
    makeFsStubs(layout),
    '_auto_pick_node_modules_target /home/dac/sleepypod-core/node_modules',
  ].join('\n')

  const result = spawnSync('/bin/bash', ['-c', script], {
    encoding: 'utf8',
    env: process.env,
  })
  expect(result.status, result.stderr).toBe(0)
  return result.stdout.trim()
}

const POD_5_H08 = {
  rootTotal: 1949,
  rootAvail: 1271,
  persistentTotal: 1948,
  persistentAvail: 1829,
} satisfies PartitionLayout

const POD_4_5_STOCK: PartitionLayout = {
  rootTotal: 5800,
  rootAvail: 3500,
  persistentTotal: 15000,
  persistentAvail: 12000,
}

const POD_3_SD: PartitionLayout = {
  rootTotal: 6600,
  rootAvail: 4500,
  persistentTotal: 966,
  persistentAvail: 700,
}

const PERSISTENT_UNMOUNTED: PartitionLayout = {
  rootTotal: 1949,
  rootAvail: 1271,
  persistentMounted: false,
  persistentTotal: 1948,
  persistentAvail: 1829,
}

describe('partition auto-picker tie-break', () => {
  it.each([
    ['Pod 5 H08 (1949 vs 1948 MB)', POD_5_H08, '/persistent/sleepypod-data', '/persistent/swapfile', '/persistent/sleepypod-core/node_modules'],
    ['Pod 4/5 stock (5.8 vs 15 GB)', POD_4_5_STOCK, '/persistent/sleepypod-data', '/persistent/swapfile', '/persistent/sleepypod-core/node_modules'],
    ['Pod 3 + SD card (6.6 vs 0.96 GB)', POD_3_SD, '/sleepypod-data', '/swapfile', '/home/dac/sleepypod-core/node_modules'],
    ['exact tie (2000 vs 2000 MB)', { rootTotal: 2000, rootAvail: 1500, persistentTotal: 2000, persistentAvail: 1500 }, '/persistent/sleepypod-data', '/persistent/swapfile', '/persistent/sleepypod-core/node_modules'],
    ['meaningfully larger rootfs (1949 vs 1500 MB)', { rootTotal: 1949, rootAvail: 1200, persistentTotal: 1500, persistentAvail: 1200 }, '/sleepypod-data', '/swapfile', '/home/dac/sleepypod-core/node_modules'],
    ['/persistent unmounted', PERSISTENT_UNMOUNTED, '/sleepypod-data', '/swapfile', '/home/dac/sleepypod-core/node_modules'],
  ])('picks %s consistently for DATA_DIR, SWAP_DIR, and node_modules', (_label, layout, expectedDataDir, expectedSwapfile, expectedNodeModules) => {
    expect(runDataDirPicker(layout).dataDir).toBe(expectedDataDir)
    expect(runSwapSetup(layout).swapfile).toBe(expectedSwapfile)
    expect(runNodeModulesPicker(layout)).toBe(expectedNodeModules)
  })
})

describe('swap file sizing', () => {
  it('keeps 1024 MB on Pod 4/5 stock where /persistent has plenty of room', () => {
    const res = runSwapSetup(POD_4_5_STOCK)
    expect(res.swapfile).toBe('/persistent/swapfile')
    expect(res.swapSizeMb).toBe(1024)
    expect(res.calls).toContain('fallocate -l 1024M /persistent/swapfile')
    expect(res.fstab).toContain('/persistent/swapfile none swap sw,nofail 0 0')
  })

  it('keeps 1024 MB on Pod 3 + SD card where rootfs has plenty of room', () => {
    const res = runSwapSetup(POD_3_SD)
    expect(res.swapfile).toBe('/swapfile')
    expect(res.swapSizeMb).toBe(1024)
    expect(res.calls).toContain('fallocate -l 1024M /swapfile')
  })

  it('scales swap down on Pod 5 H08 so /persistent keeps headroom for node_modules and updates', () => {
    const res = runSwapSetup(POD_5_H08)
    expect(res.swapfile).toBe('/persistent/swapfile')
    expect(res.swapSizeMb).toBeGreaterThanOrEqual(256)
    expect(res.swapSizeMb).toBeLessThanOrEqual(512)
    expect(POD_5_H08.persistentAvail - res.swapSizeMb).toBeGreaterThanOrEqual(1200)
    expect(res.calls).toContain(`fallocate -l ${res.swapSizeMb}M /persistent/swapfile`)
  })

  it('honors --swap-dir override while still protecting a tight target partition', () => {
    const res = runSwapSetup(POD_5_H08, '/')
    expect(res.swapfile).toBe('/swapfile')
    expect(res.swapReason).toContain('override')
    expect(res.swapSizeMb).toBeGreaterThanOrEqual(256)
    expect(POD_5_H08.rootAvail - res.swapSizeMb).toBeGreaterThanOrEqual(500)
    expect(res.calls).toContain(`fallocate -l ${res.swapSizeMb}M /swapfile`)
  })

  it('caps swap to preserve the 500 MB free-space floor when available space is tight', () => {
    const res = runSwapSetup({
      rootTotal: 1949,
      rootAvail: 400,
      persistentTotal: 1948,
      persistentAvail: 800,
    })
    expect(res.swapfile).toBe('/persistent/swapfile')
    expect(res.swapSizeMb).toBe(300)
    expect(res.calls).toContain('fallocate -l 300M /persistent/swapfile')
  })

  it('honors --swap-dir override for a non-existent nested path on a custom mount', () => {
    const customMount = join(tempDir, 'mnt/custom')
    mkdirSync(customMount, { recursive: true })
    const customSwapDir = join(customMount, 'nested-swap')
    const res = runSwapSetup({
      ...POD_5_H08,
      extraMounts: { [customMount]: { total: 4096, avail: 3000 } },
    }, customSwapDir)
    expect(res.swapfile).toBe(`${customSwapDir}/swapfile`)
    expect(res.swapReason).toContain('override')
    expect(res.swapSizeMb).toBe(1024)
    expect(res.calls).toContain(`fallocate -l 1024M ${customSwapDir}/swapfile`)
  })

  it('skips creating swap and leaves fstab untouched when free space cannot meet the floor', () => {
    const res = runSwapSetup({
      rootTotal: 1949,
      rootAvail: 400,
      persistentTotal: 1948,
      persistentAvail: 550,
    })
    expect(res.swapSizeMb).toBe(0)
    expect(res.calls.filter(c => c.startsWith('fallocate') || c.startsWith('dd') || c.startsWith('mkswap') || c.startsWith('swapon'))).toEqual([])
    expect(res.fstab).toBe('')
    expect(res.stderr).toMatch(/skipping swap/i)
  })
})
