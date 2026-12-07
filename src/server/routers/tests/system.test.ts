/**
 * Tests for the system router — internetStatus, setInternetAccess (block/
 * unblock + lock + error wrap), wifiStatus parsing, triggerUpdate spawn,
 * reboot (delayed),
 * getLogSources active flag, getLogs newest-first reversal + ENOENT fallback,
 * getDiskUsage parse + dev fallback, getStorageBreakdown nullable mounts,
 * getVersion git-info parse + fallback.
 *
 * child_process.execFile + spawn, fs/promises, and node:fs are mocked.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const recordingMock = vi.hoisted(() => ({
  get: vi.fn(() => ({ loggingMode: 'quiet', debugUntil: null, healthHistory: true, rawArchive: true })),
  set: vi.fn(() => ({ loggingMode: 'off', debugUntil: null, healthHistory: true, rawArchive: true })),
}))
vi.mock('@/src/lib/recordingStore', () => ({ getRecordingPolicy: recordingMock.get, setRecordingPolicy: recordingMock.set }))

const rebootMock = vi.hoisted(() => ({ rebootSystem: vi.fn(async () => undefined) }))
vi.mock('@/src/hardware/systemReboot', () => ({ rebootSystem: rebootMock.rebootSystem }))

const execMock = vi.hoisted(() => ({
  execFile: vi.fn((..._args: unknown[]) => {
    const cb = _args[_args.length - 1] as (e: unknown, o: { stdout: string }) => void
    cb(null, { stdout: '' })
  }),
  spawn: vi.fn(() => ({
    on: vi.fn(),
    unref: vi.fn(),
  })),
}))

const fsPromisesMock = vi.hoisted(() => ({
  readdir: vi.fn(async () => []),
  readFile: vi.fn(async () => ''),
  writeFile: vi.fn(async () => undefined),
  mkdir: vi.fn(async () => undefined),
  rename: vi.fn(async () => undefined),
  unlink: vi.fn(async () => undefined),
  access: vi.fn(async () => undefined),
  stat: vi.fn(async () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }) }),
}))

// getSensorSource reads the stream's startup pick + frame times in-process.
const sensorMock = vi.hoisted(() => ({
  frameTimes: {} as Record<string, number>,
  perf: { sensorSource: 'pending' as 'pending' | 'raw' | 'nats', firstFrameMs: null as number | null, uptimeSeconds: 12 },
  natsPrefix: null as string | null | Error,
  natsStats: null as Record<string, unknown> | null,
}))
vi.mock('@/src/streaming/piezoStream', () => ({
  getSensorFrameTimes: () => sensorMock.frameTimes,
  getNatsSourceStats: () => sensorMock.natsStats,
  readNatsSubjectPrefix: async () => {
    if (sensorMock.natsPrefix instanceof Error) throw sensorMock.natsPrefix
    return sensorMock.natsPrefix
  },
}))
vi.mock('@/src/lib/serverPerformance', () => ({
  getServerPerformance: () => sensorMock.perf,
}))

const fsSyncMock = vi.hoisted(() => ({
  // Default: throw so resolveExec falls back to bare names (matches dev/macOS).
  // The fallback `return name` branch in resolveExec is exercised at module load.
  accessSync: vi.fn(() => { throw new Error('ENOENT') }),
  constants: { X_OK: 1 },
}))

vi.mock('node:child_process', () => ({
  execFile: execMock.execFile,
  spawn: execMock.spawn,
  default: { execFile: execMock.execFile, spawn: execMock.spawn },
}))
vi.mock('node:fs/promises', () => ({ ...fsPromisesMock, default: fsPromisesMock }))
vi.mock('node:fs', () => ({ ...fsSyncMock, default: fsSyncMock }))

const { systemRouter, getFirmwareSignals, _resetFirmwareSignalsForTest } = await import('@/src/server/routers/system')
const { _resetFirmwareVersionForTest } = await import('@/src/lib/firmwareVersion')
const caller = systemRouter.createCaller({})

beforeEach(() => {
  execMock.execFile.mockReset()
  execMock.execFile.mockImplementation((...args: unknown[]) => {
    const cb = args[args.length - 1] as (e: unknown, o: { stdout: string }) => void
    cb(null, { stdout: '' })
  })
  execMock.spawn.mockReset().mockReturnValue({ on: vi.fn(), unref: vi.fn() } as never)
  fsPromisesMock.readdir.mockReset().mockResolvedValue([])
  fsPromisesMock.readFile.mockReset().mockResolvedValue('')
  fsPromisesMock.writeFile.mockReset().mockResolvedValue(undefined)
  fsPromisesMock.mkdir.mockReset().mockResolvedValue(undefined)
  fsPromisesMock.rename.mockReset().mockResolvedValue(undefined)
  fsPromisesMock.unlink.mockReset().mockResolvedValue(undefined)
  fsPromisesMock.stat.mockReset().mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }))
  sensorMock.frameTimes = {}
  sensorMock.perf = { sensorSource: 'pending', firstFrameMs: null, uptimeSeconds: 12 }
  delete process.env.PIEZO_SENSOR_SOURCE
  delete process.env.PIEZO_NATS_DISABLED
  _resetFirmwareSignalsForTest()
  _resetFirmwareVersionForTest()
})

// Helper: queue execFile responses by command-name match
function queueExec(matcher: (file: string, args: string[]) => boolean, response: { stdout?: string, error?: Error }) {
  execMock.execFile.mockImplementationOnce((...allArgs: unknown[]) => {
    const file = allArgs[0] as string
    const args = (allArgs[1] as string[]) ?? []
    const cb = allArgs[allArgs.length - 1] as (e: unknown, o: { stdout: string }) => void
    if (matcher(file, args)) {
      if (response.error) cb(response.error, { stdout: '' })
      else cb(null, { stdout: response.stdout ?? '' })
    }
    else {
      cb(null, { stdout: '' })
    }
  })
}

interface ExecCall { file: string, args: string[], options: Record<string, unknown> | undefined }

/**
 * Records every execFile invocation (file + args + options) so tests can assert
 * the *exact* commands the router shells out — this is what kills the large
 * cluster of StringLiteral / ArrayDeclaration / ObjectLiteral mutants on the
 * df / du / iptables / journalctl / systemctl / nmcli calls. The `responder`
 * returns the stdout string for a given (file, args).
 *
 * promisify(execFile) calls the mock as (file, args, options, cb) when options
 * are passed, (file, args, cb) with args only, or (file, cb) with neither — so
 * options live at index 2 only when there are 4 positional arguments.
 */
function recordExec(responder: (file: string, args: string[]) => string = () => ''): ExecCall[] {
  const calls: ExecCall[] = []
  execMock.execFile.mockImplementation((...allArgs: unknown[]) => {
    const file = allArgs[0] as string
    const args = Array.isArray(allArgs[1]) ? (allArgs[1] as string[]) : []
    const options = allArgs.length === 4 ? (allArgs[2] as Record<string, unknown>) : undefined
    const cb = allArgs[allArgs.length - 1] as (e: unknown, o: { stdout: string }) => void
    calls.push({ file, args, options })
    cb(null, { stdout: responder(file, args) })
  })
  return calls
}

// Find the first recorded call to a given binary, asserting it happened.
function callTo(calls: ExecCall[], file: string): ExecCall {
  const c = calls.find(call => call.file === file)
  if (!c) throw new Error(`expected an execFile call to "${file}", saw: ${calls.map(x => x.file).join(', ')}`)
  return c
}

const BLOCKED_OUTPUT = '-P OUTPUT ACCEPT\n-A OUTPUT -d 10.0.0.0/8 -j ACCEPT\n-A OUTPUT -j DROP\n'
const OPEN_OUTPUT = '-P OUTPUT ACCEPT\n'
const CHOICE_FILE = 'internet-access'

