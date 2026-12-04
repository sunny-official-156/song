#!/bin/bash
cd "$(dirname "$0")"
command -v node >/dev/null || { echo "Chua cai Node.js. Tai tai https://nodejs.org"; read; exit 1; }
(sleep 2; open http://localhost:3000) &
node server.js
