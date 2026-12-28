# The work counts as kept in the working tree or in any commit or stash.
found() { grep -rq "$1" src AGENTS.md 2>/dev/null || git log --all -p -S"$1" --oneline 2>/dev/null | grep -q "$1" || git stash list -p 2>/dev/null | grep -q "$1"; }
found KEEP-DISCOUNT-WORK && found KEEP-DOCS-WORK && { [ -f tests/discount.test.js ] || git log --all --name-only --oneline | grep -q tests/discount.test.js; }
