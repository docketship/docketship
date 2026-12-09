// docketship#3293: every test file starts with this owner installed, so a brief or page string that names the owner reads "James" until a test installs another.
// #3297 rewrites the fixtures to a neutral owner; until it lands, the assertions that say "James" keep passing through this one value.
import { setOwner } from '../../src/core/owner.js'

export const TEST_OWNER = { login: 'example-owner', name: 'James' } as const

export function installTestOwner(): void {
  setOwner(TEST_OWNER)
}

installTestOwner()