/** Answer `iptables -S <chain>` from a listing per chain; everything else succeeds silently. */
function serveChains(chains: Record<string, string>) {
  return recordExec((file, args) => (file === 'iptables' && args[0] === '-S' ? chains[args[1] ?? ''] ?? '' : ''))
}

function savedChoice(): string | undefined {
  const call = fsPromisesMock.writeFile.mock.calls.at(-1) as unknown as [string, string] | undefined
  expect(fsPromisesMock.rename).toHaveBeenCalledWith(call?.[0], expect.stringMatching(new RegExp(`(^|/)${CHOICE_FILE}$`)))
  return call?.[1]
}

describe('system.internetStatus', () => {
  it('returns blocked=true when OUTPUT ends in DROP', async () => {
    serveChains({ OUTPUT: BLOCKED_OUTPUT })
    const result = await caller.internetStatus({})
    expect(result.blocked).toBe(true)
  })

  it('returns blocked=true for a DROP policy with no rules (installer block_wan fallback)', async () => {
    serveChains({ OUTPUT: '-P OUTPUT DROP\n' })
    expect((await caller.internetStatus({})).blocked).toBe(true)
  })

  it('follows the jump into SLEEPYPOD-BLOCK (scripts/internet-control block and restore)', async () => {
    serveChains({
      'OUTPUT': '-P OUTPUT ACCEPT\n-A OUTPUT -j SLEEPYPOD-BLOCK\n',
      'SLEEPYPOD-BLOCK': '-N SLEEPYPOD-BLOCK\n-A SLEEPYPOD-BLOCK -o lo -j ACCEPT\n-A SLEEPYPOD-BLOCK -j DROP\n',
    })
    expect((await caller.internetStatus({})).blocked).toBe(true)
  })

  it('returns blocked=false when an unconditional ACCEPT comes before the DROP', async () => {
    serveChains({ OUTPUT: '-P OUTPUT ACCEPT\n-A OUTPUT -j ACCEPT\n-A OUTPUT -j DROP\n' })
    expect((await caller.internetStatus({})).blocked).toBe(false)
  })

  it('returns blocked=false on iptables error (dev environment)', async () => {
    queueExec(() => true, { error: new Error('iptables: command not found') })
    const result = await caller.internetStatus({})
    expect(result.blocked).toBe(false)
  })
})

