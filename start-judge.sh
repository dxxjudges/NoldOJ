#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
if [ ! -d node_modules ]; then
  echo "Installing dependencies..."
  npm install --production
fi
if [ ! -f config.txt ]; then
  cp config.example.txt config.txt
  echo "Please edit config.txt and set OJ_BACKEND_URL and JUDGE_WORKER_TOKEN, then re-run this script."
  exit 1
fi
exec node worker.js
