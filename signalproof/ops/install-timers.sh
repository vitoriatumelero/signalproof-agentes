#!/usr/bin/env bash
# Installs systemd --user timers that run the SignalProof agents, the closer and
# the scoreboard export on a schedule. Re-run to change the schedule.
#
#   ops/install-timers.sh             install / update and start
#   ops/install-timers.sh --uninstall stop and remove
#
# Schedules (systemd OnCalendar syntax) can be overridden:
#   TVL_EVERY="*-*-* 00/2:00:00" NEWS_EVERY="*-*-* 00/12:15:00" CLOSE_EVERY="*:0/5" ops/install-timers.sh
#
# Defaults fit a 1,000-credit Firecrawl plan for about two days: one TVL run
# costs ~10 credits, one news run ~85. Closing positions uses no Firecrawl credits.
#
# After each export, ops/publish-if-changed.sh redeploys public/ to Vercel when
# the scoreboard changed (only if public/ is linked with `vercel link`).
# Set PUBLISH=0 to install without it.
# Logs: journalctl --user -u 'signalproof-*' -f
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
UNITS=(signalproof-tvl signalproof-news signalproof-close)

if [[ "${1:-}" == "--uninstall" ]]; then
  for u in "${UNITS[@]}"; do
    systemctl --user disable --now "$u.timer" 2>/dev/null || true
    rm -f "$UNIT_DIR/$u.service" "$UNIT_DIR/$u.timer"
  done
  systemctl --user daemon-reload
  echo "SignalProof timers removed."
  exit 0
fi

NPM="$(command -v npm)" || { echo "npm not found in PATH" >&2; exit 1; }
FLOCK="$(command -v flock)" || { echo "flock not found (util-linux)" >&2; exit 1; }
NODE_DIR="$(dirname "$(command -v node)")"
[[ -f "$ROOT/apps/worker/.env" ]] || { echo "Missing $ROOT/apps/worker/.env" >&2; exit 1; }

TVL_EVERY="${TVL_EVERY:-*-*-* 00/2:00:00}"
NEWS_EVERY="${NEWS_EVERY:-*-*-* 00/12:15:00}"
CLOSE_EVERY="${CLOSE_EVERY:-*:0/5}"
EXPORT="$FLOCK /tmp/signalproof-export.lock $NPM run export"
PUBLISH="${PUBLISH:-1}"
PUBLISH_CMD="$FLOCK /tmp/signalproof-publish.lock $ROOT/ops/publish-if-changed.sh"

mkdir -p "$UNIT_DIR"

write_service() { # name, description, agent env ("" for none), command
  cat > "$UNIT_DIR/$1.service" <<EOF
[Unit]
Description=$2
After=network-online.target

[Service]
Type=oneshot
WorkingDirectory=$ROOT
Environment=PATH=$NODE_DIR:/usr/local/bin:/usr/bin:/bin
${3:+Environment=AGENT=$3}
ExecStart=$4
ExecStartPost=$EXPORT
$([[ "$PUBLISH" == "1" ]] && echo "ExecStartPost=$PUBLISH_CMD")
TimeoutStartSec=25min
EOF
}

write_timer() { # name, description, OnCalendar
  cat > "$UNIT_DIR/$1.timer" <<EOF
[Unit]
Description=$2

[Timer]
OnCalendar=$3
Persistent=true
RandomizedDelaySec=30

[Install]
WantedBy=timers.target
EOF
}

write_service signalproof-tvl   "SignalProof TVL Momentum Agent"  tvl  "$NPM run agents"
write_service signalproof-news  "SignalProof News Sentiment Agent" news "$NPM run agents"
write_service signalproof-close "SignalProof closer (permissionless)" "" "$NPM run close"
write_timer signalproof-tvl   "Run the SignalProof TVL agent"  "$TVL_EVERY"
write_timer signalproof-news  "Run the SignalProof news agent" "$NEWS_EVERY"
write_timer signalproof-close "Close due SignalProof positions" "$CLOSE_EVERY"

systemctl --user daemon-reload
for u in "${UNITS[@]}"; do systemctl --user enable --now "$u.timer" >/dev/null; done
systemctl --user list-timers 'signalproof-*' --no-pager

if [[ "$(loginctl show-user "$USER" -p Linger --value 2>/dev/null)" != "yes" ]]; then
  echo
  echo "Note: timers stop when you log out. To keep them running: loginctl enable-linger $USER"
fi
