import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

const WORKFLOWS = [
  '.github/workflows/release.yml',
  '.github/workflows/dev-release.yml',
  '.github/workflows/build.yml',
] as const

const packagerPath = resolve(process.cwd(), 'scripts/package-deploy-tarball')
const deployScript = readFileSync(resolve(process.cwd(), 'scripts/deploy'), 'utf8')

let dir: string | undefined
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true })
  dir = undefined
})

describe('deploy tarball contract', () => {
  it('package-deploy-tarball is valid Bash', () => {
    execFileSync('bash', ['-n', packagerPath])
  })

  it('all CI workflows and scripts/deploy delegate tarball creation to scripts/package-deploy-tarball', () => {
    expect(deployScript).toContain('"$SCRIPT_DIR/package-deploy-tarball"')
    expect(deployScript).not.toContain('tar czf')
    for (const workflowPath of WORKFLOWS) {
      const workflow = readFileSync(resolve(process.cwd(), workflowPath), 'utf8')
      expect(workflow, workflowPath).toContain('./scripts/package-deploy-tarball /tmp/sleepypod-core.tar.gz .')
      expect(workflow, workflowPath).not.toContain('tar czf')
    }
  })

  it('excludes .next/cache while keeping .next build artifacts', () => {
    dir = mkdtempSync(join(tmpdir(), 'deploy-tarball-'))
    const fixtureDir = join(dir, 'app')
    const archivePath = join(dir, 'sleepypod-core.tar.gz')
    mkdirSync(join(fixtureDir, '.next/cache/turbopack'), { recursive: true })
    mkdirSync(join(fixtureDir, '.next/standalone'), { recursive: true })
    writeFileSync(join(fixtureDir, '.next/cache/turbopack/blob'), 'dead-cache')
    writeFileSync(join(fixtureDir, '.next/BUILD_ID'), 'build-id')
    writeFileSync(join(fixtureDir, '.next/standalone/server.js'), 'server')

    const pack = spawnSync('bash', [packagerPath, archivePath, fixtureDir], {
      encoding: 'utf8',
    })
    expect(pack.status, pack.stderr).toBe(0)

    const listing = spawnSync('tar', ['tzf', archivePath], {
      encoding: 'utf8',
    })
    expect(listing.status, listing.stderr).toBe(0)
    expect(listing.stdout).toContain('./.next/BUILD_ID')
    expect(listing.stdout).toContain('./.next/standalone/server.js')
    expect(listing.stdout).not.toContain('.next/cache')
  })
})
