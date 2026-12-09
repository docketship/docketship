// The registry's projects on this machine and the checkout of an `owner/name` repo among them, read when a launch arrives; shared by the T3 wiring (`t3-live.ts`) and the claude-code wiring (`claude-live.ts`).
import type { Config } from '../../../src/config/config.js'
import { layoutFor } from '../../../src/config/local-config.js'
import { readRegistry } from '../../../src/config/registry.js'
import { aliasSubject } from '../../../src/core/repo-alias.js'
import { EMPTY_DEFAULT_CONFIG, loadDefaultConfig } from '../../../src/policy/default-config.js'
import { parseGithubRepo } from '../../../src/producer/picker/tracker.js'

export function registryCheckouts(config: Config): { registryProjects: () => ReturnType<typeof readRegistry>; checkoutFor: (repo: string) => string | undefined } {
  const registryProjects = () => readRegistry(config.registryPath, config.defaultConfigPath === undefined ? EMPTY_DEFAULT_CONFIG : loadDefaultConfig(config.defaultConfigPath), layoutFor(config))
  const checkoutFor = (repo: string): string | undefined => {
    const want = aliasSubject(repo).toLowerCase()
    return registryProjects().find((project) => {
      const slug = parseGithubRepo(project.tracker ?? null)
      return slug !== null && aliasSubject(slug).toLowerCase() === want
    })?.dir
  }
  return { registryProjects, checkoutFor }
}
