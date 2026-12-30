import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { git } from '../helpers/git-fixture.js'
import { tmpDir } from '../helpers/tmp.js'

const pkgDir = join(import.meta.dirname, '..', '..')
const outDir = tmpDir('picker-cli-bundle-')

// #1407: tsup splits the build, so cli.js holds the dispatcher and the shared code sits in chunk-*.js and one file per lazily loaded command.
const bundleText = (): string =>
  readdirSync(outDir)
    .filter((name) => name.endsWith('.js'))
    .map((name) => readFileSync(join(outDir, name), 'utf8'))
    .join('\n')

describe('the bridge cli bundle', () => {
  it('keeps the node: prefix on builtins that only exist with it', () => {
    execFileSync('npx', ['tsup', '--out-dir', outDir], { cwd: pkgDir, stdio: 'pipe' })
    const bundle = bundleText()
    // #1069: the node adapter loads it through createRequire. #1102: the sqlite worker program loads it through process.getBuiltinModule.
    expect(bundle).toMatch(/createRequire\(import\.meta\.url\)\(["']node:sqlite["']\)/)
    expect(bundle).toMatch(/getBuiltinModule\(["']node:sqlite["']\)/)
    expect(bundle).not.toMatch(/from ["']sqlite["']/)
  }, 60_000)

  // LIVE-RELOAD (#79): tsup stamps the commit SHA into the bridge bundle through `define`.
  it('stamps the current git SHA as the build id', () => {
    execFileSync('npx', ['tsup', '--out-dir', outDir], { cwd: pkgDir, stdio: 'pipe' })
    const sha = git(pkgDir, 'rev-parse', '--short', 'HEAD')
    expect(bundleText()).toContain(`"${sha}"`)
  }, 60_000)

  // #1165 left a literal `v` in front of the stamped tag, which already starts with `v`: the badge read `vv0.20.0+1`.
  it('writes the stamped tag into the badge with no prefix of its own', () => {
    execFileSync('npx', ['tsup', '--out-dir', outDir], { cwd: pkgDir, stdio: 'pipe' })
    const bundle = bundleText()
    expect(bundle).toMatch(/docketship \$\{escapeHtml\(ALPHA_VERSION\)\} (?:·|\\xB7) \$\{escapeHtml\(PICKER_VERSION\)\}/)
    expect(bundle).not.toMatch(/docketship [^`]*v\$\{escapeHtml\(PICKER_VERSION/)
  }, 60_000)

  // BRIEF-1 (#103): the bundle reads its default templates from <outDir>/templates, so the build copies every one there.
  it('copies every default template beside the bundle', () => {
    execFileSync('npx', ['tsup', '--out-dir', outDir], { cwd: pkgDir, stdio: 'pipe' })
    const source = join(pkgDir, 'src', 'templates')
    const names = readdirSync(source).filter((name) => name.endsWith('.md')).sort()
    // docketship#4271: the trigger rules a brief points to sit in a `rules/` subdirectory, and the `rule` command reads them from there.
    // docketship#409: the audit briefs sit in an `audits/` subdirectory, and the hub renders them from there.
    expect(readdirSync(join(outDir, 'templates')).sort()).toEqual([...names, 'audits', 'rules'].sort())
    expect(readdirSync(join(outDir, 'templates', 'audits')).sort()).toEqual(readdirSync(join(source, 'audits')).sort())
    const ruleNames = readdirSync(join(source, 'rules')).sort()
    expect(readdirSync(join(outDir, 'templates', 'rules')).sort()).toEqual(ruleNames)
    for (const name of ruleNames) expect(readFileSync(join(outDir, 'templates', 'rules', name), 'utf8')).toBe(readFileSync(join(source, 'rules', name), 'utf8'))
    for (const name of names) {
      expect(readFileSync(join(outDir, 'templates', name), 'utf8')).toBe(readFileSync(join(source, name), 'utf8'))
    }
  }, 60_000)
})