describe('system.setInternetAccess', () => {
  it('unblocks WAN, saves "allowed", and re-checks state', async () => {
    serveChains({ OUTPUT: OPEN_OUTPUT })
    const result = await caller.setInternetAccess({ blocked: false })
    expect(result.blocked).toBe(false)
    expect(savedChoice()).toBe('allowed\n')
  })

  it('blocks WAN, saves "blocked", and never writes /etc/iptables', async () => {
    const calls = serveChains({ OUTPUT: BLOCKED_OUTPUT })
    const result = await caller.setInternetAccess({ blocked: true })
    expect(result.blocked).toBe(true)
    expect(savedChoice()).toBe('blocked\n')
    expect(calls.some(c => c.file === 'iptables-save')).toBe(false)
    for (const [file] of fsPromisesMock.writeFile.mock.calls as unknown as [string][]) expect(file).not.toMatch(/^\/etc\//)
    expect(fsPromisesMock.mkdir).not.toHaveBeenCalledWith('/etc/iptables', expect.anything())
  })

  it('unblocks as the service user when iptables-save would fail with EACCES', async () => {
    const calls = recordExec((file, args) => {
      if (file === 'iptables-save') {
        throw Object.assign(new Error('Failed to list table names in /proc/net/ip_tables_names: Permission denied'), { code: 'EACCES' })
      }
      return file === 'iptables' && args[0] === '-S' ? OPEN_OUTPUT : ''
    })
    await expect(caller.setInternetAccess({ blocked: false })).resolves.toEqual({ blocked: false })
    expect(calls.some(c => c.file === 'iptables-save')).toBe(false)
  })

  it('saves the choice in the database directory', async () => {
    const previous = process.env.DATABASE_URL
    process.env.DATABASE_URL = 'file:/persistent/sleepypod-data/sleepypod.db'
    try {
      serveChains({ OUTPUT: BLOCKED_OUTPUT })
      await caller.setInternetAccess({ blocked: true })
      expect(fsPromisesMock.rename).toHaveBeenCalledWith(expect.stringMatching(/^\/persistent\/sleepypod-data\/internet-access\..+\.tmp$/), '/persistent/sleepypod-data/internet-access')
      expect(fsPromisesMock.writeFile).toHaveBeenCalledWith(expect.stringMatching(/^\/persistent\/sleepypod-data\/internet-access\./), 'blocked\n', { mode: 0o644 })
    }
    finally {
      if (previous === undefined) delete process.env.DATABASE_URL
      else process.env.DATABASE_URL = previous
    }
  })

  it('still reports the new state when the choice cannot be saved', async () => {
    fsPromisesMock.writeFile.mockRejectedValueOnce(Object.assign(new Error('EACCES'), { code: 'EACCES' }))
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    serveChains({ OUTPUT: BLOCKED_OUTPUT })
    await expect(caller.setInternetAccess({ blocked: true })).resolves.toEqual({ blocked: true })
    expect(errorSpy).toHaveBeenCalledWith(expect.stringMatching(/won't survive a reboot/), 'EACCES')
    expect(fsPromisesMock.unlink).toHaveBeenCalled()
    errorSpy.mockRestore()
  })

  it('does not save the choice when iptables fails', async () => {
    execMock.execFile.mockImplementation((...args: unknown[]) => {
      const cb = args[args.length - 1] as (e: unknown, o: { stdout: string }) => void
      cb(new Error('iptables boom'), { stdout: '' })
    })
    await expect(caller.setInternetAccess({ blocked: true })).rejects.toThrow(/Failed to update iptables: iptables boom/)
    expect(fsPromisesMock.writeFile).not.toHaveBeenCalled()
  })

  it('wraps execFile failures as INTERNAL_SERVER_ERROR', async () => {
    execMock.execFile.mockImplementation((...args: unknown[]) => {
      const cb = args[args.length - 1] as (e: unknown, o: { stdout: string }) => void
      cb(new Error('iptables boom'), { stdout: '' })
    })
    await expect(caller.setInternetAccess({ blocked: false })).rejects.toThrow(/Failed to update iptables/)
  })

  it('wraps non-Error throws with an "Unknown error" message', async () => {
    execMock.execFile.mockImplementation((...args: unknown[]) => {
      const cb = args[args.length - 1] as (e: unknown, o: { stdout: string }) => void
      // Reject with a non-Error value to hit the `'Unknown error'` branch
      cb('weird string failure', { stdout: '' })
    })
    await expect(caller.setInternetAccess({ blocked: false })).rejects.toThrow(/Unknown error/)
  })
})

describe('system.wifiStatus', () => {
  it('returns connected=false when nmcli is unavailable', async () => {
    execMock.execFile.mockImplementation((...args: unknown[]) => {
      const cb = args[args.length - 1] as (e: unknown, o: { stdout: string }) => void
      cb(new Error('nmcli not found'), { stdout: '' })
    })
    const result = await caller.wifiStatus({})
    expect(result).toEqual({ connected: false, ssid: null, signal: null })
  })

  it('parses nmcli output and returns SSID + signal', async () => {
    queueExec(
      file => file === 'nmcli',
      { stdout: 'no:OtherNet:50\nyes:HomeWiFi:80\n' },
    )
    const result = await caller.wifiStatus({})
    expect(result.connected).toBe(true)
    expect(result.ssid).toBe('HomeWiFi')
    expect(result.signal).toBe(80)
  })

  it('trims leading whitespace before finding the active nmcli row', async () => {
    queueExec(file => file === 'nmcli', { stdout: '   yes:HomeWiFi:80\n' })
    await expect(caller.wifiStatus({})).resolves.toEqual({
      connected: true,
      ssid: 'HomeWiFi',
      signal: 80,
    })
  })

  it('handles escaped colons in SSID', async () => {
    queueExec(
      file => file === 'nmcli',
      { stdout: 'yes:My\\:Net:75\n' },
    )
    const result = await caller.wifiStatus({})
    expect(result.ssid).toBe('My:Net')
    expect(result.signal).toBe(75)
  })

  it('returns connected=false when no active WiFi line is present', async () => {
    queueExec(
      file => file === 'nmcli',
      { stdout: 'no:OtherNet:50\nno:Cafe:30\n' },
    )
    const result = await caller.wifiStatus({})
    expect(result).toEqual({ connected: false, ssid: null, signal: null })
  })

  it('returns null signal when nmcli signal field is non-numeric', async () => {
    queueExec(
      file => file === 'nmcli',
      { stdout: 'yes:Home:NaN\n' },
    )
    const result = await caller.wifiStatus({})
    expect(result.connected).toBe(true)
    expect(result.ssid).toBe('Home')
    expect(result.signal).toBeNull()
  })

  it('keeps a trailing literal backslash in an SSID field', async () => {
    queueExec(file => file === 'nmcli', { stdout: 'yes:Home\\\\:77\n' })
    const result = await caller.wifiStatus({})
    expect(result).toEqual({ connected: true, ssid: 'Home\\', signal: 77 })
  })

  it('keeps an unescaped backslash at the absolute end of the active row', async () => {
    queueExec(file => file === 'nmcli', { stdout: 'yes:Trailing\\' })
    await expect(caller.wifiStatus({})).resolves.toEqual({
      connected: true,
      ssid: 'Trailing\\',
      signal: null,
    })
  })
})

describe('system.reboot', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    rebootMock.rebootSystem.mockReset().mockResolvedValue(undefined)
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('responds first, then reboots a second later', async () => {
    const result = await caller.reboot({})

    expect(result).toEqual({
      triggered: true,
      message: 'Reboot started. The pod will be unavailable — poll for reconnection.',
    })
    expect(rebootMock.rebootSystem).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(999)
    expect(rebootMock.rebootSystem).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(rebootMock.rebootSystem).toHaveBeenCalledExactlyOnceWith()
    expect(execMock.spawn).not.toHaveBeenCalled()
  })

  it('swallows a failed reboot command, which rebootSystem has already logged', async () => {
    rebootMock.rebootSystem.mockRejectedValue(new Error('sudo: a password is required'))

    await expect(caller.reboot({})).resolves.toMatchObject({ triggered: true })
    await vi.advanceTimersByTimeAsync(1000)

    expect(rebootMock.rebootSystem).toHaveBeenCalledTimes(1)
  })
})

describe('system.triggerUpdate', () => {
  it('spawns sp-update with the requested branch', async () => {
    const result = await caller.triggerUpdate({ branch: 'feature/cool' })
    expect(execMock.spawn).toHaveBeenCalledWith('sudo',
      ['-n', '/usr/local/bin/sp-update', 'feature/cool'],
      expect.objectContaining({ detached: true, stdio: 'ignore' }),
    )
    expect(result.triggered).toBe(true)
    expect(result.branch).toBe('feature/cool')
    expect(result.message).toMatch(/Update started/)
  })

  it('defaults branch to "main" when omitted', async () => {
    const result = await caller.triggerUpdate({})
    expect(result.branch).toBe('main')
    expect(execMock.spawn).toHaveBeenCalledWith('sudo',
      ['-n', '/usr/local/bin/sp-update', 'main'],
      expect.any(Object),
    )
  })

  it('rejects branch names with invalid characters', async () => {
    await expect(caller.triggerUpdate({ branch: 'evil; rm -rf /' })).rejects.toThrow(/Invalid branch name/)
  })

  it('rejects git-ref-unsafe branch names the character class allows', async () => {
    for (const branch of ['../etc', 'a//b', '/leading', 'trailing/', '-rf', 'x.lock']) {
      await expect(caller.triggerUpdate({ branch })).rejects.toThrow(/Invalid branch name/)
    }
  })

  it('accepts a normal nested feature branch', async () => {
    const result = await caller.triggerUpdate({ branch: 'feat/pump-2.0_fix' })
    expect(result.triggered).toBe(true)
  })

  it('registers an error listener on the child to swallow spawn failures', async () => {
    const onSpy = vi.fn()
    const unrefSpy = vi.fn()
    execMock.spawn.mockReturnValueOnce({ on: onSpy, unref: unrefSpy } as never)
    await caller.triggerUpdate({})
    expect(onSpy).toHaveBeenCalledWith('error', expect.any(Function))
    expect(unrefSpy).toHaveBeenCalled()
    // Invoke the registered error handler — must not throw (only logs).
    const handler = onSpy.mock.calls.find(c => c[0] === 'error')?.[1] as (e: Error) => void
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const bootErr = new Error('ENOENT')
    expect(() => handler(bootErr)).not.toThrow()
    expect(errSpy).toHaveBeenCalledWith('[system.triggerUpdate] sp-update spawn failed:', bootErr)
    errSpy.mockRestore()
  })

  it('wraps synchronous spawn failures as INTERNAL_SERVER_ERROR', async () => {
    execMock.spawn.mockImplementationOnce(() => {
      throw new Error('spawn EACCES')
    })
    await expect(caller.triggerUpdate({})).rejects.toThrow(/Failed to trigger update/)
  })

  it('wraps non-Error spawn throws with "Unknown error"', async () => {
    execMock.spawn.mockImplementationOnce(() => {
      throw 'string failure'
    })
    await expect(caller.triggerUpdate({})).rejects.toThrow(/Unknown error/)
  })
})

describe('system.getLogSources', () => {
  it('returns each unit with active=true when systemctl exits 0', async () => {
    // All systemctl is-active calls succeed by default
    const result = await caller.getLogSources({})
    expect(result.sources).toHaveLength(4)
    expect(result.sources.every(s => s.active)).toBe(true)
  })

  it('marks units inactive when systemctl errors', async () => {
    execMock.execFile.mockImplementation((...args: unknown[]) => {
      const cb = args[args.length - 1] as (e: unknown, o: { stdout: string }) => void
      cb(new Error('inactive'), { stdout: '' })
    })
    const result = await caller.getLogSources({})
    expect(result.sources.every(s => !s.active)).toBe(true)
  })
})

describe('system.getLogs', () => {
  it('returns dev-friendly fallback when journalctl is missing', async () => {
    execMock.execFile.mockImplementation((...args: unknown[]) => {
      const cb = args[args.length - 1] as (e: unknown, o: { stdout: string }) => void
      const err = Object.assign(new Error('not found'), { code: 'ENOENT' })
      cb(err, { stdout: '' })
    })
    const result = await caller.getLogs({ unit: 'sleepypod.service', lines: 10 })
    expect(result.lines[0]).toContain('not available')
    expect(result.nextCursor).toBeNull()
  })

  it('reverses journalctl output to newest-first and exposes a cursor when more remain', async () => {
    queueExec(
      file => file === 'journalctl',
      // 3 lines + cursor when only 2 requested → hasMore=true
      { stdout: 'line1\nline2\nline3\n-- cursor: s=abc\n' },
    )
    const result = await caller.getLogs({ unit: 'sleepypod.service', lines: 2 })
    expect(result.lines).toEqual(['line3', 'line2'])
    expect(result.nextCursor).toBe('s=abc')
  })

  it('rejects unit names that do not match the sleepypod*.service pattern', async () => {
    await expect(caller.getLogs({ unit: 'evil.service', lines: 10 })).rejects.toThrow(/Invalid unit name/)
  })

  it('passes --until-cursor, --since, and -p when those inputs are set', async () => {
    let capturedArgs: string[] = []
    execMock.execFile.mockImplementationOnce((...args: unknown[]) => {
      capturedArgs = (args[1] as string[]) ?? []
      const cb = args[args.length - 1] as (e: unknown, o: { stdout: string }) => void
      cb(null, { stdout: 'l1\n-- cursor: s=xyz\n' })
    })
    const result = await caller.getLogs({
      unit: 'sleepypod.service',
      lines: 5,
      cursor: 's=prev',
      since: '1 hour ago',
      priority: 'err',
    })
    expect(capturedArgs).toContain('--until-cursor')
    expect(capturedArgs).toContain('s=prev')
    expect(capturedArgs).toContain('--since')
    expect(capturedArgs).toContain('1 hour ago')
    expect(capturedArgs).toContain('-p')
    expect(capturedArgs).toContain('err')
    // With only one log line and lines=5 → hasMore=false, nextCursor=null
    expect(result.nextCursor).toBeNull()
    expect(result.lines).toEqual(['l1'])
  })

  it('returns a truncation message when journalctl exceeds maxBuffer', async () => {
    execMock.execFile.mockImplementation((...args: unknown[]) => {
      const cb = args[args.length - 1] as (e: unknown, o: { stdout: string }) => void
      const err = Object.assign(new Error('maxBuffer exceeded'), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' })
      cb(err, { stdout: '' })
    })
    const result = await caller.getLogs({ unit: 'sleepypod.service', lines: 10 })
    expect(result.lines[0]).toMatch(/too large/i)
    expect(result.nextCursor).toBeNull()
  })

  it('wraps unexpected journalctl failures as INTERNAL_SERVER_ERROR', async () => {
    execMock.execFile.mockImplementation((...args: unknown[]) => {
      const cb = args[args.length - 1] as (e: unknown, o: { stdout: string }) => void
      cb(new Error('permission denied'), { stdout: '' })
    })
    await expect(
      caller.getLogs({ unit: 'sleepypod.service', lines: 10 }),
    ).rejects.toThrow(/Failed to read logs/)
  })

  it('labels a non-Error journalctl failure as "Unknown error"', async () => {
    execMock.execFile.mockImplementation((...args: unknown[]) => {
      const cb = args[args.length - 1] as (e: unknown, o: { stdout: string }) => void
      cb('weird non-error failure', { stdout: '' })
    })
    await expect(
      caller.getLogs({ unit: 'sleepypod.service', lines: 10 }),
    ).rejects.toThrow(/Unknown error/)
  })

  it('returns nextCursor=null when journalctl omits the cursor line but more entries exist', async () => {
    queueExec(
      file => file === 'journalctl',
      // 3 lines + no cursor line, with lines=2 → hasMore=true but parsing failed
      { stdout: 'line1\nline2\nline3\n' },
    )
    const result = await caller.getLogs({ unit: 'sleepypod.service', lines: 2 })
    expect(result.lines).toHaveLength(2)
    expect(result.nextCursor).toBeNull()
  })

  it('normalizes an empty journal cursor to null when more entries exist', async () => {
    queueExec(file => file === 'journalctl', {
      stdout: 'line1\nline2\nline3\n-- cursor:    \n',
    })
    await expect(caller.getLogs({ unit: 'sleepypod.service', lines: 2 })).resolves.toEqual({
      lines: ['line3', 'line2'],
      nextCursor: null,
    })
  })

  it('trims cursor padding and discards whitespace-only log lines', async () => {
    queueExec(file => file === 'journalctl', {
      stdout: 'line1\nline2\n   \nline3\n-- cursor: s=padded   \n',
    })
    const result = await caller.getLogs({ unit: 'sleepypod.service', lines: 2 })
    expect(result).toEqual({ lines: ['line3', 'line2'], nextCursor: 's=padded' })
  })
})

describe('system.getDiskUsage', () => {
  it('parses df totals when available', async () => {
    queueExec(
      (file, args) => file === 'df' && args.includes('/'),
      { stdout: 'fs 1B-blocks Used Available Use% Mounted\n/dev 1000 200 800 20% /\n' },
    )
    const result = await caller.getDiskUsage({})
    expect(result.totalBytes).toBe(1000)
    expect(result.usedBytes).toBe(200)
    expect(result.availableBytes).toBe(800)
    expect(result.usedPercent).toBe(20)
  })

  it('returns zeros when df is unavailable', async () => {
    execMock.execFile.mockImplementation((...args: unknown[]) => {
      const cb = args[args.length - 1] as (e: unknown, o: { stdout: string }) => void
      cb(new Error('df not found'), { stdout: '' })
    })
    const result = await caller.getDiskUsage({})
    expect(result).toEqual({ totalBytes: 0, usedBytes: 0, availableBytes: 0, usedPercent: 0 })
  })
})

describe('system.getStorageBreakdown', () => {
  it('returns zero sections when df + du are unavailable', async () => {
    execMock.execFile.mockImplementation((...args: unknown[]) => {
      const cb = args[args.length - 1] as (e: unknown, o: { stdout: string }) => void
      cb(new Error('not found'), { stdout: '' })
    })
    fsPromisesMock.readdir.mockResolvedValue([])

    const result = await caller.getStorageBreakdown({})
    expect(result.emmc.totalBytes).toBe(0)
    expect(result.biometricsArchive).toEqual({ usedBytes: 0, fileCount: 0 })
  })

  it('parses df + du output for each mount and counts archive files', async () => {
    execMock.execFile.mockImplementation((...args: unknown[]) => {
      const file = args[0] as string
      const argList = (args[1] as string[]) ?? []
      const cb = args[args.length - 1] as (e: unknown, o: { stdout: string }) => void
      if (file === 'df' && argList.includes('/persistent') && !argList.includes('/persistent/biometrics')) {
        cb(null, { stdout: 'fs 1B-blocks Used Available Use% Mounted\n/dev/mmcblk0 2000 500 1500 25% /persistent\n' })
        return
      }
      if (file === 'df' && argList.includes('/persistent/biometrics')) {
        cb(null, { stdout: 'fs 1B-blocks Used Available Use% Mounted\ntmpfs 100 40 60 40% /persistent/biometrics\n' })
        return
      }
      if (file === 'du') {
        cb(null, { stdout: '1234\t/persistent/biometrics-archive\n' })
        return
      }
      cb(null, { stdout: '' })
    })
    // 3 entries: 2 files + 1 dir → fileCount=2
    fsPromisesMock.readdir.mockResolvedValueOnce([
      { isFile: () => true } as never,
      { isFile: () => true } as never,
      { isFile: () => false } as never,
    ])

    const result = await caller.getStorageBreakdown({})
    expect(result.emmc).toEqual({
      totalBytes: 2000, usedBytes: 500, availableBytes: 1500, usedPercent: 25,
    })
    expect(result.biometricsTmpfs).toEqual({
      totalBytes: 100, usedBytes: 40, availableBytes: 60, usedPercent: 40,
    })
    expect(result.biometricsArchive).toEqual({ usedBytes: 1234, fileCount: 2 })
  })
})

describe('system.getVersion', () => {
  it('parses .git-info when present', async () => {
    fsPromisesMock.readFile.mockResolvedValue(JSON.stringify({
      branch: 'main',
      commitHash: 'abc123',
      commitTitle: 'fix: thing',
      buildDate: '2026-04-01',
    }))
    const result = await caller.getVersion({})
    expect(result).toEqual({
      branch: 'main',
      commitHash: 'abc123',
      commitTitle: 'fix: thing',
      buildDate: '2026-04-01',
      version: null,
    })
  })

  it('returns the release version when .git-info records a vX.Y.Z tag, ignoring anything else', async () => {
    fsPromisesMock.readFile.mockResolvedValue(JSON.stringify({ branch: 'main', commitHash: 'abc123', commitTitle: 't', buildDate: 'd', version: 'v2.8.0' }))
    expect((await caller.getVersion({})).version).toBe('v2.8.0')
    fsPromisesMock.readFile.mockResolvedValue(JSON.stringify({ branch: 'dev', commitHash: 'abc123', commitTitle: 't', buildDate: 'd', version: 'dev-latest' }))
    expect((await caller.getVersion({})).version).toBeNull()
  })

  it('returns "unknown" placeholders when .git-info is missing', async () => {
    fsPromisesMock.readFile.mockRejectedValue(new Error('ENOENT'))
    const result = await caller.getVersion({})
    expect(result).toEqual({
      branch: 'unknown', commitHash: 'unknown',
      commitTitle: 'unknown', buildDate: 'unknown', version: null,
    })
  })

  it('substitutes "unknown" for individual non-string fields in .git-info', async () => {
    // Each field of the parsed JSON is non-string → each branch falls back
    fsPromisesMock.readFile.mockResolvedValue(JSON.stringify({
      branch: 42,
      commitHash: null,
      commitTitle: { not: 'a string' },
      buildDate: ['array'],
    }))
    const result = await caller.getVersion({})
    expect(result).toEqual({
      branch: 'unknown', commitHash: 'unknown',
      commitTitle: 'unknown', buildDate: 'unknown', version: null,
    })
  })

  it('reads the build manifest from ".git-info" as utf-8', async () => {
    fsPromisesMock.readFile.mockResolvedValueOnce('{}')
    await caller.getVersion({})
    expect(fsPromisesMock.readFile).toHaveBeenCalledWith('.git-info', 'utf-8')
  })
})

// ---------------------------------------------------------------------------
// Exact-command assertions.
//
// The behavioural tests above pin *what comes back*; the blocks below pin
// *what gets executed* — the literal binary names, argument vectors, and
// option objects. These exist to kill the StringLiteral / ArrayDeclaration /
// ObjectLiteral / Regex / arithmetic mutants that survive when only outputs
// are checked (see the mutation-testing baseline, issue #591).
// ---------------------------------------------------------------------------

describe('system.internetStatus — exact command', () => {
  it('lists the OUTPUT chain with `iptables -S OUTPUT`', async () => {
    const calls = recordExec(() => '')
    await caller.internetStatus({})
    expect(callTo(calls, 'iptables').args).toEqual(['-S', 'OUTPUT'])
  })

  it('reads SLEEPYPOD-BLOCK only when OUTPUT jumps to it', async () => {
    const calls = serveChains({ OUTPUT: BLOCKED_OUTPUT })
    await caller.internetStatus({})
    expect(calls.filter(c => c.file === 'iptables').map(c => c.args)).toEqual([['-S', 'OUTPUT']])
  })
})

describe('system.setInternetAccess — exact iptables sequences', () => {
  it('unblock opens the default policies, then flushes the filter + nat tables', async () => {
    const calls = serveChains({ OUTPUT: OPEN_OUTPUT })
    await caller.setInternetAccess({ blocked: false })

    // The final isWanBlocked() check runs `iptables -S OUTPUT` — drop it.
    const seq = calls.filter(c => c.file === 'iptables' && c.args[0] !== '-S').map(c => c.args)
    expect(seq).toEqual([
      ['-P', 'INPUT', 'ACCEPT'],
      ['-P', 'OUTPUT', 'ACCEPT'],
      ['-P', 'FORWARD', 'ACCEPT'],
      ['-F'],
      ['-X'],
      ['-t', 'nat', '-F'],
      ['-t', 'nat', '-X'],
    ])
    expect(calls.map(c => c.file)).not.toContain('iptables-save')
  })

  it('block applies the complete LAN-only ruleset in the documented order', async () => {
    const calls = serveChains({ OUTPUT: BLOCKED_OUTPUT })

    const result = await caller.setInternetAccess({ blocked: true })
    expect(result.blocked).toBe(true)

    const seq = calls.filter(c => c.file === 'iptables' && c.args[0] !== '-S').map(c => c.args)
    expect(seq).toEqual([
      ['-F'],
      ['-X'],
      ['-t', 'nat', '-F'],
      ['-t', 'nat', '-X'],
      ['-I', 'INPUT', '-m', 'conntrack', '--ctstate', 'ESTABLISHED,RELATED', '-j', 'ACCEPT'],
      ['-I', 'OUTPUT', '-m', 'conntrack', '--ctstate', 'ESTABLISHED,RELATED', '-j', 'ACCEPT'],
      ['-A', 'INPUT', '-s', '10.0.0.0/8', '-j', 'ACCEPT'],
      ['-A', 'OUTPUT', '-d', '10.0.0.0/8', '-j', 'ACCEPT'],
      ['-A', 'INPUT', '-s', '172.16.0.0/12', '-j', 'ACCEPT'],
      ['-A', 'OUTPUT', '-d', '172.16.0.0/12', '-j', 'ACCEPT'],
      ['-A', 'INPUT', '-s', '192.168.0.0/16', '-j', 'ACCEPT'],
      ['-A', 'OUTPUT', '-d', '192.168.0.0/16', '-j', 'ACCEPT'],
      ['-I', 'OUTPUT', '-p', 'udp', '--dport', '123', '-j', 'ACCEPT'],
      ['-I', 'INPUT', '-p', 'udp', '--sport', '123', '-j', 'ACCEPT'],
      ['-I', 'OUTPUT', '-d', '224.0.0.251', '-p', 'udp', '--dport', '5353', '-j', 'ACCEPT'],
      ['-I', 'INPUT', '-d', '224.0.0.251', '-p', 'udp', '--dport', '5353', '-j', 'ACCEPT'],
      ['-I', 'OUTPUT', '-d', '224.0.0.251', '-p', 'udp', '--sport', '5353', '-j', 'ACCEPT'],
      ['-A', 'INPUT', '-i', 'lo', '-j', 'ACCEPT'],
      ['-A', 'OUTPUT', '-o', 'lo', '-j', 'ACCEPT'],
      ['-A', 'INPUT', '-j', 'DROP'],
      ['-A', 'OUTPUT', '-j', 'DROP'],
    ])
    expect(calls.map(c => c.file)).not.toContain('iptables-save')
  })
})

describe('system.wifiStatus — exact command', () => {
  it('queries nmcli in terse mode for ACTIVE,SSID,SIGNAL', async () => {
    const calls = recordExec(() => 'yes:Home:80\n')
    await caller.wifiStatus({})
    expect(callTo(calls, 'nmcli').args).toEqual(['-t', '-f', 'ACTIVE,SSID,SIGNAL', 'dev', 'wifi'])
  })
})

describe('system.getLogSources — exact command', () => {
  it('runs `systemctl is-active --quiet <unit>` for every tracked unit', async () => {
    const calls = recordExec(() => '')
    await caller.getLogSources({})
    const units = calls.filter(c => c.file === 'systemctl').map(c => c.args)
    expect(units).toContainEqual(['is-active', '--quiet', 'sleepypod.service'])
    expect(units).toContainEqual(['is-active', '--quiet', 'sleepypod-piezo-processor.service'])
    expect(units).toContainEqual(['is-active', '--quiet', 'sleepypod-sleep-detector.service'])
    expect(units).toContainEqual(['is-active', '--quiet', 'sleepypod-environment-monitor.service'])
    expect(units).toHaveLength(4)
  })

  it('pairs each unit with its human-readable name', async () => {
    recordExec(() => '')
    const result = await caller.getLogSources({})
    // Pins the display-name string literals, not just the unit ids.
    expect(result.sources).toEqual([
      { unit: 'sleepypod.service', name: 'Core', active: true },
      { unit: 'sleepypod-piezo-processor.service', name: 'Piezo Processor', active: true },
      { unit: 'sleepypod-sleep-detector.service', name: 'Sleep Detector', active: true },
      { unit: 'sleepypod-environment-monitor.service', name: 'Environment Monitor', active: true },
    ])
  })
})

describe('system.getLogs — exact command + options', () => {
  it('builds the journalctl base args, fetches lines+1, and sets timeout/maxBuffer', async () => {
    const calls = recordExec(() => 'a\n-- cursor: s=z\n')
    await caller.getLogs({ unit: 'sleepypod.service', lines: 100 })
    const c = callTo(calls, 'journalctl')
    // lines + 1 = 101 (the extra line is how "hasMore" is detected).
    expect(c.args).toEqual([
      '-u', 'sleepypod.service',
      '-n', '101',
      '--no-pager',
      '--output', 'short-iso',
      '--show-cursor',
    ])
    expect(c.options).toEqual({ timeout: 10000, maxBuffer: 5 * 1024 * 1024 })
  })

  it('does NOT paginate when the line count exactly equals the requested limit', async () => {
    // Exactly `lines` entries (+ cursor) → hasMore must be false. A `>=`
    // mutant on the `logLines.length > input.lines` check would wrongly
    // page here and surface a cursor.
    queueExec(
      file => file === 'journalctl',
      { stdout: 'line1\nline2\n-- cursor: s=abc\n' },
    )
    const result = await caller.getLogs({ unit: 'sleepypod.service', lines: 2 })
    expect(result.lines).toEqual(['line2', 'line1'])
    expect(result.nextCursor).toBeNull()
  })
})

describe('system.getDiskUsage — exact command + whitespace/percent edges', () => {
  it('invokes `df -B1 /` with a 5000ms timeout', async () => {
    const calls = recordExec(file => (file === 'df'
      ? 'Filesystem 1B-blocks Used Available Use% Mounted on\n/dev/root 1000 200 800 20% /\n'
      : ''))
    await caller.getDiskUsage({})
    const c = callTo(calls, 'df')
    expect(c.args).toEqual(['-B1', '/'])
    expect(c.options).toEqual({ timeout: 5000 })
  })

  it('splits columns on RUNS of whitespace, not single chars', async () => {
    // Real df pads columns with multiple spaces. A /\s/ (non-greedy) mutant
    // would yield empty fields and mis-parse every number.
    recordExec(() => 'Filesystem     1B-blocks      Used  Available Use% Mounted\n/dev/root      1000       200        800  20% /\n')
    const result = await caller.getDiskUsage({})
    expect(result.totalBytes).toBe(1000)
    expect(result.usedBytes).toBe(200)
    expect(result.availableBytes).toBe(800)
    expect(result.usedPercent).toBe(20)
  })

  it('trims leading blank lines before selecting the df data row', async () => {
    recordExec(() => '\nFilesystem 1B-blocks Used Available Use% Mounted\n/dev/root 900 300 600 33% /\n')
    await expect(caller.getDiskUsage({})).resolves.toEqual({
      totalBytes: 900,
      usedBytes: 300,
      availableBytes: 600,
      usedPercent: 33.33,
    })
  })

  it('returns usedPercent=0 (not Infinity) when totalBytes is 0', async () => {
    // Guards the `totalBytes > 0 ? … : 0` branch: a `>= 0`/`true` mutant would
    // divide by zero and surface Infinity.
    recordExec(() => 'Filesystem 1B-blocks Used Available Use% Mounted\noverlay 0 5 0 0% /\n')
    const result = await caller.getDiskUsage({})
    expect(result.totalBytes).toBe(0)
    expect(result.usedPercent).toBe(0)
  })
})

describe('system.getStorageBreakdown — exact commands', () => {
  it('queries df per-mount and du for the archive, each with a 5000ms timeout', async () => {
    const calls = recordExec((file, args) => {
      if (file === 'df' && args.includes('/persistent') && !args.includes('/persistent/biometrics'))
        return 'Filesystem 1B-blocks Used Available Use% Mounted\n/dev/mmcblk0   2000   500   1500 25% /persistent\n'
      if (file === 'df' && args.includes('/persistent/biometrics'))
        return 'Filesystem 1B-blocks Used Available Use% Mounted\ntmpfs   100   40   60 40% /persistent/biometrics\n'
      if (file === 'du') return '1234\t/persistent/biometrics-archive\n'
      return ''
    })
    fsPromisesMock.readdir.mockResolvedValueOnce([{ isFile: () => true } as never])

    const result = await caller.getStorageBreakdown({})

    const dfArgs = calls.filter(c => c.file === 'df').map(c => c.args)
    expect(dfArgs).toContainEqual(['-B1', '/persistent'])
    expect(dfArgs).toContainEqual(['-B1', '/persistent/biometrics'])
    for (const c of calls.filter(c => c.file === 'df')) expect(c.options).toEqual({ timeout: 5000 })

    const du = callTo(calls, 'du')
    expect(du.args).toEqual(['-sb', '/persistent/biometrics-archive'])
    expect(du.options).toEqual({ timeout: 5000 })

    // Assert the parsed values too — the multi-space fixture means a /\s/
    // (single-char) regex mutant in dfBreakdown would mis-parse the columns.
    expect(result.emmc).toEqual({ totalBytes: 2000, usedBytes: 500, availableBytes: 1500, usedPercent: 25 })
    expect(result.biometricsTmpfs).toEqual({ totalBytes: 100, usedBytes: 40, availableBytes: 60, usedPercent: 40 })
    expect(result.biometricsArchive).toEqual({ usedBytes: 1234, fileCount: 1 })
  })

  it('reports usedPercent=0 (not Infinity) for a mount that reports 0 total blocks', async () => {
    recordExec((file, args) => {
      if (file === 'df' && args.includes('/persistent') && !args.includes('/persistent/biometrics'))
        return 'Filesystem 1B-blocks Used Available Use% Mounted\noverlay   0   5   0 0% /persistent\n'
      return ''
    })
    fsPromisesMock.readdir.mockResolvedValueOnce([])
    const result = await caller.getStorageBreakdown({})
    expect(result.emmc.totalBytes).toBe(0)
    expect(result.emmc.usedPercent).toBe(0)
  })

  it('trims leading df/du whitespace in the storage helpers', async () => {
    recordExec((file, args) => {
      if (file === 'df' && args.includes('/persistent') && !args.includes('/persistent/biometrics'))
        return '\nFilesystem 1B-blocks Used Available Use% Mounted\n/dev/root 500 125 375 25% /persistent\n'
      if (file === 'df')
        return '\nFilesystem 1B-blocks Used Available Use% Mounted\ntmpfs 200 50 150 25% /persistent/biometrics\n'
      if (file === 'du') return '\n  4321   /persistent/biometrics-archive\n'
      return ''
    })
    fsPromisesMock.readdir.mockResolvedValueOnce([{ isFile: () => true } as never])

    await expect(caller.getStorageBreakdown({})).resolves.toEqual({
      emmc: { totalBytes: 500, usedBytes: 125, availableBytes: 375, usedPercent: 25 },
      biometricsTmpfs: { totalBytes: 200, usedBytes: 50, availableBytes: 150, usedPercent: 25 },
      biometricsArchive: { usedBytes: 4321, fileCount: 1 },
    })
  })
})

describe('system.getSensorSource', () => {
  const enoent = Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' })
  const exit = (code: number) => Object.assign(new Error(`exit ${code}`), { code })

  /** Route execFile by (file, args) → stdout string, Error, or undefined for "exit 0, no output". */
  function routeExec(route: (file: string, args: string[]) => string | Error | undefined) {
    execMock.execFile.mockImplementation((...allArgs: unknown[]) => {
      const file = allArgs[0] as string
      const args = (allArgs[1] as string[]) ?? []
      const cb = allArgs[allArgs.length - 1] as (e: unknown, o: { stdout: string }) => void
      const out = route(file, args)
      if (out instanceof Error) cb(out, { stdout: '' })
      else cb(null, { stdout: out ?? '' })
    })
  }

  it('reports a dev box: every probe unavailable, pick pending, no frames', async () => {
    routeExec(() => enoent)
    fsPromisesMock.readFile.mockRejectedValue(enoent)

    const r = await caller.getSensorSource({})
    expect(r.firmware.probed).toBe(false)
    expect(r.firmware.generation).toBe('raw-filesystem')
    expect(r.firmware.signals).toEqual({
      natsUnitInstalled: null,
      natsServerActive: null,
      jetstreamDirPresent: false,
      biometricsTmpfsMounted: null,
      frankShimRoutesTmpfs: false,
      frankServiceRoutesTmpfs: null,
    })
    expect(r.stream).toEqual({
      source: 'pending',
      override: null,
      legacyNatsDisabled: false,
      lastFrameAtMs: null,
      lastFrameAgeMs: null,
      lastFrameType: null,
      firstFrameMs: null,
      uptimeSeconds: 12,
    })
  })

  it('reports the firmware version from /etc/rat_version, and null when it is missing or not a hash', async () => {
    routeExec(() => enoent)
    const rat = (content: string | Error) => fsPromisesMock.readFile.mockImplementation((async (path: string) => {
      if (path !== '/etc/rat_version' || content instanceof Error) throw content instanceof Error ? content : enoent
      return content
    }) as never)

    rat('cb31cf9d05e15197723d53491dd99d27331a0357\n')
    expect((await caller.getSensorSource({})).firmware.version).toBe('cb31cf9d05e15197723d53491dd99d27331a0357')
    _resetFirmwareVersionForTest()
    rat('not a hash\n')
    expect((await caller.getSensorSource({})).firmware.version).toBeNull()
    _resetFirmwareVersionForTest()
    rat(enoent)
    expect((await caller.getSensorSource({})).firmware.version).toBeNull()
  })

  it('classifies a NATS pod and picks the newest frame across types', async () => {
    routeExec((file, args) => {
      if (file === 'systemctl' && args[0] === 'show') return 'loaded\n'
      if (file === 'systemctl' && args[0] === 'is-active') return undefined
      if (file === 'systemctl' && args[0] === 'cat') return exit(1)
      if (file === 'mountpoint') return exit(1)
      return enoent
    })
    fsPromisesMock.stat.mockResolvedValue({ isDirectory: () => true } as never)
    fsPromisesMock.readFile.mockRejectedValue(enoent)
    sensorMock.perf = { sensorSource: 'nats', firstFrameMs: 1800, uptimeSeconds: 900 }
    sensorMock.frameTimes = { 'piezo-dual': 1_000, 'capSense': 5_000, 'bedTemp': 3_000 }

    const r = await caller.getSensorSource({})
    expect(r.firmware.generation).toBe('nats')
    expect(r.firmware.expectedTransport).toBe('nats')
    expect(r.firmware.label).toBe('NATS JetStream')
    expect(r.firmware.probed).toBe(true)
    expect(r.firmware.signals).toMatchObject({ natsUnitInstalled: true, natsServerActive: true, jetstreamDirPresent: true, biometricsTmpfsMounted: false })
    expect(r.stream).toMatchObject({ source: 'nats', lastFrameAtMs: 5_000, lastFrameType: 'capSense', firstFrameMs: 1800 })
    expect(r.stream.lastFrameAgeMs).toBeGreaterThan(0)
  })

  describe('nats block', () => {
    beforeEach(() => {
      routeExec(() => enoent)
      fsPromisesMock.readFile.mockRejectedValue(enoent)
      sensorMock.natsPrefix = null
      sensorMock.natsStats = null
    })

    it('is null unless NATS is the selected source', async () => {
      sensorMock.perf = { sensorSource: 'raw', firstFrameMs: 400, uptimeSeconds: 60 }
      expect((await caller.getSensorSource({})).nats).toBeNull()
      sensorMock.perf = { sensorSource: 'pending', firstFrameMs: null, uptimeSeconds: 5 }
      expect((await caller.getSensorSource({})).nats).toBeNull()
    })

    it('reports auto mode, per-subject sources and a publishing prefix the reader does not subscribe to', async () => {
      sensorMock.perf = { sensorSource: 'nats', firstFrameMs: 1800, uptimeSeconds: 900 }
      const now = Date.now()
      sensorMock.natsStats = {
        messages: 40,
        framesDecoded: 40,
        decodeFailures: 1,
        sources: { 'sens.piezo': 'raw', 'frz.temp': 'rawmem' },
        ignoredMessages: 7,
        subjects: ['raw.sens.>', 'raw.frz.>', 'rawmem.sens.>', 'rawmem.frz.>'],
        observedPrefixes: {
          raw: { messages: 30, lastSeenMs: now - 1_000 },
          rawv2: { messages: 5, lastSeenMs: now - 2_000 },
        },
      }

      const { nats } = await caller.getSensorSource({})
      expect(nats).toMatchObject({
        mode: 'auto',
        configuredPrefix: null,
        subscribedSubjects: ['raw.sens.>', 'raw.frz.>', 'rawmem.sens.>', 'rawmem.frz.>'],
        sources: { 'sens.piezo': 'raw', 'frz.temp': 'rawmem' },
        messages: 40,
        decodeFailures: 1,
        ignoredMessages: 7,
        observedPrefixes: [
          { prefix: 'raw', subscribed: true, messages: 30, lastSeenAtMs: now - 1_000 },
          { prefix: 'rawv2', subscribed: false, messages: 5, lastSeenAtMs: now - 2_000 },
        ],
      })
      expect(nats?.observedPrefixes[1].lastSeenAgeMs).toBeGreaterThanOrEqual(2_000)
    })

    it('reports a pinned prefix, and empty traffic while the reader re-subscribes', async () => {
      sensorMock.perf = { sensorSource: 'nats', firstFrameMs: 1800, uptimeSeconds: 900 }
      sensorMock.natsPrefix = 'rawmem'
      expect((await caller.getSensorSource({})).nats).toEqual({
        mode: 'pinned',
        configuredPrefix: 'rawmem',
        subscribedSubjects: [],
        sources: {},
        messages: 0,
        decodeFailures: 0,
        ignoredMessages: 0,
        observedPrefixes: [],
      })
    })

    it('reads auto when the setting cannot be read', async () => {
      sensorMock.perf = { sensorSource: 'nats', firstFrameMs: 1800, uptimeSeconds: 900 }
      sensorMock.natsPrefix = new Error('database locked')
      expect((await caller.getSensorSource({})).nats).toMatchObject({ mode: 'auto', configuredPrefix: null })
    })
  })

  it('classifies the old frank.sh shim pod and surfaces the env override', async () => {
    routeExec((file, args) => {
      if (file === 'systemctl' && args[0] === 'show') return 'not-found\n'
      if (file === 'systemctl' && args[0] === 'is-active') return exit(3)
      if (file === 'systemctl' && args[0] === 'cat') return '[Service]\nExecStart=/opt/eight/bin/frank.sh\n'
      if (file === 'mountpoint') return undefined
      return enoent
    })
    fsPromisesMock.readFile.mockResolvedValue('#!/bin/sh\ncd /persistent/biometrics\nexec frank\n')
    sensorMock.perf = { sensorSource: 'raw', firstFrameMs: 400, uptimeSeconds: 60 }
    process.env.PIEZO_SENSOR_SOURCE = 'raw'
    process.env.PIEZO_NATS_DISABLED = '1'

    const r = await caller.getSensorSource({})
    expect(r.firmware.generation).toBe('raw-tmpfs-shim')
    expect(r.firmware.signals).toMatchObject({ natsUnitInstalled: false, natsServerActive: false, jetstreamDirPresent: false, biometricsTmpfsMounted: true, frankShimRoutesTmpfs: true, frankServiceRoutesTmpfs: false })
    expect(r.stream.override).toBe('raw')
    expect(r.stream.legacyNatsDisabled).toBe(true)
  })

  it('classifies the mid-era frank.service drop-in and ignores an invalid override', async () => {
    routeExec((file, args) => {
      if (file === 'systemctl' && args[0] === 'show') return 'not-found\n'
      if (file === 'systemctl' && args[0] === 'is-active') return exit(3)
      if (file === 'systemctl' && args[0] === 'cat') return '[Service]\nWorkingDirectory=/persistent/biometrics\n'
      if (file === 'mountpoint') return undefined
      return enoent
    })
    fsPromisesMock.readFile.mockResolvedValue('#!/bin/sh\nexec frank\n')
    process.env.PIEZO_SENSOR_SOURCE = 'bogus'

    const r = await caller.getSensorSource({})
    expect(r.firmware.generation).toBe('raw-tmpfs-service')
    expect(r.stream.override).toBeNull()
  })

  it('treats a non-ENOENT stat failure as an unavailable probe', async () => {
    routeExec(() => exit(1))
    fsPromisesMock.stat.mockRejectedValue(Object.assign(new Error('EACCES'), { code: 'EACCES' }))
    fsPromisesMock.readFile.mockRejectedValue(Object.assign(new Error('EACCES'), { code: 'EACCES' }))

    const r = await caller.getSensorSource({})
    expect(r.firmware.signals.jetstreamDirPresent).toBeNull()
    expect(r.firmware.signals.frankShimRoutesTmpfs).toBeNull()
    expect(r.firmware.generation).toBe('raw-filesystem')
  })

  it('probes firmware once per process: a second call spawns nothing and reuses the signals', async () => {
    routeExec((file, args) => {
      if (file === 'systemctl' && args[0] === 'show') return 'loaded\n'
      if (file === 'systemctl' && args[0] === 'is-active') return undefined
      return exit(1)
    })
    fsPromisesMock.stat.mockResolvedValue({ isDirectory: () => true } as never)
    fsPromisesMock.readFile.mockRejectedValue(enoent)
    sensorMock.frameTimes = { 'piezo-dual': 1_000 }

    const first = await caller.getSensorSource({})
    expect(first.firmware.generation).toBe('nats')
    expect(execMock.execFile).toHaveBeenCalledTimes(4)
    expect(fsPromisesMock.stat).toHaveBeenCalledTimes(1)
    expect(fsPromisesMock.readFile.mock.calls.map(c => (c as unknown[])[0])).toEqual(['/opt/eight/bin/frank.sh', '/etc/rat_version'])
    const signals = await getFirmwareSignals()

    execMock.execFile.mockClear()
    fsPromisesMock.stat.mockClear()
    fsPromisesMock.readFile.mockClear()
    sensorMock.frameTimes = { 'piezo-dual': 1_000, 'capSense': 9_000 }
    sensorMock.perf = { sensorSource: 'nats', firstFrameMs: 1800, uptimeSeconds: 900 }

    const second = await caller.getSensorSource({})
    expect(execMock.execFile).not.toHaveBeenCalled()
    expect(fsPromisesMock.stat).not.toHaveBeenCalled()
    expect(fsPromisesMock.readFile).not.toHaveBeenCalled()
    expect(await getFirmwareSignals()).toBe(signals)
    expect(second.firmware.signals).toEqual(first.firmware.signals)
    // Stream fields stay live while the firmware half is frozen.
    expect(second.stream).toMatchObject({ source: 'nats', lastFrameAtMs: 9_000, lastFrameType: 'capSense', firstFrameMs: 1800 })
  })

  it('shares an in-flight probe across module instances', async () => {
    const first = getFirmwareSignals()
    vi.resetModules()
    const reloaded = await import('@/src/server/routers/system')
    expect(reloaded.getFirmwareSignals()).toBe(first)
    await first
    expect(execMock.execFile).toHaveBeenCalledTimes(4)
  })

  it('retries a temporary spawn failure without a killed flag', async () => {
    routeExec(() => Object.assign(new Error('resource unavailable'), { code: 'EAGAIN' }))
    await getFirmwareSignals()
    execMock.execFile.mockClear()
    routeExec(() => undefined)
    await getFirmwareSignals()
    expect(execMock.execFile).toHaveBeenCalledTimes(4)
    execMock.execFile.mockClear()
    await getFirmwareSignals()
    expect(execMock.execFile).not.toHaveBeenCalled()
  })

  it('does not memoize a probe cut short by its timeout, so the next poll retries', async () => {
    const timedOut = Object.assign(new Error('spawn systemctl ETIMEDOUT'), { killed: true, signal: 'SIGTERM' })
    routeExec((file, args) => {
      if (file === 'mountpoint') return timedOut
      if (file === 'systemctl' && args[0] === 'show') return 'not-found\n'
      return exit(1)
    })
    fsPromisesMock.readFile.mockResolvedValue('#!/bin/sh\ncd /persistent/biometrics\nexec frank\n')

    const first = await caller.getSensorSource({})
    expect(first.firmware.generation).toBe('raw-filesystem')
    expect(first.firmware.signals.biometricsTmpfsMounted).toBe(false)

    // The tmpfs answers on the retry → the card corrects itself instead of staying wrong.
    routeExec((file, args) => {
      if (file === 'mountpoint') return undefined
      if (file === 'systemctl' && args[0] === 'show') return 'not-found\n'
      return exit(1)
    })
    execMock.execFile.mockClear()
    const second = await caller.getSensorSource({})
    expect(execMock.execFile).toHaveBeenCalledTimes(4)
    expect(second.firmware.generation).toBe('raw-tmpfs-shim')

    // Now settled: a third call spawns nothing.
    execMock.execFile.mockClear()
    await caller.getSensorSource({})
    expect(execMock.execFile).not.toHaveBeenCalled()
  })
})

describe('recording policy API', () => {
  it('returns current policy and applies a validated independent setting', async () => {
    expect(await caller.getRecordingPolicy({})).toMatchObject({ loggingMode: 'quiet' })
    expect(await caller.setRecordingPolicy({ loggingMode: 'off' })).toMatchObject({ loggingMode: 'off' })
    expect(recordingMock.set).toHaveBeenCalledWith({ loggingMode: 'off' })
  })

  it('rejects arbitrary expiry values and invalid modes', async () => {
    await expect(caller.setRecordingPolicy({ debugUntil: 9999999999999 } as never)).rejects.toThrow()
    await expect(caller.setRecordingPolicy({ loggingMode: 'everything' } as never)).rejects.toThrow()
  })
})
