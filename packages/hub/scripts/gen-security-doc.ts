// Writes docs/security.md from the credential table:
// node --experimental-strip-types packages/hub/scripts/gen-security-doc.ts
import { writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { renderSecurityDoc } from '../src/auth-routes.ts'

writeFileSync(fileURLToPath(new URL('../../../docs/security.md', import.meta.url)), renderSecurityDoc())
