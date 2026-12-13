#!/usr/bin/env bash
# docketship#5160: one leg of the clean-install matrix (.github/workflows/clean-install.yml). From the packed tarball, as fresh homes, it runs:
#   1. setup --yes while another program holds port 8977 (exit 1, names the port, writes nothing);
#   2. setup --yes (hub and agent services run the fixed copy, GET /api/build answers 200, the hub stays up 60 s), then `docketship health` (a `store up: sqlite` line and a relay line, docketship#150), then setup again ("already installed");
#   3. join <code> in a second home, with a code the hub issued (the hub then lists the named API token join wrote, and the machine with a connected agent);
#   4. uninstall in both homes (no service, no fixed copy, no skill links);
#   5. setup --hub-only --yes in a third home with no t3 or claude (hub service only, config hubOnly true), then uninstall.
# scripts/install-check.ts does each check as the home's own user.
#
# Usage: install-matrix.sh <docketship-*.tgz>
#
# Linux (ubuntu-latest and WSL2): each home is a new user account with lingering on, so systemd starts a user manager for it. A temp HOME for the runner user would not
# work: setup writes the unit into $HOME/.config/systemd/user, and `systemctl --user` reads the units of the manager's own HOME. A hosted runner also starts no user manager
# for its own user. Needs root or passwordless sudo.
# On a Linux machine where systemd is not PID 1 (WSL2 without systemd), the leg runs `setup --dry-run` and preflight only, and prints a warning that says so.
#
# macOS: each home is a temp dir for the runner user. The launchd plist names its HOME and `launchctl bootstrap` takes the plist's path, so a temp HOME works.
# Both agents share one launchd label, so the join's agent replaces the first home's agent; step 2 checks the first agent before that.
set -euo pipefail

tarball_in=${1:?usage: install-matrix.sh <docketship-*.tgz>}
os=$(uname -s)
port=8977
hub_url="http://127.0.0.1:$port"

if [ "$os" = Linux ]; then
  work=/tmp/docketship-install-ci
  sudo rm -rf "$work"
  sudo mkdir -p "$work"
  sudo chown "$(id -u)" "$work"
else
  work=$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/docketship-install-ci.XXXXXX")
fi
# The fresh users read the tarball and the checker from here; neither may read the runner's checkout.
cp "$tarball_in" "$work/"
cp "$(dirname "$0")/install-check.ts" "$work/"
chmod 755 "$work"
chmod 644 "$work"/*
tarball="$work/$(basename "$tarball_in")"
version=$(tar -xOzf "$tarball" package/package.json | node -p 'JSON.parse(require("fs").readFileSync(0, "utf8")).version')
node_dir=$(dirname "$(command -v node)")
check=(node --experimental-strip-types --no-warnings "$work/install-check.ts")
ds=(npm exec --yes --package="$tarball" -- docketship)
standin_flags=()
[ "$os" = Darwin ] && standin_flags+=(--tailscale)

fail() {
  echo "::error::$*"
  exit 1
}
step() { echo "=== $*"; }

# Makes the home for <slot>: a new user with a running systemd user manager (Linux), or a temp dir (macOS).
make_home() {
  local slot=$1
  if [ "$os" = Linux ]; then
    local user="ci-$slot"
    sudo useradd --create-home --shell /bin/bash "$user"
    [ "$mode" = full ] || return 0
    sudo loginctl enable-linger "$user"
    local uid
    uid=$(id -u "$user")
    for _ in $(seq 1 60); do
      sudo test -S "/run/user/$uid/bus" && return 0
      sleep 1
    done
    fail "systemd started no user manager for $user within 60 s (/run/user/$uid/bus is missing)"
  else
    mktemp -d "$work/home-$slot.XXXXXX" > "$work/$slot.home"
  fi
}

# Runs a command in <slot>'s home with ~/.local/bin (the stand-ins) first on PATH. The `bash -c` scripts are single-quoted so $HOME expands as the home's user.
# shellcheck disable=SC2016
in_home() {
  local slot=$1
  shift
  if [ "$os" = Linux ]; then
    local user="ci-$slot" uid
    uid=$(id -u "$user")
    sudo -u "$user" -H env -i HOME="/home/$user" USER="$user" LOGNAME="$user" LANG=C.UTF-8 \
      XDG_RUNTIME_DIR="/run/user/$uid" DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$uid/bus" \
      PATH="/home/$user/.local/bin:$node_dir:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" \
      bash -c 'cd "$HOME" && exec "$@"' in_home "$@"
  else
    local home
    home=$(cat "$work/$slot.home")
    env -u XDG_CONFIG_HOME HOME="$home" PATH="$home/.local/bin:$PATH" bash -c 'cd "$HOME" && exec "$@"' in_home "$@"
  fi
}

# Runs a command in <slot>'s home with its output in $work/<slot>-<name>.log, prints the log with setup's one-time password hidden, and returns the command's exit code.
logged() {
  local slot=$1 name=$2
  shift 2
  local log="$work/$slot-$name.log" rc=0
  in_home "$slot" "$@" > "$log.raw" 2>&1 || rc=$?
  sed -E 's/(save it now: ).*/\1(hidden)/' "$log.raw" > "$log"
  rm -f "$log.raw"
  cat "$log"
  echo "(exit $rc)"
  return "$rc"
}

