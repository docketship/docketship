import { TABLE_KEYS, type ModelSelectConfig } from './types.js'

/**
 * docketship#3779: the Settings override layered over config.json's `modelSelect`. A cell, `accounts` entry, `threshold` or `overflow` the override sets wins;
 * what it leaves unset keeps the config's value. Both absent: undefined.
 */
export function layerModelSelect(base: ModelSelectConfig | undefined, override: ModelSelectConfig | undefined): ModelSelectConfig | undefined {
  if (override === undefined) return base
  if (base === undefined) return override
  const table: NonNullable<ModelSelectConfig['table']> = {}
  for (const key of TABLE_KEYS) {
    const cells = { ...base.table?.[key], ...override.table?.[key] }
    if (Object.keys(cells).length > 0) table[key] = cells
  }
  const accounts = { ...base.accounts, ...override.accounts }
  const kinds = { ...base.kinds, ...override.kinds }
  return {
    ...(override.threshold ?? base.threshold) === undefined ? {} : { threshold: override.threshold ?? base.threshold },
    ...(override.overflow ?? base.overflow) === undefined ? {} : { overflow: override.overflow ?? base.overflow },
    ...(Object.keys(accounts).length === 0 ? {} : { accounts }),
    ...(Object.keys(kinds).length === 0 ? {} : { kinds }),
    ...(Object.keys(table).length === 0 ? {} : { table }),
    ...((override.escalation ?? base.escalation) === undefined ? {} : { escalation: override.escalation ?? base.escalation }),
  }
}
