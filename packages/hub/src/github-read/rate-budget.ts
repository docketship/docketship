// Row lifecycle (reqts/row-lifecycle.md §6, Budget): what GitHub reports about one of its rate pools.

export interface PoolRate {
  remaining: number
  limit: number
  /** ISO instant the pool refills. */
  resetAt: string
}