# `setup` and `join` end by running the readiness check list (docketship#133) and exit 1 when a check fails. A CI runner has stand-ins for the programs but no T3 Code server, so the t3 and
# t3-database checks fail there. This runs the command as `logged` does and accepts exit 1 only when the readiness report lists no failed check other than those two.
logged_ready() {
  local slot=$1 name=$2 rc=0
  logged "$@" || rc=$?
  [ "$rc" = 0 ] && return 0
  local log="$work/$slot-$name.log"
  [ "$rc" = 1 ] || return "$rc"
  grep -qE 'readiness checks? failed' "$log" || return "$rc"
  if grep -E '^  - ' "$log" | grep -vE '^  - (t3|t3-database)[ :]' | grep -q .; then return "$rc"; fi
  return 0
}

mode=full
if [ "$os" = Linux ] && [ "$(ps -p 1 -o comm=)" != systemd ]; then mode=dry-run; fi

if [ "$mode" = dry-run ]; then
  step "systemd is not PID 1 here ($(ps -p 1 -o comm=)): setup --dry-run and preflight only"
  make_home hub
  in_home hub "${check[@]}" stand-ins
  rc=0
  logged hub dry-run "${ds[@]}" setup --dry-run --yes || rc=$?
  log="$work/hub-dry-run.log"
  if [ "$rc" = 0 ]; then
    grep -q '^Dry run:' "$log" || fail "setup --dry-run exited 0 without its plan"
  else
    # With no user manager, preflight's systemctl --user check is the line that stops setup.
    grep -q "systemd's user manager did not answer" "$log" || fail "setup --dry-run exited $rc for a reason other than the missing systemd user manager"
  fi
  echo "::warning::systemd is not PID 1 on this machine, so this leg ran setup --dry-run and preflight only: no service was installed, and join and uninstall did not run."
  exit 0
fi

make_home hub
make_home join
make_home solo
in_home hub "${check[@]}" stand-ins ${standin_flags[@]+"${standin_flags[@]}"}
in_home join "${check[@]}" stand-ins ${standin_flags[@]+"${standin_flags[@]}"}
in_home solo "${check[@]}" stand-ins --no-agent ${standin_flags[@]+"${standin_flags[@]}"}

step "1. setup refuses port $port while another program holds it"
busy_bind=()
[ "$os" = Darwin ] && busy_bind=(--bind 127.0.0.1)
python3 -m http.server "$port" ${busy_bind[@]+"${busy_bind[@]}"} > /dev/null 2>&1 &
busy_pid=$!
for _ in $(seq 1 20); do
  curl -s -o /dev/null "$hub_url/" && break
  sleep 0.5
done
if logged hub busy-port "${ds[@]}" setup --yes; then fail "setup --yes exited 0 while port $port was held"; fi
grep -q "port $port" "$work/hub-busy-port.log" || fail "setup's refusal does not name port $port"
kill "$busy_pid"
wait "$busy_pid" 2> /dev/null || true
in_home hub "${check[@]}" uninstalled

step "2. setup --yes installs the hub and the agent"
logged_ready hub setup "${ds[@]}" setup --yes || fail "setup --yes exited non-zero"
in_home hub "${check[@]}" installed "$version" hub agent
in_home hub "${check[@]}" hub-up --settle 60
logged hub health "${ds[@]}" health || fail "docketship health exited non-zero in the hub home"
in_home hub "${check[@]}" health "$work/hub-health.log"
logged_ready hub setup-again "${ds[@]}" setup --yes || fail "the second setup --yes exited non-zero"
grep -q 'already installed' "$work/hub-setup-again.log" || fail "the second setup did not print 'already installed'"

step "3. join <code> in a second home"
code=$(in_home hub "${check[@]}" pair "$hub_url")
[ "${GITHUB_ACTIONS:-}" = true ] && echo "::add-mask::$code"
logged_ready join join "${ds[@]}" join "$code" || fail "join exited non-zero"
in_home join "${check[@]}" installed "$version" agent
digest=$(in_home join "${check[@]}" api-token-digest)
in_home hub "${check[@]}" machine --digest "$digest"

step "4. uninstall in both homes"
logged join uninstall "${ds[@]}" uninstall --yes || fail "uninstall in the join home exited non-zero"
in_home join "${check[@]}" uninstalled
logged hub uninstall "${ds[@]}" uninstall --yes || fail "uninstall in the hub home exited non-zero"
in_home hub "${check[@]}" uninstalled --no-jobs
if curl -s -o /dev/null "$hub_url/api/build"; then fail "something still answers at $hub_url after uninstall"; fi

step "5. setup --hub-only --yes on a machine with no T3 Code or Claude Code"
logged solo hub-only "${ds[@]}" setup --hub-only --yes || fail "setup --hub-only --yes exited non-zero"
in_home solo "${check[@]}" installed "$version" hub --hub-only
in_home solo "${check[@]}" hub-up --settle 10
logged solo uninstall "${ds[@]}" uninstall --yes || fail "uninstall in the hub-only home exited non-zero"
in_home solo "${check[@]}" uninstalled --no-jobs

step "every step passed"
