// VIEWS-290 (#290): turns a GitHub issue form (`.github/ISSUE_TEMPLATE/*.yml`) into the markdown skeleton a thread fills in.
import { parse } from 'yaml'

type Fields = Record<string, unknown>

const isRecord = (value: unknown): value is Fields => typeof value === 'object' && value !== null && !Array.isArray(value)
const textOf = (value: unknown): string | null => (typeof value === 'string' && value.trim() !== '' ? value.replace(/\s+$/, '') : null)

function optionLabels(options: unknown): string[] {
  if (!Array.isArray(options)) return []
  return options.flatMap((option): string[] => {
    const label = isRecord(option) ? textOf(option.label) : textOf(option)
    return label === null ? [] : [label]
  })
}

/** One form element as markdown, or `null` for an element with nothing to show. A `markdown` element prints its text; every other element is a `## label` heading over its description and a placeholder for the answer. */
function elementToMarkdown(element: unknown): string | null {
  if (!isRecord(element) || !isRecord(element.attributes)) return null
  const attrs = element.attributes
  if (element.type === 'markdown') return textOf(attrs.value)
  const label = textOf(attrs.label)
  if (label === null) return null
  const parts = [`## ${label}`]
  const description = textOf(attrs.description)
  if (description !== null) parts.push(description)
  if (element.type === 'checkboxes') {
    parts.push(optionLabels(attrs.options).map((option) => `- [ ] ${option}`).join('\n'))
  } else if (element.type === 'dropdown') {
    parts.push(`<one of: ${optionLabels(attrs.options).join(', ')}>`)
  } else {
    const prefilled = textOf(attrs.value)
    const placeholder = textOf(attrs.placeholder)
    parts.push(prefilled ?? (placeholder === null ? `<${label}>` : `<${placeholder}>`))
  }
  return parts.join('\n\n')
}

/** Throws when `source` is not YAML or has no `body` list, so the caller can fall back and say why. */
export function issueFormToMarkdown(source: string): string {
  const form: unknown = parse(source)
  if (!isRecord(form) || !Array.isArray(form.body)) throw new Error('not an issue form: no body list')
  return `${form.body.flatMap((element) => elementToMarkdown(element) ?? []).join('\n\n')}\n`
}
