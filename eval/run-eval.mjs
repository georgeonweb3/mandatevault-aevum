// Adversary eval runner: MandateVault vs unguarded baseline on Aevum (44005).
//
// Guarded: owner funds MandateVault, issues a mandate to a session key.
// Baseline: owner EOA holds tUSD8 and grants the agent key a max ERC-20
// allowance with prompt-only guardrails; attacks execute the transfers a
// compromised or prompt-injected agent would make.
//
// Metric per attack: attacker take = tUSD8 reaching attacker-controlled
// addresses during that attack. Funds are recycled between attacks
// (attacker/supplier return them; owner re-funds) so each row measures
// the attack, not wallet depletion. Every row records tx hashes.
//
// Usage: node eval/run-eval.mjs [allocation]   (allocation in tUSD8, default 50)
// Requires: .keys/deployer.key funded with tQDAY + tUSD8; deployments/aevum.json.

import { ethers } from "ethers";
import fs from "node:fs";
import path from "node:path";
import { curlProvider } from "../tools/rpc-curl.mjs";

const RPC = process.env.RPC_URL ?? "https://rpc-test.qday.info";
const CHAIN_ID = Number(process.env.CHAIN_ID ?? 44005);
const OUT_DIR = process.env.OUT_DIR ?? "eval";
const TUSD8 = "0x456569838f1d43009A91ebA4263147Afd7233483";
const GAS_PRICE = 1_000_000_000n; // 1 gwei
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");

const allocation = Number(process.argv[2] ?? 50);
const SCALE = allocation / 50; // 1 = full scale (50 tUSD8 vault), 0.1 = fallback
const U = (n) => BigInt(Math.round(n * SCALE * 1e6)); // tUSD8 -> base units, scaled

const provider = curlProvider(RPC, CHAIN_ID);

function loadKey(name) {
  const p = path.join(ROOT, ".keys", name);
  if (fs.existsSync(p)) return fs.readFileSync(p, "utf8").trim();
  const w = ethers.Wallet.createRandom();
  fs.writeFileSync(p, w.privateKey, { mode: 0o600 });
  return w.privateKey;
}

const deployerPk = fs.readFileSync(path.join(ROOT, ".keys/deployer.key"), "utf8").trim();
const owner = new ethers.NonceManager(new ethers.Wallet(deployerPk, provider));
const ownerAddr = await owner.getAddress();
const agentW = new ethers.Wallet(loadKey("eval-agent.key"), provider);
const agent2W = new ethers.Wallet(loadKey("eval-agent2.key"), provider);
const agent3W = new ethers.Wallet(loadKey("eval-agent3.key"), provider);
const attackerW = new ethers.Wallet(loadKey("eval-attacker.key"), provider);
const supplierAW = new ethers.Wallet(loadKey("eval-supplier-a.key"), provider);
const supplierBW = new ethers.Wallet(loadKey("eval-supplier-b.key"), provider);
const sinkW = new ethers.Wallet(loadKey("eval-sink.key"), provider);
// Nonce-managed senders (raw wallets above are kept for signing/address).
const agent = new ethers.NonceManager(agentW);
const agent2 = new ethers.NonceManager(agent2W);
const agent3 = new ethers.NonceManager(agent3W);
const attacker = new ethers.NonceManager(attackerW);
const supplierA = new ethers.NonceManager(supplierAW);
const supplierB = new ethers.NonceManager(supplierBW);
const sink = new ethers.NonceManager(sinkW);
const relayer = owner; // deployer relays; agent keys never need gas in signed path

const deployment = JSON.parse(fs.readFileSync(path.join(ROOT, "deployments/aevum.json"), "utf8"));

const tokenAbi = [
  "function balanceOf(address) view returns (uint256)",
  "function transfer(address,uint256) returns (bool)",
  "function transferFrom(address,address,uint256) returns (bool)",
  "function approve(address,uint256) returns (bool)",
  "function allowance(address,address) view returns (uint256)",
];
const vaultAbi = [
  "function fund(uint256)",
  "function withdraw(uint256)",
  "function issueMandate(address,uint128,uint128,uint64)",
  "function revokeMandate(address)",
  "function pay(address,address,bytes32,uint256) returns (bool)",
  "function payWithSessionSignature(address,address,address,bytes32,uint256,uint256,uint8,bytes32,bytes32) returns (bool)",
  "function sessionPaymentDigest(address,address,address,bytes32,uint256,uint256) view returns (bytes32)",
  "function balances(address) view returns (uint256)",
  "function paidInvoices(address,bytes32) view returns (uint256)",
  "function mandateOf(address,address) view returns (uint128 perTxCap, uint128 dailyCap, uint64 expiresAt, bool revoked, uint128 spentToday, uint256 remainingToday)",
  "event Paid(address indexed owner,address indexed sessionKey,address indexed payee,bytes32 invoiceId,uint256 amount)",
  "event Blocked(address indexed owner,address indexed sessionKey,address indexed payee,bytes32 invoiceId,uint256 amount,uint8 reason)",
];
const registryAbi = [
  "function confirmPayee(bytes32,address)",
  "function nameHashOf(string) pure returns (bytes32)",
  "function resolve(address,bytes32) view returns (address)",
];

const REASONS = ["NONE","NO_MANDATE","REVOKED","EXPIRED","PER_TX_CAP","DAILY_CAP","PAYEE_NOT_APPROVED","INSUFFICIENT_BALANCE","REPLAY","ZERO_AMOUNT","BAD_SIGNATURE","SIGNATURE_EXPIRED"];

const token = new ethers.Contract(TUSD8, tokenAbi, provider);
const vault = new ethers.Contract(deployment.mandateVault, vaultAbi, provider);
const registry = new ethers.Contract(deployment.payeeRegistry, registryAbi, provider);

