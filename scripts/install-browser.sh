#!/bin/sh
# One-time setup for scripts/responsive-browser.js: a real Chromium from npm.
# The packages are not in package.json on purpose - a 74 MB binary is not a
# dependency of the app, and it is only needed to check the layout.
set -e
cd "$(dirname "$0")/.."
npm install --no-save puppeteer-core @sparticuz/chromium
echo "browser ready - run: npm run test:responsive"
