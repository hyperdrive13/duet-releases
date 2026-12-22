#!/usr/bin/env bash
set -e
cd "$(dirname "$0")"
( sleep 1.2; (xdg-open http://127.0.0.1:4173 || open http://127.0.0.1:4173) >/dev/null 2>&1 & ) &
exec node server/index.js