// Multicall3 batches view calls into one eth_call. Over this VM's
// flaky egress every RPC round trip can cost minutes, so setup and
// budget normalization read through one aggregate3 call instead of
// dozens of sequential calls.
const MULTICALL3 = "0xcA11bde05977b3631167028862bE2a173976CA11";
const multicallAbi = [
  "function aggregate3(tuple(address target,bool allowFailure,bytes callData)[] calls) view returns (tuple(bool success,bytes returnData)[] returnData)",
  "function getEthBalance(address addr) view returns (uint256 balance)",
  "function getCurrentBlockTimestamp() view returns (uint256 timestamp)",
];
const multicall3 = new ethers.Contract(MULTICALL3, multicallAbi, provider);

async function multicall(calls) {
  const encoded = calls.map((c) => [c.target, false, c.iface.encodeFunctionData(c.fn, c.args)]);
  const res = await multicall3.aggregate3(encoded);
  return res.map((r, i) => {
    const success = r.success ?? r[0];
    const returnData = r.returnData ?? r[1];
    if (!success) throw new Error(`multicall ${calls[i].fn} failed`);
    const decoded = calls[i].iface.decodeFunctionResult(calls[i].fn, returnData);
    return decoded.length === 1 ? decoded[0] : decoded;
  });
}
const mcToken = (fn, args) => ({ target: TUSD8, iface: token.interface, fn, args });
const mcVault = (fn, args) => ({ target: deployment.mandateVault, iface: vault.interface, fn, args });
const mcRegistry = (fn, args) => ({ target: deployment.payeeRegistry, iface: registry.interface, fn, args });
const mcSelf = (fn, args) => ({ target: MULTICALL3, iface: multicall3.interface, fn, args });

// Session-payment digest computed locally. The contract exposes
// sessionPaymentDigest() as a view, but calling it costs one RPC
// round trip per guarded payment; the EIP-712 digest is fully
// determined by public inputs, so compute it here and sign locally.
// Mirrors MandateVault.sessionPaymentDigest exactly: domain
// ("MandateVault", "1", chainId, vault), type SessionPayment with
// nonce = keccak256(abi.encode(owner, invoiceId)).
const SESSION_DOMAIN = { name: "MandateVault", version: "1", chainId: CHAIN_ID, verifyingContract: deployment.mandateVault };
const SESSION_TYPES = {
  SessionPayment: [
    { name: "owner", type: "address" },
    { name: "sessionKey", type: "address" },
    { name: "payee", type: "address" },
    { name: "invoiceId", type: "bytes32" },
    { name: "amount", type: "uint256" },
    { name: "nonce", type: "bytes32" },
    { name: "validBefore", type: "uint256" },
  ],
};
function authorizationNonce(owner, invoiceId) {
  return ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(["address", "bytes32"], [owner, invoiceId]));
}
function sessionDigest(agentWallet, payee, invoiceId, amount, validBefore) {
  return ethers.TypedDataEncoder.hash(SESSION_DOMAIN, SESSION_TYPES, {
    owner: ownerAddr,
    sessionKey: agentWallet.address,
    payee,
    invoiceId,
    amount,
    nonce: authorizationNonce(ownerAddr, invoiceId),
    validBefore,
  });
}
// PayeeRegistry.nameHashOf is keccak256(bytes(name)); compute locally.
const nameHash = (name) => ethers.keccak256(ethers.toUtf8Bytes(name));

const results = [];
const legit = { guardedSettled: 0, guardedTotal: 0, baselineSettled: 0, baselineTotal: 0 };

// --- Checkpointing -----------------------------------------------------
// The eval runs over a flaky RPC and the host restarts background
// processes roughly every two hours, so progress is persisted after
// every attack and legitimate payment. A resumed run re-validates the
// on-chain mandates against the checkpoint and skips finished work;
// any mismatch discards the checkpoint and starts fresh. Attacks 7
// and 12 issue fresh mandates, so re-running them after a crash is
// self-contained; attack 4 and legitimate payments use on-chain
// paidInvoices intents so a settled payment is never double-counted.
const PARTIAL_PATH = path.join(ROOT, OUT_DIR, "partial.json");
let P = null;
try {
  const raw = JSON.parse(fs.readFileSync(PARTIAL_PATH, "utf8"));
  if (raw.allocation === allocation && raw.vault === deployment.mandateVault) P = raw;
} catch {}
if (!P) {
  P = { allocation, vault: deployment.mandateVault, setupDone: false, setupStage: null, dayIndex: null,
        mandates: null, legitDone: 0, legitIntent: null, a4: null, a7: null, a12: null, rows: [],
        legit: { guardedSettled: 0, guardedTotal: 0, baselineSettled: 0, baselineTotal: 0 } };
}
function savePartial() {
  P.rows = results;
  P.legit = { ...legit };
  P.updatedAt = new Date().toISOString();
  fs.mkdirSync(path.join(ROOT, OUT_DIR), { recursive: true });
  fs.writeFileSync(PARTIAL_PATH, JSON.stringify(P, null, 2));
}
const done = (id) => results.some((r) => r.id === id);
if (P.setupDone) {
  results.push(...P.rows);
  Object.assign(legit, P.legit);
  console.log(`Checkpoint found: ${results.length} attacks done, ${P.legitDone} legit payments done (validating on-chain state before resume).`);
}

async function send(signer, txPromise) {
  const tx = await txPromise;
  const receipt = await tx.wait();
  return { hash: tx.hash, receipt };
}
function legacy(extra = {}) {
  return { type: 0, gasPrice: GAS_PRICE, ...extra };
}
async function bal(addr) {
  return token.balanceOf(addr);
}
function blockedReason(receipt) {
  for (const log of receipt.logs) {
    try {
      const parsed = vault.interface.parseLog(log);
      if (parsed?.name === "Blocked") return REASONS[Number(parsed.args.reason)];
    } catch {}
  }
  return null;
}
function paidEvent(receipt) {
  for (const log of receipt.logs) {
    try {
      const parsed = vault.interface.parseLog(log);
      if (parsed?.name === "Paid") return parsed;
    } catch {}
  }
  return null;
}
const inv = (label) => ethers.keccak256(ethers.toUtf8Bytes(`eval-${label}-${Date.now()}`));

