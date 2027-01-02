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

interface SwapOptions {
  swapDir?: string
  /** Simulate an existing swapfile size (MB) at the resolved target path. */
  existingSwapMb?: number
  /** Simulate an existing stale swapfile size (MB) at /swapfile or /persistent/swapfile. */
  staleSwap?: { path: '/swapfile' | '/persistent/swapfile', sizeMb: number }
  /** Simulate node_modules already populated on /persistent. */
  nodeModulesPresent?: boolean
  /** Simulate .next already populated on rootfs. */
  appBuilt?: boolean
}

let tempDir: string
let hostRoot: string

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'sp-partition-'))
  hostRoot = join(tempDir, 'host')
  mkdirSync(join(tempDir, 'etc'), { recursive: true })
  mkdirSync(join(hostRoot, 'persistent/sleepypod-core/node_modules'), { recursive: true })
  mkdirSync(join(hostRoot, 'home/dac/sleepypod-core'), { recursive: true })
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
    .)
      return 1
      ;;
    /*)
      printf 'Filesystem 1M-blocks Used Available Use%% Mounted on\\n/dev/mmcblk0p5 %d %d %d 0%% /\\n' ${layout.rootTotal} ${Math.max(0, layout.rootTotal - layout.rootAvail)} ${layout.rootAvail}
      ;;
    *)
      return 1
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

function runSwapSetup(layout: PartitionLayout, options: SwapOptions = {}) {
  const {
    swapDir = '',
    existingSwapMb,
    staleSwap,
    nodeModulesPresent = false,
    appBuilt = false,
  } = options

  const source = readFileSync(installScriptPath, 'utf8')
  const fstabPath = join(tempDir, 'etc/fstab')
  const callLogPath = join(tempDir, 'calls.log')
  const swapSizeMapPath = join(tempDir, 'swap-sizes.map')

  if (nodeModulesPresent) {
    writeFileSync(join(hostRoot, 'persistent/sleepypod-core/node_modules/.installed'), 'ok')
  }
  if (appBuilt) {
    mkdirSync(join(hostRoot, 'home/dac/sleepypod-core/.next'), { recursive: true })
  }

  const sizeEntries: string[] = []
  if (existingSwapMb !== undefined) {
    const resolvedTarget = swapDir || (layout.persistentMounted === false || (layout.persistentTotal ?? 0) * 100 < layout.rootTotal * 95 ? '/' : '/persistent')
    const targetFile = resolvedTarget === '/' ? '/swapfile' : `${resolvedTarget.replace(/\/$/, '')}/swapfile`
    const fullTarget = join(hostRoot, targetFile)
    mkdirSync(join(fullTarget, '..'), { recursive: true })
    writeFileSync(fullTarget, 'existing')
    sizeEntries.push(`${fullTarget}\t${existingSwapMb}`)
  }
  if (staleSwap) {
    const fullStale = join(hostRoot, staleSwap.path)
    mkdirSync(join(fullStale, '..'), { recursive: true })
    writeFileSync(fullStale, 'stale')
    sizeEntries.push(`${fullStale}\t${staleSwap.sizeMb}`)
  }
  writeFileSync(swapSizeMapPath, sizeEntries.join('\n'))

  const helpers = sliceSection(
    source,
    /^_prefer_persistent_partition\(\)/m,
    /^# Resolve DATA_DIR/m,
    'partition helpers',
  )
  // Sandbox file-existence and du checks under hostRoot so host /swapfile on CI
  // runners never leaks into test behavior.
  const section = sliceSection(
    source,
    /^# Ensure swap exists/m,
    /^# ={20,}\n# Install Node\.js/m,
    'swap setup',
  )
    .replaceAll('/etc/fstab', fstabPath)
    .replaceAll('[ -f "$SWAPFILE" ]', '[ -f "$HOST_ROOT$SWAPFILE" ]')
    .replaceAll('[ ! -f "$SWAPFILE" ]', '[ ! -f "$HOST_ROOT$SWAPFILE" ]')
    .replaceAll('[ -e "$stale" ]', '[ -e "$HOST_ROOT$stale" ]')
    .replaceAll('du -m "$SWAPFILE"', 'du -m "$HOST_ROOT$SWAPFILE"')
    .replaceAll('[ ! -d "$_swap_nm_dir" ]', '[ ! -d "$HOST_ROOT$_swap_nm_dir" ]')
    .replaceAll('ls -A "$_swap_nm_dir"', 'ls -A "$HOST_ROOT$_swap_nm_dir"')
    .replaceAll('[ ! -d "$_swap_app_dir/.next" ]', '[ ! -d "$HOST_ROOT$_swap_app_dir/.next" ]')
    .replaceAll('mkdir -p "$swap_target_dir"', 'mkdir -p "$HOST_ROOT$swap_target_dir"; echo "mkdir -p $swap_target_dir" >> "$CALL_LOG"')

  const script = [
    'set -euo pipefail',
    makeFsStubs(layout),
    helpers,
    `HOST_ROOT='${hostRoot}'`,
    `CALL_LOG='${callLogPath}'`,
    `SWAP_SIZE_MAP='${swapSizeMapPath}'`,
    ': > "$CALL_LOG"',
    'du() {',
    '  local target="${@: -1}"',
    '  local sz',
    '  sz=$(awk -F\'\t\' -v p="$target" \'$1==p {print $2}\' "$SWAP_SIZE_MAP")',
    '  [ -n "$sz" ] && printf "%s\\t%s\\n" "$sz" "$target"',
    '}',
    'swapon() {',
    '  if [ "${1:-}" = "--show=NAME" ]; then return 1; fi',
    '  echo "swapon $*" >> "$CALL_LOG"',
    '}',
    'swapoff() { echo "swapoff $*" >> "$CALL_LOG"; }',
    'fallocate() { echo "fallocate $*" >> "$CALL_LOG"; }',
    'dd() { echo "dd $*" >> "$CALL_LOG"; }',
    'chmod() { echo "chmod $*" >> "$CALL_LOG"; }',
    'mkswap() { echo "mkswap $*" >> "$CALL_LOG"; }',
    'rm() {',
    '  echo "rm $*" >> "$CALL_LOG"',
    '  local target="${@: -1}"',
    '  command rm -f "$HOST_ROOT$target" 2>/dev/null || true',
    '}',
    'sed() {',
    '  if [ "${1:-}" = "-i" ] && [ "$(uname -s)" = "Darwin" ]; then',
    '    shift',
    '    command sed -i "" "$@"',
    '  else',
    '    command sed "$@"',
    '  fi',
    '}',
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
    expect(res.swapSizeMb).toBe(487)
    expect(POD_5_H08.persistentAvail - res.swapSizeMb).toBeGreaterThanOrEqual(1200)
    expect(res.calls).toContain('fallocate -l 487M /persistent/swapfile')
  })

  it('reserves space for node_modules on a fresh Pod 5 H08 with a 222 MB backup on /persistent', () => {
    const res = runSwapSetup({ ...POD_5_H08, persistentAvail: 1607 })
    expect(res.swapfile).toBe('/persistent/swapfile')
    expect(res.swapSizeMb).toBe(407)
    expect(1607 - res.swapSizeMb - 700).toBe(500)
  })

  it('skips swap on fresh Pod 5 H08 when --swap-dir / leaves insufficient room for rootfs payloads', () => {
    const res = runSwapSetup(POD_5_H08, { swapDir: '/' })
    expect(res.swapfile).toBe('/swapfile')
    expect(res.swapReason).toContain('override')
    expect(res.swapSizeMb).toBe(0)
    expect(res.calls.filter(c => c.startsWith('fallocate') || c.startsWith('swapon'))).toEqual([])
    expect(res.fstab).toBe('')
  })

  it('caps swap to preserve the 500 MB free-space floor when node_modules is already installed', () => {
    const res = runSwapSetup({
      rootTotal: 1949,
      rootAvail: 400,
      persistentTotal: 1948,
      persistentAvail: 800,
    }, { nodeModulesPresent: true })
    expect(res.swapfile).toBe('/persistent/swapfile')
    expect(res.swapSizeMb).toBe(300)
    expect(res.calls).toContain('fallocate -l 300M /persistent/swapfile')
  })

  it('skips creating swap on a fresh /persistent with only 800 MB free (before node_modules)', () => {
    const res = runSwapSetup({
      rootTotal: 1949,
      rootAvail: 400,
      persistentTotal: 1948,
      persistentAvail: 800,
    })
    expect(res.swapSizeMb).toBe(0)
    expect(res.calls.filter(c => c.startsWith('fallocate') || c.startsWith('dd') || c.startsWith('mkswap') || c.startsWith('swapon'))).toEqual([])
    expect(res.fstab).toBe('')
    expect(res.stderr).toMatch(/skipping swap/i)
  })

  it('removes a stale swapfile before computing swap size and creates missing --swap-dir parent', () => {
    const customMount = join(tempDir, 'mnt/custom')
    mkdirSync(customMount, { recursive: true })
    const customSwapDir = join(customMount, 'nested-swap')
    const res = runSwapSetup({
      ...POD_5_H08,
      extraMounts: { [customMount]: { total: 4096, avail: 3000 } },
    }, {
      swapDir: customSwapDir,
      staleSwap: { path: '/swapfile', sizeMb: 1024 },
    })
    expect(res.swapfile).toBe(`${customSwapDir}/swapfile`)
    expect(res.swapReason).toContain('override')
    expect(res.swapSizeMb).toBe(1024)
    expect(res.calls.indexOf('rm -f /swapfile')).toBeLessThan(res.calls.indexOf(`mkdir -p ${customSwapDir}`))
    expect(res.calls.indexOf(`mkdir -p ${customSwapDir}`)).toBeLessThan(res.calls.indexOf(`fallocate -l 1024M ${customSwapDir}/swapfile`))
  })

  it('terminates cleanly for a non-existent relative --swap-dir when df fails on "."', () => {
    const res = runSwapSetup(POD_5_H08, { swapDir: 'relative/missing/swap' })
    expect(res.swapSizeMb).toBe(0)
    expect(res.stderr).toMatch(/skipping swap/i)
  })

  it('shrinks an existing oversized 1024 MB swapfile on re-install', () => {
    const res = runSwapSetup({
      ...POD_5_H08,
      persistentAvail: 800,
    }, {
      existingSwapMb: 1024,
      nodeModulesPresent: true,
    })
    expect(res.swapfile).toBe('/persistent/swapfile')
    expect(res.swapSizeMb).toBe(487)
    expect(res.calls).toContain('rm -f /persistent/swapfile')
    expect(res.calls).toContain('fallocate -l 487M /persistent/swapfile')
    expect(res.calls).toContain('swapon /persistent/swapfile')
  })

  it('removes an oversized swapfile and clears fstab when free space cannot meet the floor', () => {
    writeFileSync(join(tempDir, 'etc/fstab'), '/persistent/swapfile none swap sw,nofail 0 0\n')
    const res = runSwapSetup({
      ...POD_5_H08,
      persistentAvail: 38,
    }, {
      existingSwapMb: 512,
      nodeModulesPresent: true,
    })
    expect(res.swapSizeMb).toBe(0)
    expect(res.calls).toContain('rm -f /persistent/swapfile')
    expect(res.calls.filter(c => c.startsWith('fallocate') || c.startsWith('swapon'))).toEqual([])
    expect(res.fstab).toBe('')
    expect(res.stderr).toMatch(/skipping swap/i)
  })
})
