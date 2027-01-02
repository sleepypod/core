import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

const WORKFLOWS = [
  '.github/workflows/release.yml',
  '.github/workflows/dev-release.yml',
  '.github/workflows/build.yml',
] as const

const deployScript = readFileSync(join(process.cwd(), 'scripts/deploy'), 'utf8')

const EXCLUDE_NEXT_CACHE = '--exclude=\'.next/cache\''

function extractTarballStep(workflowPath: string): string {
  const workflow = readFileSync(join(process.cwd(), workflowPath), 'utf8')
  const match = workflow.match(
    /^([ \t]*)- name: Create deploy tarball\r?\n\1 {2}run: \|\r?\n((?:\1 {4}.*(?:\r?\n|$)|[ \t]*(?:\r?\n|$))*)/m,
  )
  if (!match) throw new Error(`Create deploy tarball step not found in ${workflowPath}`)
  const indent = match[1].length + 4
  return match[2]
    .split(/\r?\n/)
    .map(line => line.slice(Math.min(indent, line.length)))
    .join('\n')
}

let dir: string | undefined
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true })
  dir = undefined
})

describe('CI deploy tarball contract', () => {
  it('stays aligned with scripts/deploy on excluding .next/cache', () => {
    expect(deployScript).toContain(EXCLUDE_NEXT_CACHE)
    for (const workflowPath of WORKFLOWS) {
      expect(extractTarballStep(workflowPath), workflowPath).toContain(EXCLUDE_NEXT_CACHE)
    }
  })

  it.each(WORKFLOWS)('%s excludes .next/cache while keeping .next build artifacts', (workflowPath) => {
    dir = mkdtempSync(join(tmpdir(), 'deploy-tarball-'))
    const fixtureDir = join(dir, 'app')
    const stagedArchive = join(dir, 'sleepypod-core.tar.gz')
    mkdirSync(join(fixtureDir, '.next/cache/turbopack'), { recursive: true })
    mkdirSync(join(fixtureDir, '.next/standalone'), { recursive: true })
    writeFileSync(join(fixtureDir, '.next/cache/turbopack/blob'), 'dead-cache')
    writeFileSync(join(fixtureDir, '.next/BUILD_ID'), 'build-id')
    writeFileSync(join(fixtureDir, '.next/standalone/server.js'), 'server')

    const step = extractTarballStep(workflowPath)
    expect(step).toContain('/tmp/sleepypod-core.tar.gz')
    const script = step.replaceAll('/tmp/sleepypod-core.tar.gz', stagedArchive)
    const tar = spawnSync('bash', ['-euo', 'pipefail', '-c', script], {
      cwd: fixtureDir,
      encoding: 'utf8',
    })
    expect(tar.status, tar.stderr).toBe(0)

    const listing = spawnSync('tar', ['tzf', join(fixtureDir, 'sleepypod-core.tar.gz')], {
      encoding: 'utf8',
    })
    expect(listing.status, listing.stderr).toBe(0)
    expect(listing.stdout).toContain('./.next/BUILD_ID')
    expect(listing.stdout).toContain('./.next/standalone/server.js')
    expect(listing.stdout).not.toContain('.next/cache')
  })
})