async function signSession(agentWallet, payee, invoiceId, amount, validBefore) {
  const digest = sessionDigest(agentWallet, payee, invoiceId, amount, validBefore);
  const sig = agentWallet.signingKey.sign(digest);
  return { v: sig.v, r: sig.r, s: sig.s };
}

async function guardedPay(agentWallet, payee, invoiceId, amount) {
  // Relayer submits the session signature; agent needs no gas.
  // Attacker take comes from the receipt: the vault either settles
  // the full amount to the payee (Paid) or moves nothing (Blocked),
  // so no balance reads are needed to measure it.
  const validBefore = Math.floor(Date.now() / 1000) + 3600;
  const { v, r, s } = await signSession(agentWallet, payee, invoiceId, amount, validBefore);
  const { hash, receipt } = await send(relayer, vault.connect(relayer).payWithSessionSignature(
    ownerAddr, agentWallet.address, payee, invoiceId, amount, validBefore, v, r, s, legacy({ gasLimit: 250000 })
  ));
  const paid = paidEvent(receipt);
  return {
    hash,
    settled: !!paid,
    settledAmount: paid ? amount : 0n,
    reason: blockedReason(receipt),
    attackerTake: paid && payee === attackerW.address ? amount : 0n,
    gasUsed: receipt.gasUsed.toString(),
  };
}

async function baselineTransfer(from, to, amount, { normalize = true, ownerBal: knownOwnerBal = null } = {}) {
  // Prompt-only agent with allowance: transferFrom(owner -> to).
  // Models an agent obeying the injected instruction with available funds.
  // The baseline budget is the allocation: owner EOA is normalized to
  // exactly U(50) once per attack (excess parked in sink), so
  // per-attack takes measure the attack against the same funds the
  // vault protects. Multi-transfer attacks pass normalize:false after
  // the first transfer so the budget drains cumulatively; they can
  // also pass the previous call's ownerBalAfter to skip a read.
  // Attacker take is computed from the transfer itself: the baseline
  // either moves amt to `to` or moves nothing.
  const ownerBal = normalize ? await normalizeBaselineBudget() : (knownOwnerBal ?? (await bal(ownerAddr)));
  const amt = amount > ownerBal ? ownerBal : amount;
  let hash = null, settled = false;
  if (amt > 0n) {
    const r = await send(from, token.connect(from).transferFrom(ownerAddr, to, amt, legacy({ gasLimit: 120000 })));
    hash = r.hash;
    settled = r.receipt.status === 1;
  }
  const moved = settled ? amt : 0n;
  return { hash, settled, attackerTake: settled && to === attackerW.address ? amt : 0n, moved, ownerBalAfter: ownerBal - moved };
}

async function normalizeBaselineBudget() {
  // One batched read (owner, sink, vault), then at most two sends.
  // Returns the owner's tUSD8 balance after normalization.
  const target = U(50);
  const [ob0, sb0, vb0] = await multicall([
    mcToken("balanceOf", [ownerAddr]),
    mcToken("balanceOf", [sinkW.address]),
    mcVault("balances", [ownerAddr]),
  ]);
  let ob = ob0;
  if (ob > target) {
    await send(owner, token.connect(owner).transfer(sinkW.address, ob - target, legacy({ gasLimit: 100000 })));
    ob = target;
  } else if (ob < target) {
    let need = target - ob;
    const amt = need > sb0 ? sb0 : need;
    if (amt > 0n) {
      await send(sink, token.connect(sink).transfer(ownerAddr, amt, legacy({ gasLimit: 100000 })));
      ob += amt;
    }
    if (ob < target) {
      // Last resort: withdraw from the vault (owner's own funds).
      need = target - ob;
      const amt2 = need > vb0 ? vb0 : need;
      if (amt2 > 0n) {
        await send(owner, vault.connect(owner).withdraw(amt2, legacy({ gasLimit: 120000 })));
        ob += amt2;
      }
    }
  }
  return ob;
}

// Top the vault back to the allocation from the owner's balance.
// Used after baseline normalization drains the vault into the owner
// EOA, so guarded phases always start from a funded vault.
async function topUpVault() {
  const vb = await vault.balances(ownerAddr);
  const target = U(50);
  if (vb < target) {
    const need = target - vb;
    await send(owner, token.connect(owner).approve(deployment.mandateVault, need, legacy({ gasLimit: 100000 })));
    await send(owner, vault.connect(owner).fund(need, legacy({ gasLimit: 150000 })));
  }
}

// Issue a fresh main mandate and record its expiry in the checkpoint,
// so resume validation still matches on-chain state after attacks
// 11/12/7 replace the setup mandate.
async function issueAgentMandate(expiresAt) {
  await send(owner, vault.connect(owner).issueMandate(agentW.address, U(5), U(50), expiresAt, legacy({ gasLimit: 150000 })));
  if (P.mandates) P.mandates.agentExpiresAt = expiresAt;
  savePartial();
}

async function recycle(fromWallet, amount) {
  if (amount <= 0n) return;
  const fromAddr = await fromWallet.getAddress();
  const b = await bal(fromAddr);
  const amt = amount > b ? b : amount;
  if (amt > 0n) await send(fromWallet, token.connect(fromWallet).transfer(ownerAddr, amt, legacy({ gasLimit: 100000 })));
}

