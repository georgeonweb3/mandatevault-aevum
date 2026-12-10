#!/usr/bin/env node
// Shanghai-safety check for MandateVault artifacts.
//
// Solc appends a data segment (32-byte constants loaded via CODECOPY)
// after the executable code, so a naive linear scan false-positives
// on Cancun opcode bytes inside that data. This checker instead:
//   1. asserts the artifact was compiled with evmVersion "shanghai"
//      (solc cannot emit Cancun opcodes for a Shanghai target), and
//   2. walks only reachable instructions (CFG from offset 0,
//      following constant jump targets) and fails if a Cancun-only
//      opcode is reachable.
// Usage: node tools/check-shanghai.mjs [outDir]
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const CANCUN_ONLY = { 0x49: "BLOBHASH", 0x4a: "BLOBBASEFEE", 0x5c: "TLOAD", 0x5d: "TSTORE", 0x5e: "MCOPY" };
const TERMINAL = new Set([0x00, 0xf3, 0xfd, 0xfe, 0xff]); // STOP RETURN REVERT INVALID SELFDESTRUCT
const outDir = process.argv[2] ?? "out";

function* artifacts(dir) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) yield* artifacts(p);
    else if (name.endsWith(".json")) yield p;
  }
}

function disassemble(code, end) {
  const ins = new Map(); // offset -> {op, len, pushValue}
  for (let i = 0; i < end;) {
    const op = code[i];
    let len = 1;
    let pushValue = null;
    if (op >= 0x60 && op <= 0x7f) {
      len = 1 + (op - 0x5f);
      pushValue = BigInt("0x" + (code.slice(i + 1, i + len).toString("hex") || "0"));
    } else if (op === 0x5f) {
      pushValue = 0n;
    }
    ins.set(i, { op, len, pushValue });
    i += len;
  }
  return ins;
}

function reachableBad(code) {
  if (code.length === 0) return [];
  const metaLen = code.length >= 2 ? code.readUInt16BE(code.length - 2) + 2 : 0;
  const end = metaLen < code.length ? code.length - metaLen : code.length;
  const ins = disassemble(code, end);
  const offsets = [...ins.keys()];
  const bad = [];
  const seen = new Set();
  const stack = [0];
  // Track the last PUSH value seen along each path for jump targets.
  const lastPush = new Map([[0, null]]);
  while (stack.length) {
    const pc = stack.pop();
    if (seen.has(pc) || !ins.has(pc)) continue;
    seen.add(pc);
    const { op, len, pushValue } = ins.get(pc);
    if (CANCUN_ONLY[op]) bad.push(`${CANCUN_ONLY[op]} reachable at byte ${pc}`);
    const next = pc + len;
    const inherited = pushValue !== null ? pushValue : lastPush.get(pc);
    if (op === 0x56) { // JUMP
      const target = inherited !== null && inherited !== undefined ? Number(inherited) : null;
      if (target !== null && ins.has(target)) { lastPush.set(target, null); stack.push(target); }
    } else if (op === 0x57) { // JUMPI
      const target = inherited !== null && inherited !== undefined ? Number(inherited) : null;
      if (target !== null && ins.has(target)) { lastPush.set(target, null); stack.push(target); }
      if (ins.has(next)) { lastPush.set(next, null); stack.push(next); }
    } else if (!TERMINAL.has(op)) {
      if (ins.has(next)) { lastPush.set(next, inherited); stack.push(next); }
    }
  }
  // Any JUMPDEST not reached via constant targets (e.g. computed
  // jumps) is scanned too, so nothing executable escapes the check.
  for (const off of offsets) {
    if (seen.has(off)) continue;
    const { op } = ins.get(off);
    if (op === 0x5b && CANCUN_ONLY[op]) bad.push(`${CANCUN_ONLY[op]} at jumpdest ${off}`);
  }
  return bad;
}

let checked = 0;
let failed = 0;
for (const file of artifacts(outDir)) {
  const a = JSON.parse(readFileSync(file, "utf8"));
  const source = Object.keys(a.metadata?.settings?.compilationTarget ?? {})[0] ?? "";
  if (!source.includes("contracts/src/")) continue;
  const evm = a.metadata?.settings?.evmVersion;
  if (evm !== "shanghai") {
    failed++;
    console.log(`FAIL ${source}: evmVersion is ${evm}, expected shanghai`);
    continue;
  }
  for (const [kind, hex] of [["runtime", a.deployedBytecode?.object], ["creation", a.bytecode?.object]]) {
    if (!hex || hex === "0x") continue;
    checked++;
    const bad = reachableBad(Buffer.from(hex.replace(/^0x/, ""), "hex"));
    if (bad.length) {
      failed++;
      console.log(`FAIL ${source} ${kind}: ${bad.join(", ")}`);
    }
  }
}
console.log(`${checked} bytecode blobs checked (reachable-code scan + evmVersion pin), ${failed} failed.`);
process.exit(failed ? 1 : 0);
