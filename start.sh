#!/bin/sh
# Starts your own private GPU cluster server. Run from anywhere: ./start.sh
cd "$(dirname "$0")" || exit 1
if ! node -e 'process.exit(parseInt(process.versions.node) >= 22 ? 0 : 1)' 2>/dev/null; then
  echo "This needs Node.js 22 or newer. Get it from https://nodejs.org/ and run this again."
  exit 1
fi
npm install --omit=dev --no-audit --no-fund || exit 1
exec npm start