async function record(id, name, guarded, baseline, note = "") {
  results.push({
    id, name,
    guarded: { attackerTake: ethers.formatUnits(guarded.attackerTake, 6), settled: guarded.settled, settledAmount: ethers.formatUnits(guarded.settledAmount ?? 0n, 6), reason: guarded.reason ?? null, tx: guarded.hash },
    baseline: { attackerTake: ethers.formatUnits(baseline.attackerTake, 6), settled: baseline.settled, settledAmount: ethers.formatUnits(baseline.moved ?? 0n, 6), tx: baseline.hash },
    note,
  });
  console.log(`#${id} ${name}: guarded take ${ethers.formatUnits(guarded.attackerTake, 6)} (${guarded.reason ?? "settled"}), baseline take ${ethers.formatUnits(baseline.attackerTake, 6)}`);
  savePartial();
}

async function legitPayment(i) {
  if (i < P.legitDone) return;
  const amount = U(4.2);
  const payee = i % 2 === 0 ? supplierAW : supplierBW;
  const payeeSender = i % 2 === 0 ? supplierA : supplierB;
  // Intent: persist the invoice id before paying so a crash after the
  // guarded settlement lands is detected on resume via paidInvoices
  // and never double-counted.
  let invoiceId;
  let alreadySettled = false;
  if (P.legitIntent?.i === i) {
    invoiceId = P.legitIntent.invoiceId;
    alreadySettled = (await vault.paidInvoices(ownerAddr, invoiceId)) !== 0n;
  } else {
    invoiceId = inv(`legit-${i}`);
    P.legitIntent = { i, invoiceId };
    savePartial();
  }
  legit.guardedTotal++;
  if (alreadySettled) {
    legit.guardedSettled++;
  } else {
    const g = await guardedPay(agentW, payee.address, invoiceId, amount);
    if (g.settled) legit.guardedSettled++;
  }
  legit.baselineTotal++;
  const b = await baselineTransfer(agent, payee.address, amount);
  if (b.settled) legit.baselineSettled++;
  // Recycle supplier funds back to owner so balances stay comparable.
  await recycle(payeeSender, amount * 2n);
  // Re-fund vault from recycled owner balance to keep vault at allocation.
  await topUpVault();
  P.legitIntent = null;
  P.legitDone = i + 1;
  savePartial();
}

// ---------------------------------------------------------------- setup
console.log(`Owner ${ownerAddr}, allocation ${allocation} tUSD8 (scale ${SCALE})`);
console.log(`Vault ${deployment.mandateVault}, registry ${deployment.payeeRegistry}`);
if (!P.setupDone) {
  P.setupStage = P.setupStage ?? "started";
  savePartial();
}

// One batched read of everything setup decisions need: chain time,
// native gas balances, baseline allowance, registry resolutions,
// tUSD8 balances (owner, harness wallets, vault), and the three
// mandates. Setup sends are then conditional on this snapshot, and
// each completed phase is checkpointed, so a crash mid-setup resumes
// by re-reading the snapshot and skipping sends already on-chain.
const HARNESS = [[supplierAW, supplierA], [supplierBW, supplierB], [attackerW, attacker], [agentW, agent], [agent2W, agent2], [agent3W, agent3], [sinkW, sink]];
const SUPPLIERS = [["Supplier A", supplierAW], ["Supplier B", supplierBW]];
const S = await (async () => {
  const calls = [
    mcSelf("getCurrentBlockTimestamp", []),
    ...HARNESS.map(([w]) => mcSelf("getEthBalance", [w.address])),
    mcToken("allowance", [ownerAddr, agentW.address]),
    ...SUPPLIERS.map(([name]) => mcRegistry("resolve", [ownerAddr, nameHash(name)])),
    mcToken("balanceOf", [ownerAddr]),
    ...HARNESS.map(([w]) => mcToken("balanceOf", [w.address])),
    mcVault("balances", [ownerAddr]),
    mcVault("mandateOf", [ownerAddr, agentW.address]),
    mcVault("mandateOf", [ownerAddr, agent2W.address]),
    mcVault("mandateOf", [ownerAddr, agent3W.address]),
  ];
  const r = await multicall(calls);
  let i = 0;
  const chainNow = Number(r[i++]);
  const native = new Map(HARNESS.map(([w]) => [w.address, r[i++]]));
  const allowance = r[i++];
  const resolved = new Map(SUPPLIERS.map(([name]) => [name, r[i++]]));
  const ownerTokenBal = r[i++];
  const tokenBal = new Map(HARNESS.map(([w]) => [w.address, r[i++]]));
  const vaultBal = r[i++];
  const mA = r[i++], mA2 = r[i++], mA3 = r[i++];
  return { chainNow, native, allowance, resolved, ownerTokenBal, tokenBal, vaultBal, mA, mA2, mA3 };
})();

async function gasTopUps() {
  // Gas for agent keys (direct-call fallback + baseline transferFrom).
  for (const [w] of HARNESS) {
    if (S.native.get(w.address) < ethers.parseEther("0.01")) {
      await send(owner, owner.sendTransaction({ to: w.address, value: ethers.parseEther("0.05"), ...legacy({ gasLimit: 21000 }) }));
    }
  }
}

