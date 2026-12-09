// The one evaluator behind every hub `find`: Feathers query syntax over a list of records, answered as {total, limit, skip, data}.
// A service parses its query with its schema (`findQuery` in schemas.ts), then hands the parsed query and its rows to `findPage`.

export interface FindPage<T> {
  total: number
  limit: number
  skip: number
  data: T[]
}

export interface FindOptions<T> {
  defaultLimit: number
  /** The record's id field; `$select` always keeps it, as Feathers adapters do. */
  id: string
  maxLimit: number
  /** The sort when the query has no `$sort`. */
  defaultSort?: Record<string, 1 | -1>
  /** Applied after the query's sort, so equal records keep one order. */
  tieBreak?: Record<string, 1 | -1>
  /** Applied to each record of the page, before `$select` trims it (parsing a stored record for serving). */
  present?: (row: T) => T
  /** A field whose value is not a top-level property of the record (`section` of a row). */
  read?: Record<string, (row: T) => unknown>
  /** Applied to a field's query operands and to the record's value before they are compared (lowercasing a repo). */
  normalize?: Record<string, (value: unknown) => unknown>
  /** A field with its own matching rule (`label` over a list of labels). It receives the field's query value as given. */
  match?: Record<string, (row: T, condition: unknown) => boolean>
}

const CONTROL_KEYS = new Set(['$limit', '$skip', '$sort', '$select', '$or'])

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

const isOperatorObject = (value: unknown): value is Record<string, unknown> => isRecord(value) && Object.keys(value).length > 0 && Object.keys(value).every((key) => key.startsWith('$'))

/** A query-string operand against a stored value: a boolean field arrives as 'true' or 'false'. */
const same = (stored: unknown, operand: unknown): boolean => stored === operand || (typeof stored === 'boolean' && typeof operand === 'string' && String(stored) === operand)

/** -1, 0 or 1 for two numbers or two strings; undefined for any other pair. */
const order = (a: unknown, b: unknown): number | undefined => {
  if ((typeof a === 'number' && typeof b === 'number') || (typeof a === 'string' && typeof b === 'string')) return a === b ? 0 : a < b ? -1 : 1
  return undefined
}

const operandList = (value: unknown): unknown[] => (Array.isArray(value) ? value : [])

const sortEntries = (sort: unknown): Array<[string, 1 | -1]> =>
  isRecord(sort) ? Object.entries(sort).flatMap(([field, direction]): Array<[string, 1 | -1]> => (direction === 1 || direction === -1 ? [[field, direction]] : [])) : []

/** The named fields of a record, as a new object. */
const pick = <T extends object>(row: T, fields: readonly string[]): Partial<T> => {
  const picked: Partial<T> = {}
  for (const field of fields) if (field in row) Reflect.set(picked, field, Reflect.get(row, field))
  return picked
}

/** The records `query` keeps, sorted, paged and trimmed to `$select`, with the total before paging. */
export const findPage = <T extends object>(rows: readonly T[], rawQuery: unknown, options: FindOptions<T>): FindPage<Partial<T>> => {
  const query = isRecord(rawQuery) ? rawQuery : {}
  const valueOf = (row: T, field: string): unknown => {
    const read = options.read?.[field]
    return read === undefined ? Reflect.get(row, field) : read(row)
  }
  const fold = (field: string, value: unknown): unknown => options.normalize?.[field]?.(value) ?? value

  const matchesField = (row: T, field: string, condition: unknown): boolean => {
    const custom = options.match?.[field]
    if (custom !== undefined) return custom(row, condition)
    const stored = fold(field, valueOf(row, field))
    if (!isOperatorObject(condition)) return same(stored, fold(field, condition))
    return Object.entries(condition).every(([operator, operand]) => {
      switch (operator) {
        case '$in':
          return operandList(operand).some((candidate) => same(stored, fold(field, candidate)))
        case '$nin':
          return !operandList(operand).some((candidate) => same(stored, fold(field, candidate)))
        case '$ne':
          return !same(stored, fold(field, operand))
        case '$lt':
          return (order(stored, fold(field, operand)) ?? 1) < 0
        case '$lte':
          return (order(stored, fold(field, operand)) ?? 1) <= 0
        case '$gt':
          return (order(stored, fold(field, operand)) ?? -1) > 0
        case '$gte':
          return (order(stored, fold(field, operand)) ?? -1) >= 0
        default:
          return false
      }
    })
  }
  const matchesAll = (row: T, filters: Record<string, unknown>): boolean => Object.entries(filters).every(([field, condition]) => condition === undefined || matchesField(row, field, condition))

  const filters = Object.fromEntries(Object.entries(query).filter(([key]) => !CONTROL_KEYS.has(key)))
  const alternatives = Array.isArray(query.$or) ? query.$or.filter(isRecord) : undefined
  const matching = rows.filter((row) => matchesAll(row, filters) && (alternatives === undefined || alternatives.some((alternative) => matchesAll(row, alternative))))

  const sort = sortEntries(query.$sort)
  const chain = [...(sort.length === 0 ? Object.entries(options.defaultSort ?? {}) : sort), ...Object.entries(options.tieBreak ?? {})]
  if (chain.length > 0) {
    matching.sort((a, b) => {
      for (const [field, direction] of chain) {
        const x = valueOf(a, field)
        const y = valueOf(b, field)
        if (x === y) continue
        if (x === null || x === undefined) return -direction
        if (y === null || y === undefined) return direction
        const result = order(x, y)
        if (result !== undefined && result !== 0) return result * direction
      }
      return 0
    })
  }

  const requested = typeof query.$limit === 'number' ? query.$limit : options.defaultLimit
  const limit = Math.min(requested, options.maxLimit)
  const skip = typeof query.$skip === 'number' ? query.$skip : 0
  const paged = matching.slice(skip, skip + limit).map((row) => options.present?.(row) ?? row)
  const select = Array.isArray(query.$select) ? query.$select.filter((field): field is string => typeof field === 'string') : undefined
  const data: Array<Partial<T>> = select === undefined ? paged : paged.map((row) => pick(row, select.includes(options.id) ? select : [options.id, ...select]))
  return { total: matching.length, limit, skip, data }
}
