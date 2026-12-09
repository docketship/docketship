import { homedir } from 'node:os'
import { dirname } from 'node:path'
import { realCliPath } from '../adapters/join-live.js'
import { realSkillsDeps } from '../adapters/skills-install-live.js'
import { skillsMain } from '../skills/install.js'

/** The `skills` command: `skills install` links the shipped docketship skills into `~/.claude/skills` after printing each path. */
export async function skillsCommand(args: string[]): Promise<number> {
  return skillsMain(args, realSkillsDeps({ home: homedir(), packageRoot: dirname(dirname(realCliPath())), out: (line) => console.log(line), err: (line) => console.error(line) }))
}
