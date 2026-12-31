// @vitest-environment node
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'

let root: string
let env: NodeJS.ProcessEnv

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'sp-piezo-diag-'))
  const bin = join(root, 'bin')
  const python = join(root, 'modules', 'piezo-processor', '.venv', 'bin', 'python')
  mkdirSync(bin)
  mkdirSync(join(root, 'install', 'scripts'), { recursive: true })
  mkdirSync(join(python, '..'), { recursive: true })
  writeFileSync(join(root, 'install', 'scripts', 'piezo-diag.py'), '')
  // Stub Python: record its arguments and write a report where it was told to.
  writeFileSync(python, [
    '#!/bin/bash',
    'printf "%s\\n" "$@" > "$ARGS_LOG"',
    'out=""; while [ "$#" -gt 0 ]; do [ "$1" = --out ] && out="$2"; shift; done',
    'mkdir -p "$out" && echo "{}" > "$out/report.json"',
    'exit "${PY_STATUS:-0}"',
  ].join('\n'))
  chmodSync(python, 0o755)
  writeFileSync(join(bin, 'journalctl'), '#!/bin/bash\necho "journal $*"\n', { mode: 0o755 })
  writeFileSync(join(bin, 'sp-bundle-logs'), '#!/bin/bash\necho bundle > "$TMPDIR/sleepypod-bundle-x.tar.gz"\necho "Bundle: $TMPDIR/sleepypod-bundle-x.tar.gz"\n', { mode: 0o755 })
  env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    INSTALL_DIR: join(root, 'install'),
    SLEEPYPOD_MODULES_DIR: join(root, 'modules'),
    TMPDIR: root,
    ARGS_LOG: join(root, 'args.log'),
  }
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

function run(args: string[] = []) {
  return spawnSync('/bin/bash', [resolve('scripts/bin/sp-piezo-diag'), ...args], { encoding: 'utf8', env, timeout: 20_000 })
}

function bundleEntries(): string[] {
  const tarball = readdirSync(root).find(name => name.startsWith('sleepypod-piezo-diag-'))
  if (!tarball) throw new Error('no piezo diagnostic bundle was written')
  return execFileSync('tar', ['-tzf', join(root, tarball)], { encoding: 'utf8' }).split('\n')
}

it('runs the capture with the module Python and bundles report, module logs and support bundle', () => {
  const result = run(['--seconds', '30', '--no-prompt'])
  expect(result.status, result.stderr).toBe(0)
  const args = readFileSync(join(root, 'args.log'), 'utf8')
  expect(args).toContain('--seconds\n30\n--no-prompt')
  expect(args).toContain('biometrics.db')
  const entries = bundleEntries()
  expect(entries).toContain('./piezo/report.json')
  expect(entries).toContain('./journals/sleepypod-piezo-processor.log')
  expect(entries).toContain('./journals/sleepypod-calibrator.log')
  expect(entries).toContain('./sleepypod-bundle-x.tar.gz')
  expect(result.stdout).toContain('scp -P 8822 root@<pod-ip>:')
})

it('still bundles what it has when the capture fails, and reports the failure', () => {
  env.PY_STATUS = '1'
  const result = run()
  expect(result.status).toBe(1)
  expect(result.stderr).toContain('Capture did not finish')
  expect(bundleEntries()).toContain('./journals/sleepypod-sleep-detector.log')
})

it('keeps the capture inside the bundle even when --out is passed', () => {
  const result = run(['--out', join(root, 'elsewhere')])
  expect(result.status, result.stderr).toBe(0)
  expect(readFileSync(join(root, 'args.log'), 'utf8').trim().split('\n').slice(-4)[1]).toMatch(/sleepypod-piezo-diag\.[^/]+\/piezo$/)
  expect(bundleEntries()).toContain('./piezo/report.json')
})

it('flags a failed support bundle without dropping the capture', () => {
  writeFileSync(join(root, 'bin', 'sp-bundle-logs'), '#!/bin/bash\necho "tar failed"\nexit 1\n', { mode: 0o755 })
  const result = run()
  expect(result.status).toBe(3)
  expect(result.stderr).toContain('The regular support bundle failed')
  expect(bundleEntries()).toContain('./piezo/report.json')
})

it('writes the archive readable by its owner only', () => {
  expect(run().status).toBe(0)
  const tarball = readdirSync(root).find(name => name.startsWith('sleepypod-piezo-diag-'))
  expect(statSync(join(root, String(tarball))).mode & 0o077).toBe(0)
})

it('explains a missing module Python instead of failing obscurely', () => {
  env.SLEEPYPOD_MODULES_DIR = join(root, 'nowhere')
  const result = run()
  expect(result.status).toBe(1)
  expect(result.stderr).toContain('Cannot find the biometrics module Python')
})