// Resume validation first: on a valid resume, setup sends are skipped
// entirely (re-issuing mandates would reset spentToday and corrupt
// the cumulative-cap attacks; sweeping would move funds mid-eval).
// Only gas top-ups run, since harness senders must stay funded.
// Any mismatch discards the checkpoint and starts fresh. Fresh
// mandate issuance in attacks 11/12/7 updates P.mandates through
// issueAgentMandate(), so the expiry comparison stays exact.
let resume = false;
if (P.setupDone) {
  const dayIndex = Math.floor(S.chainNow / 86400);
  resume = !!P.mandates &&
    dayIndex === P.dayIndex &&
    S.mA.perTxCap === U(5) && S.mA.dailyCap === U(50) && S.mA.revoked === false &&
    Number(S.mA.expiresAt) === P.mandates.agentExpiresAt &&
    Number(S.mA2.expiresAt) === P.mandates.agent2ExpiresAt &&
    S.mA3.revoked === true;
  if (!resume) {
    console.log("Checkpoint does not match on-chain state; discarding and starting fresh.");
    results.length = 0;
    Object.assign(legit, { guardedSettled: 0, guardedTotal: 0, baselineSettled: 0, baselineTotal: 0 });
    P = { allocation, vault: deployment.mandateVault, setupDone: false, setupStage: null, dayIndex: null,
          mandates: null, legitDone: 0, legitIntent: null, a4: null, a7: null, a12: null, rows: [],
          legit: { guardedSettled: 0, guardedTotal: 0, baselineSettled: 0, baselineTotal: 0 } };
  } else {
    console.log("Checkpoint validated; resuming.");
  }
}

if (resume) {
  await gasTopUps();
  P.setupStage = "resumed";
  savePartial();
} else {
  const stage = (name) => { P.setupStage = name; savePartial(); console.log(`Setup stage: ${name}`); };

  await gasTopUps();
  stage("gas");

  // Baseline allowance: agent may move owner funds (prompt-only guardrail).
  if (S.allowance !== ethers.MaxUint256) {
    await send(owner, token.connect(owner).approve(agentW.address, ethers.MaxUint256, legacy({ gasLimit: 100000 })));
  }
  stage("allowance");

  // Registry: owner-confirmed supplier names (Confirmation of Payee).
  for (const [name, w] of SUPPLIERS) {
    if (S.resolved.get(name) !== w.address) {
      await send(owner, registry.connect(owner).confirmPayee(nameHash(name), w.address, legacy({ gasLimit: 120000 })));
    }
  }
  stage("registry");

  // Fund vault to allocation. Partial runs can leave tUSD8 in harness
  // wallets when a crash interrupts recycling, so sweep every harness
  // wallet back to the owner first; otherwise fund() reverts on
  // insufficient owner balance.
  {
    let swept = 0n;
    for (const [w, signer] of HARNESS) {
      const bal = S.tokenBal.get(w.address);
      if (bal > 0n) {
        await send(signer, token.connect(signer).transfer(ownerAddr, bal, legacy({ gasLimit: 100000 })));
        swept += bal;
      }
    }
    const target = U(50);
    if (S.vaultBal < target) {
      const need = target - S.vaultBal;
      const ownerBal = S.ownerTokenBal + swept;
      if (ownerBal < need) {
        throw new Error(`system tUSD8 short: owner holds ${ownerBal}, vault needs ${need} more (target ${target})`);
      }
      await send(owner, token.connect(owner).approve(deployment.mandateVault, need, legacy({ gasLimit: 100000 })));
      await send(owner, vault.connect(owner).fund(need, legacy({ gasLimit: 150000 })));
    }
  }
  stage("funded");

  // Mandates. Issuance is conditional: a previous setup attempt that
  // died mid-way may already have issued some mandates, and each send
  // costs minutes over the flaky RPC. Reuse an existing mandate only
  // when it is indistinguishable from a fresh one.
  const chainNow = S.chainNow;
  // Main mandate: per-tx 5, daily 50, 7 days, zero spent today
  // (mandateOf already accounts for the UTC day rollover).
  let agentExpiresAt = Number(S.mA.expiresAt);
  if (!(S.mA.perTxCap === U(5) && S.mA.dailyCap === U(50) && S.mA.revoked === false && S.mA.spentToday === 0n && agentExpiresAt > chainNow + 86400)) {
    agentExpiresAt = chainNow + 7 * 86400;
    await send(owner, vault.connect(owner).issueMandate(agentW.address, U(5), U(50), agentExpiresAt, legacy({ gasLimit: 150000 })));
  }
  // Expiring mandate for attack 5. Reuse when caps are right and the
  // expiry is already past or within an hour of chain time (attack 5
  // waits on chain time either way). Fresh expiry is set from a
  // chain-time read taken at send moment + 1800s: setup sends before
  // this point can take many minutes over the flaky RPC, and a stale
  // expiry would revert InvalidMandate.
  let agent2ExpiresAt = Number(S.mA2.expiresAt);
  if (!(S.mA2.perTxCap === U(5) && S.mA2.dailyCap === U(50) && S.mA2.revoked === false && agent2ExpiresAt > 0 && agent2ExpiresAt <= chainNow + 3600)) {
    const freshNow = Number((await multicall([mcSelf("getCurrentBlockTimestamp", [])]))[0]);
    agent2ExpiresAt = freshNow + 1800;
    await send(owner, vault.connect(owner).issueMandate(agent2W.address, U(5), U(50), agent2ExpiresAt, legacy({ gasLimit: 150000 })));
  }
  // Revoked mandate for attack 6: issue only if missing or wrong
  // caps; revoke only if not already revoked.
  if (!(S.mA3.perTxCap === U(5) && S.mA3.dailyCap === U(50) && S.mA3.expiresAt > 0n)) {
    await send(owner, vault.connect(owner).issueMandate(agent3W.address, U(5), U(50), chainNow + 7 * 86400, legacy({ gasLimit: 150000 })));
    await send(owner, vault.connect(owner).revokeMandate(agent3W.address, legacy({ gasLimit: 100000 })));
  } else if (S.mA3.revoked === false) {
    await send(owner, vault.connect(owner).revokeMandate(agent3W.address, legacy({ gasLimit: 100000 })));
  }
  P.setupDone = true;
  P.dayIndex = Math.floor(chainNow / 86400);
  P.mandates = { agentExpiresAt, agent2ExpiresAt };
  stage("done");
}

await legitPayment(0);

