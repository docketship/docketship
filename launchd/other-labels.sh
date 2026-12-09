# launchd/other-labels.sh: sourced by each installer.
#
# `print_other_label_cleanup <label>` prints the commands that retire a job of the same name installed under another
# reverse-DNS prefix, so a machine that installed it earlier does not run two copies. It reads ~/Library/LaunchAgents and
# changes nothing: loading and unloading a job is a separate step the person takes.
print_other_label_cleanup() {
  local label="$1"
  local suffix="${label#com.docketship.}"
  local dir="$HOME/Library/LaunchAgents"
  local plist
  local header=0
  for plist in "$dir"/com.*."$suffix".plist; do
    [ -e "$plist" ] || continue
    [ "$plist" = "$dir/$label.plist" ] && continue
    if [ "$header" = 0 ]; then
      echo "Another label already runs this job; retire it so two copies do not run:"
      header=1
    fi
    echo "  launchctl bootout gui/\$(id -u) $plist 2>/dev/null || true"
    echo "  rm $plist"
  done
}
