// @vitest-environment node

import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const helper = resolve('scripts/lib/timesync-helpers')

let root: string
let confDir: string
let log: string

/** Source the helper with a stubbed systemctl and run install_timesyncd_config. */
function run(env: Record<string, string> = {}) {
  const harness = `
systemctl() {
  printf '%s\\n' "$*" >> "$SYSTEMCTL_LOG"
  case "$1" in
    cat) [ "\${HAS_TIMESYNCD:-1}" = 1 ] ;;
    try-restart) [ "\${RESTART_OK:-1}" = 1 ] ;;
  esac
}
source "$HELPER_PATH"
install_timesyncd_config
`
  return spawnSync('bash', ['-c', harness], {
    encoding: 'utf8',
    env: { ...process.env, HELPER_PATH: helper, TIMESYNCD_CONF_DIR: confDir, SYSTEMCTL_LOG: log, ...env },
  })
}

const calls = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [])
const dropIn = () => join(confDir, 'sleepypod.conf')

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'sp-timesync-'))
  confDir = join(root, 'timesyncd.conf.d')
  log = join(root, 'systemctl.log')
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('install_timesyncd_config', () => {
  it('pins NTP to IP addresses only, so no DNS lookup is needed', () => {
    const res = run()
    expect(res.status, res.stderr).toBe(0)
    const lines = readFileSync(dropIn(), 'utf8').trim().split('\n')
    expect(lines[0]).toBe('[Time]')
    // The empty assignment drops the stock hostnames before ours are added.
    expect(lines[1]).toBe('NTP=')
    expect(lines[2]).toBe('NTP=162.159.200.1 162.159.200.123 216.239.35.0 216.239.35.4')
    expect(lines[3]).toBe('FallbackNTP=129.6.15.28')
    expect(lines).toHaveLength(4)
    const servers = lines.slice(2).flatMap(l => l.split('=')[1].split(' '))
    for (const server of servers) expect(server).toMatch(/^\d{1,3}(\.\d{1,3}){3}$/)
    expect(calls()).toEqual(['cat systemd-timesyncd.service', 'try-restart systemd-timesyncd.service'])
  })

  it('does not restart timesyncd when the drop-in is unchanged', () => {
    run()
    rmSync(log)
    const res = run()
    expect(res.status, res.stderr).toBe(0)
    expect(calls()).toEqual(['cat systemd-timesyncd.service'])
  })

  it('replaces a drop-in that differs', () => {
    run()
    writeFileSync(dropIn(), '[Time]\nNTP=pool.ntp.org\n')
    rmSync(log)
    run()
    expect(readFileSync(dropIn(), 'utf8')).not.toContain('pool.ntp.org')
    expect(calls()).toContain('try-restart systemd-timesyncd.service')
  })

  it('leaves a pod without systemd-timesyncd alone', () => {
    const res = run({ HAS_TIMESYNCD: '0' })
    expect(res.status, res.stderr).toBe(0)
    expect(existsSync(confDir)).toBe(false)
    expect(calls()).toEqual(['cat systemd-timesyncd.service'])
  })

  it('keeps the drop-in and warns when timesyncd will not restart', () => {
    const res = run({ RESTART_OK: '0' })
    expect(res.status, res.stderr).toBe(0)
    expect(existsSync(dropIn())).toBe(true)
    expect(res.stderr).toContain('did not restart')
  })
})
