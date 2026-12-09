// docketship#4780: the variables a `post-deploy` command reads and the runner does not have. A false report makes a passing item unrunnable, so a form the scan cannot judge reports nothing.
import { describe, expect, it } from 'vitest'
import { unsetVariables } from '../../src/core/unset-variables.js'

const unset = (command: string): string[] => unsetVariables(command, { HOME: '/home/x', EMPTY: '' })

describe('unsetVariables', () => {
  it.each<[string, string[]]>([
    ['psql "$DATABASE_URL" -tAc \'select 1\'', ['DATABASE_URL']],
    ['curl -H "x: ${API_KEY}" $API_URL/health', ['API_KEY', 'API_URL']],
    ['test "$(psql "$DATABASE_URL" -c x)" = 0', ['DATABASE_URL']],
    ['echo "it\'s $DATABASE_URL"', ['DATABASE_URL']],
    ['echo ${DATABASE_URL:?set it} ${#TOKEN}', ['DATABASE_URL', 'TOKEN']],
    ['echo $DATABASE_URL $DATABASE_URL', ['DATABASE_URL']],
  ])('names what %s reads', (command, names) => {
    expect(unset(command)).toEqual(names)
  })

  it.each([
    'echo $HOME "$EMPTY"',
    "awk '{print $NF}' f && jq '.a as $x | $x' f",
    'echo "$(jq -r \'.a as $x | $x\' f)"',
    "echo $'a$b'",
    'echo \\$DATABASE_URL "\\$OTHER"',
    'true # reads $DATABASE_URL',
    'URL=$(cat .url) && curl "$URL"',
    'export URL=x; curl "$URL"',
    'for f in a b; do cat "$f"; done',
    'cat list | while read -r name size; do echo "$name $size"; done',
    'printf -v out %s x; echo "$out"',
    'set -a; . ./.env; psql "$DATABASE_URL"',
    'source env.sh && psql "$DATABASE_URL"',
    'eval "$(cat env.sh)" && psql "$DATABASE_URL"',
    'psql "${DATABASE_URL:-postgres://localhost}"',
    'echo ${A-x} ${B:=y} ${C:+z}',
    'if [ -n "$DATABASE_URL" ]; then psql "$DATABASE_URL"; fi',
    'echo $? $1 $@ $$ $((1 + 2)) $RANDOM $PWD $UID ${PIPESTATUS[0]} ${!ref}',
    "cat <<'SQL'\n$DATABASE_URL\nSQL",
    "grep -c 'x$' f",
    'grep -c "x$" f && awk \'{print $NF}\' f',
  ])('names nothing for %s', (command) => {
    expect(unset(command)).toEqual([])
  })
})
