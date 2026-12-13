// docketship#136: one exported list names every label the hub reads or writes, with the colour and description a repo gets when docketship creates it.
// A source scan fails when code under src/ or packages/*/src/ names a label outside that list.
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { DOCKETSHIP_LABELS, labelNamed } from '../../src/core/docketship-labels.js'
import { TIERS } from '../../src/core/bug-budget.js'
import { MECHANICAL_KINDS } from '../../src/core/filing-labels.js'

const ROOT = join(import.meta.dirname, '..', '..')
const LIST_FILE = join('src', 'core', 'docketship-labels.ts')

/** Label names a source file reads (`labels.includes('x')`) or writes (`--add-label`, `labels[]=x`, `labels/x`, `labels: ['x']`). A name with a `${` is a template and is skipped. */
function labelNamesIn(source: string): string[] {
  const names: string[] = []
  for (const m of source.matchAll(/labels\.(?:includes|has)\((['"`])([^'"`]+)\1\)/g)) names.push(m[2]!)
  for (const m of source.matchAll(/--(?:add-|remove-)?label['"],\s*['"]([^'"]+)['"]/g)) names.push(m[1]!)
  for (const m of source.matchAll(/labels\[\]=([\w:/-]+)/g)) names.push(m[1]!)
  for (const m of source.matchAll(/\/labels\/([a-z][\w:/-]*)/g)) names.push(m[1]!)
  for (const m of source.matchAll(/\blabels: \[((?:\s*['"][^'"]+['"],?)+)\s*\]/g)) for (const q of m[1]!.matchAll(/['"]([^'"]+)['"]/g)) names.push(q[1]!)
  return names.filter((name) => !name.includes('${'))
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : sourceFiles(path)
    return /\.tsx?$/.test(entry.name) ? [path] : []
  })
}

describe('the docketship label list (#136)', () => {
  it('names each label once, with a six-digit colour and a description GitHub accepts', () => {
    const names = DOCKETSHIP_LABELS.map((l) => l.name)
    expect(new Set(names).size).toBe(names.length)
    for (const label of DOCKETSHIP_LABELS) {
      expect(label.color, label.name).toMatch(/^[0-9a-f]{6}$/)
      expect(label.description.length, label.name).toBeGreaterThan(0)
      expect(label.description.length, label.name).toBeLessThanOrEqual(100)
    }
  })

  it('lists on-hold with its colour and description, and every tier and mechanical label the code builds by name', () => {
    expect(labelNamed('on-hold')).toMatchObject({ name: 'on-hold' })
    for (const tier of TIERS) expect(labelNamed(`tier:${tier}`), `tier:${tier}`).toBeDefined()
    for (const kind of MECHANICAL_KINDS) expect(labelNamed(`mechanical/${kind}`), `mechanical/${kind}`).toBeDefined()
  })

  it('finds a label named in a snippet by each reading and writing pattern', () => {
    const snippet = [
      "issue.labels.includes('read-one')",
      "gh.run(['issue', 'edit', '1', '--add-label', 'add-one', '--remove-label', 'remove-one'])",
      "gh.run(['issue', 'create', '--label', 'create-one'])",
      "'-f', 'labels[]=post-one'",
      '`repos/${repo}/issues/${n}/labels/delete-one`',
      "fileStory(gh, { labels: ['file-one', 'file-two'] })",
      'labels.includes(`phase:${phase}`)',
    ].join('\n')
    expect(labelNamesIn(snippet).sort()).toEqual(['add-one', 'create-one', 'delete-one', 'file-one', 'file-two', 'post-one', 'read-one', 'remove-one'])
  })

  it('fails the scan for a source file that names a label outside the list', () => {
    const unlisted = labelNamesIn("if (issue.labels.includes('not-a-docketship-label')) return").filter((name) => labelNamed(name) === undefined)
    expect(unlisted).toEqual(['not-a-docketship-label'])
  })

  it('finds no label name in non-test source outside the list', () => {
    const files = [join(ROOT, 'src'), ...readdirSync(join(ROOT, 'packages')).map((p) => join(ROOT, 'packages', p, 'src'))].flatMap((dir) => {
      try {
        return sourceFiles(dir)
      } catch {
        return []
      }
    })
    const outside: string[] = []
    let named = 0
    for (const file of files) {
      if (file.endsWith(LIST_FILE)) continue
      for (const name of labelNamesIn(readFileSync(file, 'utf8'))) {
        named += 1
        if (labelNamed(name) === undefined) outside.push(`${file.slice(ROOT.length + 1)}: ${name}`)
      }
    }
    // The scan reads real files: a pattern that stopped matching would pass the check above for the wrong reason.
    expect(named).toBeGreaterThan(40)
    expect(outside).toEqual([])
  })
})
