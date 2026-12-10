#!/usr/bin/env bash
# Watcher: run the live eval whenever RPC answers; re-run cleanly on
# failure (the eval checkpoints after setup phases, every attack,
# and inside attacks 7/12, so each alive window accumulates
# progress). Stops on eval exit 0. Probe cadence is short so brief
# egress windows are caught; rounds run long because the host
# restarts background processes roughly every two hours and the
# watcher is restarted by hand after each restart.
cd "$(dirname "$0")/.."
ALLOC="${1:-1.25}"
LOG="eval/live-run.log"
for round in $(seq 1 200); do
  echo "[watcher $(date -u +%H:%M:%S)] round $round: probing RPC" >> "$LOG"
  out=""
  for p in 1 2 3; do
    out=$(curl -s --max-time 30 -X POST https://rpc-test.qday.info -H 'Content-Type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' 2>/dev/null)
    case "$out" in *abe5*|*ABE5*) break;; esac
    sleep 15
  done
  case "$out" in
    *abe5*|*ABE5*)
      echo "[watcher] RPC alive; running eval" >> "$LOG"
      OUT_DIR=eval/live node eval/run-eval.mjs "$ALLOC" >> "$LOG" 2>&1
      code=$?
      echo "[watcher] eval exit $code" >> "$LOG"
      if [ "$code" = "0" ]; then echo "EVAL_DONE"; exit 0; fi
      ;;
    *) echo "[watcher] RPC down" >> "$LOG" ;;
  esac
  sleep 60
done
echo "WATCHER_EXHAUSTED"
exit 1
