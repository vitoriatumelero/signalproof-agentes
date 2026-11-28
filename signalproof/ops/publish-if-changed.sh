#!/usr/bin/env bash
# Redeploys public/ to Vercel production only when the scoreboard changed since
# the last successful publish (ignoring its generatedAt timestamp) or evidence
# files were added. Run after `npm run export`. Does nothing if public/ is not
# linked to a Vercel project (no public/.vercel/project.json).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PUBLIC="$ROOT/public"
STATE_DIR="${XDG_STATE_HOME:-$HOME/.local/state}/signalproof"
STATE="$STATE_DIR/last-published.sha256"
VERCEL_VERSION="${VERCEL_VERSION:-68.0.0}"

if [[ ! -f "$PUBLIC/.vercel/project.json" ]]; then
  echo "[publish] public/ is not linked to Vercel; skipping"
  exit 0
fi
[[ -f "$PUBLIC/data/scoreboard.json" ]] || { echo "[publish] no scoreboard.json; run npm run export" >&2; exit 1; }

current="$( { jq -S 'del(.generatedAt)' "$PUBLIC/data/scoreboard.json"; find "$PUBLIC/evidence" -type f -name '*.json' -printf '%f\n' 2>/dev/null | sort; } | sha256sum | cut -d' ' -f1)"
previous="$(cat "$STATE" 2>/dev/null || true)"

if [[ "$current" == "$previous" ]]; then
  echo "[publish] scoreboard unchanged; no deploy"
  exit 0
fi

echo "[publish] scoreboard changed; deploying to Vercel production"
cd "$PUBLIC"
npx -y "vercel@$VERCEL_VERSION" deploy --prod --yes >/dev/null
mkdir -p "$STATE_DIR"
printf '%s\n' "$current" > "$STATE"
echo "[publish] deployed"
