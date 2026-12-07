#!/usr/bin/env bash
# StockRules M4: publish the demo site after finalize-testnet.js passes.
#  1. Force-adds the generated testnet frontend/config.js + abi.js (they are
#     gitignored for local runs) and commits them to main.
#  2. Syncs frontend/ into the gh-pages branch under /demo/ and pushes, so
#     the live demo is at https://pandichang.github.io/stock-rules/demo/
# Run from the repo root. Requires the gh-pages worktree at /tmp/sr-pages
# (recreate with: git worktree add -b gh-pages /tmp/sr-pages).
set -euo pipefail
cd "$(dirname "$0")/.."

grep -q "chainId: 84532" frontend/config.js || {
  echo "REFUSING: frontend/config.js is not a Base Sepolia config. Run node scripts/finalize-testnet.js first."
  exit 2
}

git add -f frontend/config.js frontend/abi.js
if git commit -m "Base Sepolia testnet deployment config (M4)" 2>/dev/null; then
  git push origin main
else
  echo "config already committed, continuing"
fi

WT=/tmp/sr-pages
if [ ! -d "$WT" ]; then
  git worktree add "$WT" gh-pages 2>/dev/null || git worktree add -b gh-pages "$WT"
fi
cd "$WT" && git pull -q origin gh-pages || true
mkdir -p demo
cp -r ~/workspace/bounty/base-stocks/repo/frontend/. demo/
git add -A
git commit -m "Publish StockRules demo site (Base Sepolia testnet)" || echo "demo already up to date"
git push origin gh-pages
echo "Demo live at: https://pandichang.github.io/stock-rules/demo/"
