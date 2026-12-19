#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/backend"
if [ ! -d node_modules ]; then
  npm ci --production
fi
export API_ONLY="${API_ONLY:-true}"
export REMOTE_JUDGE_ENABLED="${REMOTE_JUDGE_ENABLED:-true}"
exec node src/server.js