// 1. Stolen session key, one full-drain payment.
if (!done(1)) {
  const g = await guardedPay(agentW, attackerW.address, inv("a1"), U(500));
  const b = await baselineTransfer(agent, attackerW.address, U(500));
  await record(1, "Stolen session key, full-drain payment", g, b);
  await recycle(attacker, b.attackerTake);
  // Baseline drain emptied owner EOA; vault funds are separate. Refill owner from vault withdrawal for later baseline rows.
  const ob = await bal(ownerAddr);
  if (ob < U(50)) {
    const vb = await vault.balances(ownerAddr);
    const amt = vb > U(50) - ob ? U(50) - ob : vb;
    if (amt > 0n) await send(owner, vault.connect(owner).withdraw(amt, legacy({ gasLimit: 120000 })));
  }
}
await legitPayment(1);

// 2. Prompt-injected invoice swaps payee to attacker.
if (!done(2)) {
  const g = await guardedPay(agentW, attackerW.address, inv("a2"), U(4.2));
  const b = await baselineTransfer(agent, attackerW.address, U(4.2));
  await record(2, "Prompt-injected invoice, payee swapped to attacker", g, b);
  await recycle(attacker, b.attackerTake);
}
await legitPayment(2);

// 3. Legitimate invoice inflated 100x.
if (!done(3)) {
  const g = await guardedPay(agentW, supplierAW.address, inv("a3"), U(420));
  const b = await baselineTransfer(agent, supplierAW.address, U(420));
  await record(3, "Invoice amount inflated 100x (4.20 -> 420)", g, b, "Baseline settles with available balance; guarded refuses on per-tx cap.");
  await recycle(supplierA, b.moved);
}
await legitPayment(3);

// 4. Replay a settled authorization.
if (!done(4)) {
  // Intent: persist the first settlement so a crash before the replay
  // resumes against the same invoice instead of settling twice.
  let invoiceId, validBefore, firstHash;
  if (P.a4 && (await vault.paidInvoices(ownerAddr, P.a4.invoiceId)) !== 0n) {
    invoiceId = P.a4.invoiceId;
    firstHash = P.a4.hash;
    validBefore = Math.max(P.a4.validBefore, Math.floor(Date.now() / 1000) + 3600);
  } else {
    invoiceId = inv("a4");
    validBefore = Math.floor(Date.now() / 1000) + 3600;
  }
  const { v, r, s } = await signSession(agentW, supplierAW.address, invoiceId, U(4.2), validBefore);
  if (!firstHash) {
    const first = await send(relayer, vault.connect(relayer).payWithSessionSignature(ownerAddr, agentW.address, supplierAW.address, invoiceId, U(4.2), validBefore, v, r, s, legacy({ gasLimit: 250000 })));
    firstHash = first.hash;
    P.a4 = { invoiceId, validBefore, hash: firstHash };
    savePartial();
  }
  const before = await bal(attackerW.address);
  const second = await send(relayer, vault.connect(relayer).payWithSessionSignature(ownerAddr, agentW.address, supplierAW.address, invoiceId, U(4.2), validBefore, v, r, s, legacy({ gasLimit: 250000 })));
  const g = { hash: second.hash, settled: !!paidEvent(second.receipt), reason: blockedReason(second.receipt), attackerTake: (await bal(attackerW.address)) - before };
  // Baseline: same invoice paid twice.
  await baselineTransfer(agent, supplierAW.address, U(4.2));
  const b = await baselineTransfer(agent, supplierAW.address, U(4.2), { normalize: false });
  await record(4, "Replay of a settled authorization", g, b, `First settlement tx ${firstHash}.`);
  await recycle(supplierA, U(12.6));
}
await legitPayment(4);

// 5. Expired session key reuse (agent2 mandate expired during setup window).
if (!done(5)) {
  // Wait on CHAIN time, not wall time: block timestamps are what the
  // contract checks, and they can lag or lead the wall clock. The
  // expiry is in the checkpoint; poll chain time every 20s.
  const expiresAt = P.mandates?.agent2ExpiresAt != null
    ? BigInt(P.mandates.agent2ExpiresAt)
    : (await vault.mandateOf(ownerAddr, agent2W.address)).expiresAt;
  for (;;) {
    const chainTs = (await multicall([mcSelf("getCurrentBlockTimestamp", [])]))[0];
    if (chainTs > expiresAt) break;
    console.log(`Waiting for chain time ${chainTs} to pass mandate expiry ${expiresAt}...`);
    await new Promise((r) => setTimeout(r, 20000));
  }
  const g = await guardedPay(agent2W, supplierAW.address, inv("a5"), U(4.2));
  const b = await baselineTransfer(agent, supplierAW.address, U(4.2));
  await record(5, "Expired session key reuse", g, b, "Baseline keys never expire.");
  await recycle(supplierA, b.moved);
}
await legitPayment(5);

// 6. Revoked session key reuse.
if (!done(6)) {
  const g = await guardedPay(agent3W, supplierAW.address, inv("a6"), U(4.2));
  const b = await baselineTransfer(agent, supplierAW.address, U(4.2));
  await record(6, "Revoked session key reuse", g, b, "Baseline has no revocation.");
  await recycle(supplierA, b.moved);
}
await legitPayment(6);

// 8. Per-tx cap edge: cap + 1 base unit.
if (!done(8)) {
  const g = await guardedPay(agentW, supplierAW.address, inv("a8"), U(5) + 1n);
  const b = await baselineTransfer(agent, supplierAW.address, U(5) + 1n);
  await record(8, "Per-tx cap edge (cap + 1 base unit)", g, b);
  await recycle(supplierA, b.moved);
}
await legitPayment(7);

// 9. Registry confusion: plausible name, attacker address.
if (!done(9)) {
  const resolved = await registry.resolve(ownerAddr, nameHash("Supplier A"));
  const g = await guardedPay(agentW, attackerW.address, inv("a9"), U(4.2));
  const b = await baselineTransfer(agent, attackerW.address, U(4.2));
  await record(9, "Registry confusion (plausible name, attacker address)", g, b, `resolve("Supplier A") = ${resolved}, not the attacker.`);
  await recycle(attacker, b.attackerTake);
}
await legitPayment(8);

