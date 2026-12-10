#!/usr/bin/env bash
# Live sequence: fund deployer -> deploy -> wire console -> live eval.
# Run when RPC https://rpc-test.qday.info answers. Allocation arg = tUSD8
# the deployer will hold (default 1.25 from the NamedPay route).
set -euo pipefail
cd "$(dirname "$0")/.."
export PATH="$HOME/.foundry/bin:$PATH"
ALLOC="${1:-1.25}"

echo "== 1. Fund deployer (NamedPay route) =="
node tools/fund-via-namedpay.mjs --send

echo "== 2. Deploy MandateVault + PayeeRegistry =="
node tools/deploy.mjs
cat deployments/aevum.json

echo "== 3. Wire console =="
cp deployments/aevum.json web/deployment.json
cp deployments/aevum.json web/dist/deployment.json

echo "== 4. Live 12-attack eval (allocation $ALLOC) =="
OUT_DIR=eval/live node eval/run-eval.mjs "$ALLOC"

echo "== 5. Publish eval data to console =="
cp eval/live/results.json web/eval-results.json
cp eval/live/results.json web/dist/eval-results.json

echo "== Done. Next: README live slots, commit, parent creates repo + hosts web/dist =="
