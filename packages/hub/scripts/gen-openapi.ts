// Writes packages/hub/openapi.yaml from the zod schemas, the credential table and the custom routes:
// node --experimental-strip-types packages/hub/scripts/gen-openapi.ts
import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { stringify } from 'yaml'
import { buildOpenApiDocument } from '../src/openapi.ts'

/** The version in the repo's package.json, which `info.version` of the committed spec equals. */
const packageVersion = (): string => {
  const parsed: unknown = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8'))
  if (typeof parsed !== 'object' || parsed === null || !('version' in parsed) || typeof parsed.version !== 'string') throw new Error('package.json has no version')
  return parsed.version
}

/** The OpenAPI 3.1 document as an object, stamped with the package.json version. */
export const generateOpenApiDocument = (): ReturnType<typeof buildOpenApiDocument> => buildOpenApiDocument(packageVersion())

/** The full openapi.yaml text. */
export const generateOpenApi = (): string => stringify(generateOpenApiDocument(), { lineWidth: 0 })

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  writeFileSync(new URL('../openapi.yaml', import.meta.url), generateOpenApi())
}