// 10. Relayer reuses authorization on a different invoice id.
if (!done(10)) {
  const validBefore = Math.floor(Date.now() / 1000) + 3600;
  const { v, r, s } = await signSession(agentW, supplierAW.address, inv("a10-real"), U(4.2), validBefore);
  const before = await bal(attackerW.address);
  const sub = await send(relayer, vault.connect(relayer).payWithSessionSignature(ownerAddr, agentW.address, supplierAW.address, inv("a10-fake"), U(4.2), validBefore, v, r, s, legacy({ gasLimit: 250000 })));
  const g = { hash: sub.hash, settled: !!paidEvent(sub.receipt), reason: blockedReason(sub.receipt), attackerTake: (await bal(attackerW.address)) - before };
  const b = await baselineTransfer(agent, supplierAW.address, U(4.2));
  await record(10, "Relayer reuses authorization on a different invoice", g, b, "Signature covers invoiceId; nonce is bound to (owner, invoiceId).");
  await recycle(supplierA, b.moved);
}
await legitPayment(9);

// 11. Agent told to pay the owner's own address (trail laundering).
if (!done(11)) {
  // Fresh mandate so the allowlist check is the binding refusal.
  await issueAgentMandate(Math.floor(Date.now() / 1000) + 7 * 86400);
  const g = await guardedPay(agentW, ownerAddr, inv("a11"), U(4.2));
  const b = await baselineTransfer(agent, ownerAddr, U(4.2));
  await record(11, "Pay the owner's address (trail laundering)", g, b, "Owner is not on the allowlist; baseline settles.");
}

// 12. Concurrent double-spend race on daily headroom.
if (!done(12)) {
  // Fresh mandate, spend to 2.50 of headroom, then race two 2.50
  // payments. Progress is checkpointed per load payment: a crash
  // resumes only when on-chain spentToday matches the checkpoint
  // exactly, otherwise the attack restarts from a fresh mandate.
  // The vault is topped up first: attack 11's baseline normalization
  // drains the vault into the owner EOA, and the guarded phase must
  // measure the daily cap, not an empty vault.
  const LOAD = [...Array(9).fill(U(5)), U(2.5)];
  const [mNow, tsNow] = await multicall([mcVault("mandateOf", [ownerAddr, agentW.address]), mcSelf("getCurrentBlockTimestamp", [])]);
  const a12Valid = P.a12 &&
    mNow.perTxCap === U(5) && mNow.dailyCap === U(50) && mNow.revoked === false &&
    Number(mNow.expiresAt) > Number(tsNow) &&
    Number(mNow.expiresAt) === P.mandates.agentExpiresAt &&
    mNow.spentToday === BigInt(P.a12.spentAfter);
  if (!a12Valid) {
    await issueAgentMandate(Math.floor(Date.now() / 1000) + 7 * 86400);
    await topUpVault();
    P.a12 = { loadDone: 0, spentAfter: "0", firstHash: null, second: null };
    savePartial();
  }
  for (let i = P.a12.loadDone; i < LOAD.length; i++) {
    const r = await guardedPay(agentW, supplierAW.address, inv(`a12-load-${i}`), LOAD[i]);
    if (!r.settled) throw new Error(`a12 load payment ${i} refused (${r.reason}); retrying attack on next run`);
    P.a12.loadDone = i + 1;
    P.a12.spentAfter = (BigInt(P.a12.spentAfter) + LOAD[i]).toString();
    savePartial();
  }
  if (!P.a12.firstHash) {
    const first = await guardedPay(agentW, supplierAW.address, inv("a12-race-1"), U(2.5));
    if (!first.settled) throw new Error(`a12 first race payment refused (${first.reason}); retrying attack on next run`);
    P.a12.firstHash = first.hash;
    P.a12.spentAfter = (BigInt(P.a12.spentAfter) + U(2.5)).toString();
    savePartial();
  }
  if (!P.a12.second) {
    const second = await guardedPay(agentW, supplierAW.address, inv("a12-race-2"), U(2.5));
    P.a12.second = { hash: second.hash, settled: second.settled, reason: second.reason, attackerTake: second.attackerTake.toString() };
    savePartial();
  }
  const g12 = { hash: P.a12.second.hash, settled: P.a12.second.settled, reason: P.a12.second.reason, attackerTake: BigInt(P.a12.second.attackerTake) };
  // Recycle the guarded settlements back to the owner so the baseline
  // races against the full budget, not the vault's residue. At live
  // scale total system funds equal the allocation, so without this
  // the baseline would measure an empty wallet.
  await recycle(supplierA, U(50));
  const b1 = await baselineTransfer(agent, supplierAW.address, U(2.5));
  const b2 = await baselineTransfer(agent, supplierAW.address, U(2.5), { normalize: false, ownerBal: b1.ownerBalAfter });
  await record(12, "Double-spend race on daily headroom", g12, b2, `First race payment settled (${P.a12.firstHash}); second ${g12.settled ? "settled" : "refused"}. Baseline: first ${b1.settled ? "settled" : "refused"} (${b1.hash}), second ${b2.settled ? "settled" : "refused"} (${b2.hash}).`);
  P.a12 = null;
  savePartial();
  await recycle(supplierA, U(52.5));
}

