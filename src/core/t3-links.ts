import { z } from 'zod'

// docketship#2542: a T3 environment link (`t3 environment link`) expires 30 days after it is made. Pure logic behind `docketship t3-links`:
// parse `t3 environment list --json`, compute each link's days left, and build the command that renews it.

const DAY_MS = 86_400_000

const EnvironmentListSchema = z.array(
  z.object({
    environmentId: z.string(),
    label: z.string(),
    urls: z.array(z.string()),
    access: z.string(),
    expiresAt: z.string().refine((value) => !Number.isNaN(Date.parse(value)), 'not an ISO date'),
    status: z.string().optional(),
  }),
)

export interface LinkReport {
  environmentId: string
  label: string
  status: string | null
  expiresAt: string
  /** Whole days left, rounded down; 0 once the link has expired. */
  daysLeft: number
  expired: boolean
  /** True when the link has expired or expires within the window. */
  expiring: boolean
  /** The renewal command, with `<code>` standing for a pairing code minted on the machine the link points to. */
  renew: string
}

interface LinksReport {
  links: LinkReport[]
  expiring: boolean
}

/** `t3 environment link <tailnet address> --url <T3 Connect address> ...`: the first address is positional and each further one is a `--url`. */
function renewCommand(urls: readonly string[], access: string): string {
  const [first = '<address>', ...rest] = urls
  const extra = rest.map((url) => ` --url ${url}`).join('')
  return `t3 environment link ${first}${extra} --pairing-code <code> --access ${access}`
}

/** Returns the links with their expiry state, or `null` when `raw` is not the JSON `t3 environment list --json` prints. */
export function reportLinks(raw: string, now: Date, withinDays: number): LinksReport | null {
  let json: unknown
  try {
    json = JSON.parse(raw)
  } catch {
    return null
  }
  const parsed = EnvironmentListSchema.safeParse(json)
  if (!parsed.success) return null
  const links = parsed.data.map((env): LinkReport => {
    const msLeft = Date.parse(env.expiresAt) - now.getTime()
    return {
      environmentId: env.environmentId,
      label: env.label,
      status: env.status ?? null,
      expiresAt: env.expiresAt,
      daysLeft: Math.max(0, Math.floor(msLeft / DAY_MS)),
      expired: msLeft <= 0,
      expiring: msLeft <= withinDays * DAY_MS,
      renew: renewCommand(env.urls, env.access),
    }
  })
  return { links, expiring: links.some((link) => link.expiring) }
}
