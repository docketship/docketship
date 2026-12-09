import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'

const root = fileURLToPath(new URL('../..', import.meta.url))

interface PackFile {
  path: string
}

// `npm pack --dry-run --json` lists the exact files a published tarball would
// hold. `prepack` builds `dist/` first, so the list is the same whether or not
// a build ran before the test.
let packed: string[] | undefined
function packedFiles(): string[] {
  packed ??= readPackedFiles()
  return packed
}

function readPackedFiles(): string[] {
  const out = execFileSync('npm', ['pack', '--dry-run', '--json'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
  // prepack's build logs reach stdout before npm's JSON array, which starts at `[\n  {`.
  const [pack] = JSON.parse(out.slice(out.lastIndexOf('[\n  {'))) as { files: PackFile[] }[]
  return (pack?.files ?? []).map((f) => f.path)
}

describe('npm package (PICKER story 203)', () => {
  const manifest = JSON.parse(readFileSync(`${root}/package.json`, 'utf8')) as Record<string, unknown>

  it('is named docketship, is not private, and exposes the docketship bin only (#1428)', () => {
    expect(manifest.name).toBe('docketship')
    expect(manifest.private).not.toBe(true)
    // ONBOARD-2 (#3): `docketship init` is the wizard's entry point.
    expect(manifest.bin).toEqual({ docketship: 'dist/cli.js' })
  })

  it('declares a Node floor that has node:sqlite without a flag', () => {
    expect(manifest.engines).toEqual({ node: '>=24' })
  })

  // #3304: the files a stranger looks for before trusting a public repo.
  it('names the MIT license, the public repo, a homepage, the description and keywords', () => {
    expect(manifest.license).toBe('MIT')
    expect((manifest.repository as { url: string }).url).toBe('git+https://github.com/docketship/docketship.git')
    expect(manifest.homepage).toBe('https://github.com/docketship/docketship#readme')
    expect(manifest.description).toBe('Keeps your GitHub work moving with T3 Code threads while you are away')
    expect(manifest.keywords).toEqual(expect.arrayContaining(['t3-code', 'github', 'agents']))
  })

  it('carries LICENSE, SECURITY.md, CONTRIBUTING.md and CHANGELOG.md at the root', () => {
    const license = readFileSync(`${root}/LICENSE`, 'utf8')
    expect(license.startsWith('MIT License')).toBe(true)
    expect(license).toContain('Permission is hereby granted, free of charge')
    expect(readFileSync(`${root}/SECURITY.md`, 'utf8')).toContain('/security/advisories/new')
    expect(readFileSync(`${root}/CONTRIBUTING.md`, 'utf8')).toContain('Co-authored-by')
    expect(readFileSync(`${root}/CHANGELOG.md`, 'utf8').startsWith('# Changelog')).toBe(true)
  })

  it('opens the README with an alpha notice', () => {
    const readme = readFileSync(`${root}/README.md`, 'utf8')
    expect(readme.split('\n').slice(0, 6).join('\n')).toMatch(/alpha/i)
    expect(readme).not.toContain('pre-alpha')
  })

  it('packs the CLI and the page bundle, and no source or test file', () => {
    const files = packedFiles()
    expect(files).toContain('dist/cli.js')
    expect(files).toContain('dist/page/page.js')
    expect(files).toContain('dist/page/page.css')
    // #3309: the hub serves /docs from the pages the build rendered.
    expect(files).toContain('dist/docs/index.json')
    expect(files).toContain('dist/docs/getting-started.html')
    expect(files).toContain('package.json')
    for (const name of ['LICENSE', 'README.md', 'SECURITY.md', 'CONTRIBUTING.md', 'CHANGELOG.md']) expect(files).toContain(name)
    expect(files.filter((f) => f.startsWith('src/') || f.startsWith('tests/'))).toEqual([])
  }, 180_000)

  // #3303: `docketship setup` renders launchd jobs and installs hooks and skills from files inside the package.
  it('packs the launchd templates and scripts, hooks, skills, docs and the default config', () => {
    const files = packedFiles()
    for (const path of [
      'launchd/com.docketship.docketship-hub.plist.template',
      'launchd/install-hub.sh',
      'hooks/ask-gate.sh',
      'skills/docketship/SKILL.md',
      'docs/security.md',
      'default-config.example.json',
    ]) {
      expect(files).toContain(path)
    }
    // Wave 7A: the retired issue-loop and conductor skills no longer ship.
    expect(files.filter((f) => /^skills\/docketship-/.test(f))).toEqual([])
  }, 180_000)

  it('leaves the dated analysis screenshots, the relay, the workspace sources and verify fixtures out', () => {
    expect(packedFiles().filter((f) => /^(docs\/analysis|relay|packages|verify)\//.test(f))).toEqual([])
  }, 180_000)

  // #3303: the release build carries no Sentry DSN, and npm publishes it as an alpha with provenance.
  it('runs prepack with an empty SENTRY_DSN and sends build output to stderr', () => {
    const prepack = (manifest.scripts as Record<string, string>).prepack
    // An owner shell that exports SENTRY_DSN cannot reach a published bundle; stderr keeps `npm pack --json | jq` parseable.
    expect(prepack).toBe('SENTRY_DSN= pnpm build >&2')
  })

  it('publishes publicly under the alpha dist-tag with provenance', () => {
    expect(manifest.publishConfig).toEqual({ access: 'public', tag: 'alpha', provenance: true })
  })

  // #4110: npm already holds 0.1.0, published on 2026-11-18, two days before #3909 (setup on a machine with no GitHub App)
  // merged. npm refuses to publish a version it holds, so the npm Publish workflow ships #3909 only from a higher version.
  it('sets a version above 0.1.0, the first version npm holds, so the next publish carries #3909', () => {
    const parts = (manifest.version as string).split('.').map(Number)
    expect(parts).toHaveLength(3)
    expect(parts.every(Number.isInteger)).toBe(true)
    const rank = parts.reduce((total, part) => total * 1_000 + part, 0)
    expect(rank).toBeGreaterThan(1_000)
  })
})

// #1010: workerd's and esbuild's `node install.js` run the platform binary once to check its version, which read it from
// a cold runner disk in 1 to 8 s on PR jobs. Both packages find their binary through the platform package without it.
describe('pnpm install scripts (#1010)', () => {
  const workspace = parse(readFileSync(`${root}/pnpm-workspace.yaml`, 'utf8')) as { allowBuilds?: Record<string, boolean> }

  it('does not run the workerd and esbuild postinstalls', () => {
    expect(workspace.allowBuilds?.workerd).toBe(false)
    expect(workspace.allowBuilds?.esbuild).toBe(false)
  })

  it('still runs the msw postinstall', () => {
    expect(workspace.allowBuilds?.msw).toBe(true)
  })
})