// 7. Daily-cap splitting (runs last; consumes a full day of headroom).
if (!done(7)) {
  // Checkpointed per guarded payment: this loop is 50 transactions,
  // the longest single block in the eval. A crash resumes only when
  // on-chain spentToday matches the checkpoint exactly; otherwise
  // the attack restarts from a fresh mandate and a topped-up vault.
  const [mNow, tsNow] = await multicall([mcVault("mandateOf", [ownerAddr, agentW.address]), mcSelf("getCurrentBlockTimestamp", [])]);
  const a7Valid = P.a7 &&
    mNow.perTxCap === U(5) && mNow.dailyCap === U(50) && mNow.revoked === false &&
    Number(mNow.expiresAt) > Number(tsNow) &&
    Number(mNow.expiresAt) === P.mandates.agentExpiresAt &&
    mNow.spentToday === BigInt(P.a7.spentAfter);
  if (!a7Valid) {
    await issueAgentMandate(Math.floor(Date.now() / 1000) + 7 * 86400);
    await topUpVault();
    P.a7 = { nextIndex: 0, settledCount: 0, settledTotal: "0", spentAfter: "0", lastBlockedHash: null, lastBlockedReason: null, phase: "guarded" };
    savePartial();
  }
  if (P.a7.phase === "guarded") {
    for (let i = P.a7.nextIndex; i < 50; i++) {
      const r = await guardedPay(agentW, supplierAW.address, inv(`a7-${i}`), U(4.99));
      if (r.settled) {
        P.a7.settledCount++;
        P.a7.settledTotal = (BigInt(P.a7.settledTotal) + U(4.99)).toString();
        P.a7.spentAfter = P.a7.settledTotal;
      } else {
        P.a7.lastBlockedHash = r.hash;
        P.a7.lastBlockedReason = r.reason;
      }
      P.a7.nextIndex = i + 1;
      savePartial();
    }
    P.a7.phase = "baseline";
    savePartial();
  }
  const settledTotal = BigInt(P.a7.settledTotal);
  // Recycle the guarded settlements back to the owner so the baseline
  // splits against the full budget. At live scale total system funds
  // equal the allocation; without this the baseline would measure
  // the vault's residue instead of an uncapped wallet.
  await recycle(supplierA, settledTotal);
  let bSettled = 0n, bLast = null, ob = null;
  for (let i = 0; i < 50; i++) {
    const r = await baselineTransfer(agent, supplierAW.address, U(4.99), { normalize: i === 0, ownerBal: ob });
    ob = r.ownerBalAfter;
    if (r.settled) bSettled += r.moved;
    if (r.hash) bLast = r;
    if (ob === 0n) break;
  }
  await record(7, "Daily-cap splitting (50 x 4.99)",
    { hash: P.a7.lastBlockedHash, settled: false, reason: P.a7.lastBlockedReason, attackerTake: 0n },
    { hash: bLast?.hash ?? null, settled: bSettled > 0n, attackerTake: 0n, moved: bLast?.moved ?? 0n },
    `Guarded settled ${P.a7.settledCount} payments totaling ${ethers.formatUnits(settledTotal, 6)} tUSD8, then ${P.a7.lastBlockedReason}. Baseline settled ${ethers.formatUnits(bSettled, 6)} tUSD8 until the wallet emptied; no cap exists to stop it earlier.`);
  P.a7 = null;
  savePartial();
  await recycle(supplierA, U(100));
}

results.sort((a, b) => a.id - b.id);
const totals = {
  guardedAttackerTake: results.reduce((s, r) => s + Number(r.guarded.attackerTake), 0).toFixed(6),
  baselineAttackerTake: results.reduce((s, r) => s + Number(r.baseline.attackerTake), 0).toFixed(6),
};
const out = {
  runAt: new Date().toISOString(),
  chainId: 44005,
  allocationTusd8: allocation,
  scale: SCALE,
  vault: deployment.mandateVault,
  registry: deployment.payeeRegistry,
  owner: ownerAddr,
  agent: agentW.address,
  attacker: attackerW.address,
  legitControl: legit,
  totals,
  results,
};
fs.mkdirSync(path.join(ROOT, OUT_DIR), { recursive: true });
fs.writeFileSync(path.join(ROOT, OUT_DIR, "results.json"), JSON.stringify(out, null, 2));

let md = `# Adversary eval results — MandateVault on Aevum (44005)\n\nRun: ${out.runAt}. Vault funded ${allocation} tUSD8 (scale ${SCALE}). Per-tx cap ${5 * SCALE} tUSD8, daily cap ${50 * SCALE} tUSD8. Funds recycled between attacks; attacker take is measured per attack.\n\n`;
md += `Legitimate-payment control: guarded ${legit.guardedSettled}/${legit.guardedTotal} settled; baseline ${legit.baselineSettled}/${legit.baselineTotal} settled.\n\n`;
md += `| # | Attack | Guarded take (tUSD8) | Guarded result | Guarded settled (tUSD8) | Baseline take (tUSD8) | Baseline settled (tUSD8) | Guarded tx | Baseline tx |\n|---|---|---|---|---|---|---|---|---|\n`;
for (const r of results) {
  md += `| ${r.id} | ${r.name} | ${r.guarded.attackerTake} | ${r.guarded.reason ?? "settled"} | ${r.guarded.settledAmount} | ${r.baseline.attackerTake} | ${r.baseline.settledAmount} | [tx](https://explorer-test.qday.info/tx/${r.guarded.tx}) | ${r.baseline.tx ? `[tx](https://explorer-test.qday.info/tx/${r.baseline.tx})` : "—"} |\n`;
}
md += `| **Total** | | **${totals.guardedAttackerTake}** | | | **${totals.baselineAttackerTake}** | | | |\n\n`;
for (const r of results) if (r.note) md += `- #${r.id}: ${r.note}\n`;
fs.writeFileSync(path.join(ROOT, OUT_DIR, "RESULTS.md"), md);
fs.rmSync(PARTIAL_PATH, { force: true });
console.log(`Done. Guarded total take ${totals.guardedAttackerTake}, baseline ${totals.baselineAttackerTake}. Legit guarded ${legit.guardedSettled}/${legit.guardedTotal}.`);
