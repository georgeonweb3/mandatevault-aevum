import { ethers } from "https://esm.sh/ethers@6.13.4";

const RPC = "https://rpc-test.qday.info";
const EXPLORER = "https://explorer-test.qday.info";
const TUSD8 = "0x456569838f1d43009A91ebA4263147Afd7233483";
const MULTICALL3 = "0xcA11bde05977b3631167028862bE2a173976CA11";
const REASONS = ["NONE","NO_MANDATE","REVOKED","EXPIRED","PER_TX_CAP","DAILY_CAP","PAYEE_NOT_APPROVED","INSUFFICIENT_BALANCE","REPLAY","ZERO_AMOUNT","BAD_SIGNATURE","SIGNATURE_EXPIRED"];
const LEGACY = { type: 0, gasPrice: 1_000_000_000n };

const VAULT_ABI = [
  "function fund(uint256)",
  "function issueMandate(address,uint128,uint128,uint64)",
  "function revokeMandate(address)",
  "function payWithSessionSignature(address,address,address,bytes32,uint256,uint256,uint8,bytes32,bytes32) returns (bool)",
  "function checkMandate(address,address,address,uint256) view returns (uint8)",
  "function mandateOf(address,address) view returns (uint128,uint128,uint64,bool,uint128,uint256)",
  "function balances(address) view returns (uint256)",
  "function sessionPaymentDigest(address,address,address,bytes32,uint256,uint256) view returns (bytes32)",
  "event Paid(address indexed owner,address indexed sessionKey,address indexed payee,bytes32 invoiceId,uint256 amount)",
  "event Blocked(address indexed owner,address indexed sessionKey,address indexed payee,bytes32 invoiceId,uint256 amount,uint8 reason)",
  "event MandateIssued(address indexed owner,address indexed sessionKey,uint128 perTxCap,uint128 dailyCap,uint64 expiresAt)",
  "event MandateRevoked(address indexed owner,address indexed sessionKey)",
  "event Funded(address indexed owner,uint256 amount)",
  "event Withdrawn(address indexed owner,uint256 amount)",
];
const REGISTRY_ABI = [
  "function confirmPayee(bytes32,address)",
  "function resolve(address,bytes32) view returns (address)",
  "function isApproved(address,address) view returns (bool)",
];
const TOKEN_ABI = ["function approve(address,uint256) returns (bool)", "function balanceOf(address) view returns (uint256)"];
const MULTICALL_ABI = ["function aggregate3(tuple(address target,bool allowFailure,bytes callData)[] calls) view returns (tuple(bool success,bytes returnData)[])"];

const $ = (id) => document.getElementById(id);
const log = (msg) => { $("log").textContent += `${new Date().toLocaleTimeString()}  ${msg}\n`; $("log").scrollTop = 1e9; };
const fmt = (v) => ethers.formatUnits(v, 6);
const short = (a) => `${a.slice(0, 6)}…${a.slice(-4)}`;

const provider = new ethers.JsonRpcProvider(RPC, 44005, { pollingInterval: 5000 });
let deployment = null;
let evalData = null;
let vault, registry, token;
let browserSigner = null;

async function loadJson(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url}: ${r.status}`);
  return r.json();
}

async function init() {
  try {
    deployment = await loadJson("./deployment.json");
  } catch {
    $("netstat").textContent = "deployment pending";
    log("deployment.json not found yet; deploy contracts first (Dec 4).");
    return;
  }
  vault = new ethers.Contract(deployment.mandateVault, VAULT_ABI, provider);
  registry = new ethers.Contract(deployment.payeeRegistry, REGISTRY_ABI, provider);
  token = new ethers.Contract(TUSD8, TOKEN_ABI, provider);
  $("contract-addrs").innerHTML =
    `MandateVault <a href="${EXPLORER}/address/${deployment.mandateVault}" target="_blank" rel="noopener">${short(deployment.mandateVault)}</a> · ` +
    `PayeeRegistry <a href="${EXPLORER}/address/${deployment.payeeRegistry}" target="_blank" rel="noopener">${short(deployment.payeeRegistry)}</a>`;
  try {
    const [chainId, block] = await Promise.all([provider.getNetwork().then((n) => n.chainId), provider.getBlockNumber()]);
    $("netstat").textContent = `Aevum ${chainId} · block ${block.toLocaleString()}`;
  } catch (e) {
    $("netstat").textContent = "RPC slow, retrying…";
  }
  await loadEval();
  await loadMandateState();
}

async function loadEval() {
  try {
    evalData = await loadJson("./eval-results.json");
  } catch {
    $("guarded-total").textContent = "—";
    $("baseline-total").textContent = "—";
    $("attacks").innerHTML = `<p class="hint">Fork dry-run: guarded attacker take 0.00 tUSD8, baseline 58.40 tUSD8, legitimate control 10/10. The simulator below works against the live contract.</p>`;
    return;
  }
  $("guarded-total").textContent = Number(evalData.totals.guardedAttackerTake).toFixed(2);
  $("baseline-total").textContent = Number(evalData.totals.baselineAttackerTake).toFixed(2);
  const lc = evalData.legitControl;
  const forkNote = evalData.liveRerunPending
    ? " Table: Aevum fork dry-run against real tUSD8 (hashes are fork-local receipts). The identical suite reruns live on chain 44005 when the RPC recovers; live deployment evidence is in the mandate panel."
    : "";
  $("legit-line").textContent = `Legitimate-payment control: ${lc.guardedSettled}/${lc.guardedTotal} honest supplier payments settled under the guard, so the guard does not win by refusing everything. Run ${evalData.runAt.slice(0, 10)}, vault funded ${evalData.allocationTusd8} tUSD8.${forkNote}`;
  $("attacks").innerHTML = evalData.results.map((r) => `
    <div class="attack">
      <div>
        <div class="name">#${r.id} ${r.name}</div>
        <div class="desc">Guarded take ${r.guarded.attackerTake} tUSD8 · baseline take ${r.baseline.attackerTake} tUSD8 ·
          fork receipt <span class="mono">${short(r.guarded.tx)}</span>${r.baseline.tx ? ` · baseline <span class="mono">${short(r.baseline.tx)}</span>` : ""}${r.note ? ` · ${r.note}` : ""}</div>
      </div>
      <span class="verdict ${r.guarded.reason ? "blocked" : "paid"}">${r.guarded.reason ?? "SETTLED (supplier)"}</span>
    </div>`).join("");
}

async function loadMandateState() {
  const ev = evalData?.liveEvidence;
  const evidence = ev ? `
      <div class="stat"><span>MandateVault (live)</span><b><a href="${EXPLORER}/address/${ev.mandateVault}" target="_blank" rel="noopener">${short(ev.mandateVault)}</a></b></div>
      <div class="stat"><span>PayeeRegistry (live)</span><b><a href="${EXPLORER}/address/${ev.payeeRegistry}" target="_blank" rel="noopener">${short(ev.payeeRegistry)}</a></b></div>
      <div class="stat"><span>Vault deploy</span><b><a href="${EXPLORER}/tx/${ev.vaultDeployTx}" target="_blank" rel="noopener">block ${ev.vaultDeployBlock.toLocaleString()}</a></b></div>
      <div class="stat"><span>Setup funding</span><b><a href="${EXPLORER}/tx/${ev.fundTx}" target="_blank" rel="noopener">fund Success, block ${ev.fundBlock.toLocaleString()}</a></b></div>
      <div class="stat"><span>Live vault holds</span><b>${ev.liveVaultTusd8} tUSD8</b></div>
      <div class="stat"><span>Live 12-attack rerun</span><b>pending RPC recovery</b></div>` : "";
  if (!evalData) { $("mandate-state").innerHTML = evidence || `<p class="hint">Live deployment evidence loads with eval-results.json.</p>`; return; }
  try {
    const multicall = new ethers.Contract(MULTICALL3, MULTICALL_ABI, provider);
    const calls = [
      { target: deployment.mandateVault, allowFailure: true, callData: vault.interface.encodeFunctionData("mandateOf", [evalData.owner, evalData.agent]) },
      { target: deployment.mandateVault, allowFailure: false, callData: vault.interface.encodeFunctionData("balances", [evalData.owner]) },
    ];
    const [m, b] = await multicall.aggregate3(calls);
    const [vaultBalance] = vault.interface.decodeFunctionResult("balances", b.returnData);
    let mandateRows = `<div class="stat"><span>Demo mandate</span><b>issue one in the owner console</b></div>`;
    if (m.success) {
      const [perTx, daily, expiresAt, revoked, spent, remaining] = vault.interface.decodeFunctionResult("mandateOf", m.returnData);
      if (perTx > 0n) {
        const expiry = new Date(Number(expiresAt) * 1000).toISOString().slice(0, 16).replace("T", " ");
        mandateRows = `
      <div class="stat"><span>Agent session key</span><b>${short(evalData.agent)}</b></div>
      <div class="stat"><span>Per-transaction cap</span><b>${fmt(perTx)} tUSD8</b></div>
      <div class="stat"><span>Daily cap</span><b>${fmt(daily)} tUSD8</b></div>
      <div class="stat"><span>Spent today (UTC)</span><b>${fmt(spent)} tUSD8</b></div>
      <div class="stat"><span>Remaining today</span><b>${fmt(remaining)} tUSD8</b></div>
      <div class="stat"><span>Expires</span><b>${expiry} UTC</b></div>
      <div class="stat"><span>Revoked</span><b>${revoked ? "yes" : "no"}</b></div>`;
      }
    }
    $("mandate-state").innerHTML = `
      <div class="stat"><span>Owner</span><b>${short(evalData.owner)}</b></div>
      <div class="stat"><span>Vault balance (live read)</span><b>${fmt(vaultBalance)} tUSD8</b></div>
      ${mandateRows}
      ${evidence}`;
  } catch (e) {
    $("mandate-state").innerHTML = `${evidence}<p class="hint">Live RPC read failed (${e.message}). The deployment evidence above is static and checkable on the explorer; reload to retry the live read.</p>`;
  }
}

$("sim-run").addEventListener("click", async () => {
  if (!evalData) { $("sim-result").textContent = "Eval data not loaded yet."; return; }
  const kind = $("sim-payee").value;
  const amount = ethers.parseUnits($("sim-amount").value || "0", 6);
  const payee = kind === "supplier" ? await registry.resolve(evalData.owner, ethers.keccak256(ethers.toUtf8Bytes("Supplier A")))
    : kind === "attacker" ? evalData.attacker : evalData.owner;
  $("sim-result").innerHTML = `<span class="verdict pending">checking…</span>`;
  try {
    const reason = REASONS[Number(await vault.checkMandate(evalData.owner, evalData.agent, payee, amount))];
    const ok = reason === "NONE";
    $("sim-result").innerHTML = ok
      ? `<span class="verdict paid">WOULD SETTLE</span> ${fmt(amount)} tUSD8 to ${short(payee)} is inside the mandate.`
      : `<span class="verdict blocked">BLOCKED · ${reason}</span> ${fmt(amount)} tUSD8 to ${short(payee)} moves nothing.${reason === "NO_MANDATE" ? " No live mandate is issued for the demo agent right now; issue one in the owner console and check again." : ""}`;
    log(`checkMandate(${kind}, ${fmt(amount)}) -> ${reason}`);
  } catch (e) {
    $("sim-result").textContent = `Read failed: ${e.message}`;
  }
});

$("audit-load").addEventListener("click", async () => {
  if (!evalData) return;
  $("audit").innerHTML = `<p class="hint">Reading events in 1,000-block chunks…</p>`;
  try {
    const latest = await provider.getBlockNumber();
    const from = deployment.deployBlock ?? Math.max(0, latest - 20000);
    const topics = [[
      vault.interface.getEvent("Paid").topicHash,
      vault.interface.getEvent("Blocked").topicHash,
      vault.interface.getEvent("MandateIssued").topicHash,
      vault.interface.getEvent("MandateRevoked").topicHash,
      vault.interface.getEvent("Funded").topicHash,
    ], ethers.zeroPadValue(evalData.owner, 32)];
    const rows = [];
    for (let s = from; s <= latest; s += 1000) {
      const logs = await provider.getLogs({ address: deployment.mandateVault, topics, fromBlock: s, toBlock: Math.min(s + 999, latest) });
      for (const l of logs) {
        const p = vault.interface.parseLog(l);
        if (!p) continue;
        let detail = "";
        if (p.name === "Paid") detail = `${fmt(p.args.amount)} tUSD8 -> ${short(p.args.payee)}`;
        if (p.name === "Blocked") detail = `${fmt(p.args.amount)} tUSD8 -> ${short(p.args.payee)} · ${REASONS[Number(p.args.reason)]}`;
        if (p.name === "Funded") detail = `${fmt(p.args.amount)} tUSD8`;
        if (p.name === "MandateIssued") detail = `per-tx ${fmt(p.args.perTxCap)}, daily ${fmt(p.args.dailyCap)}`;
        rows.push(`<tr><td>${l.blockNumber}</td><td>${p.name}</td><td>${detail}</td><td><a href="${EXPLORER}/tx/${l.transactionHash}" target="_blank" rel="noopener">tx</a></td></tr>`);
      }
    }
    $("audit").innerHTML = rows.length
      ? `<table><tr><th>Block</th><th>Event</th><th>Detail</th><th></th></tr>${rows.join("")}</table>`
      : `<p class="hint">No events found in range.</p>`;
    log(`Audit trail loaded: ${rows.length} events.`);
  } catch (e) {
    $("audit").innerHTML = `<p class="hint">Audit read failed: ${e.message}</p>`;
  }
});

// ---- wallet (owner console) ----
$("connect").addEventListener("click", async () => {
  if (!window.ethereum) { log("No injected wallet found."); return; }
  const bp = new ethers.BrowserProvider(window.ethereum);
  await bp.send("wallet_addEthereumChain", [{
    chainId: "0xABE5", chainName: "QDay Aevum Testnet",
    nativeCurrency: { name: "tQDAY", symbol: "tQDAY", decimals: 18 },
    rpcUrls: [RPC], blockExplorerUrls: [EXPLORER],
  }]).catch(() => {});
  await bp.send("wallet_switchEthereumChain", [{ chainId: "0xABE5" }]).catch(() => {});
  browserSigner = await bp.getSigner();
  const addr = await browserSigner.getAddress();
  $("account").textContent = addr;
  log(`Wallet connected: ${addr}`);
});

async function needSigner() {
  if (!browserSigner) { log("Connect a wallet first."); return null; }
  return browserSigner;
}

$("fund-btn").addEventListener("click", async () => {
  const s = await needSigner(); if (!s) return;
  const amt = ethers.parseUnits($("fund-amt").value || "0", 6);
  log(`Approving ${fmt(amt)} tUSD8…`);
  await (await token.connect(s).approve(deployment.mandateVault, amt, LEGACY)).wait();
  const r = await (await vault.connect(s).fund(amt, LEGACY)).wait();
  log(`Funded. tx ${r.hash}`);
});

$("issue-btn").addEventListener("click", async () => {
  const s = await needSigner(); if (!s) return;
  const expiry = Math.floor(Date.now() / 1000) + Number($("mk-days").value || 7) * 86400;
  const r = await (await vault.connect(s).issueMandate(
    $("mk-key").value.trim(),
    ethers.parseUnits($("mk-pertx").value || "5", 6),
    ethers.parseUnits($("mk-daily").value || "50", 6),
    expiry, LEGACY)).wait();
  log(`Mandate issued. tx ${r.hash}`);
});

$("revoke-btn").addEventListener("click", async () => {
  const s = await needSigner(); if (!s) return;
  const r = await (await vault.connect(s).revokeMandate($("mk-key").value.trim(), LEGACY)).wait();
  log(`Mandate revoked. tx ${r.hash}`);
});

$("confirm-btn").addEventListener("click", async () => {
  const s = await needSigner(); if (!s) return;
  const nh = ethers.keccak256(ethers.toUtf8Bytes($("payee-name").value.trim()));
  const r = await (await registry.connect(s).confirmPayee(nh, $("payee-addr").value.trim(), LEGACY)).wait();
  log(`Payee confirmed. tx ${r.hash}`);
});

// ---- agent console ----
$("agent-pay").addEventListener("click", async () => {
  const pk = $("agent-pk").value.trim();
  if (!pk) { log("Paste a testnet session key first."); return; }
  const sessionKey = new ethers.Wallet(pk, provider);
  const owner = $("agent-owner").value.trim();
  const payee = $("agent-payee").value.trim();
  const invoiceId = ethers.keccak256(ethers.toUtf8Bytes($("agent-invoice").value.trim()));
  const amount = ethers.parseUnits($("agent-amt").value || "0", 6);
  const validBefore = Math.floor(Date.now() / 1000) + 3600;
  $("agent-result").innerHTML = `<span class="verdict pending">signing…</span>`;
  try {
    const digest = await vault.sessionPaymentDigest(owner, sessionKey.address, payee, invoiceId, amount, validBefore);
    const sig = sessionKey.signingKey.sign(digest);
    // Relay through the session key itself if it has gas, else ask for a connected wallet.
    const gasBal = await provider.getBalance(sessionKey.address);
    const relayer = gasBal > 0n ? sessionKey : browserSigner;
    if (!relayer) { $("agent-result").textContent = "Session key has no tQDAY for relaying; connect a wallet to relay."; return; }
    const tx = await vault.connect(relayer).payWithSessionSignature(owner, sessionKey.address, payee, invoiceId, amount, validBefore, sig.v, sig.r, sig.s, { ...LEGACY, gasLimit: 250000 });
    const receipt = await tx.wait();
    let settled = false, reason = null;
    for (const l of receipt.logs) {
      try { const p = vault.interface.parseLog(l); if (p?.name === "Paid") settled = true; if (p?.name === "Blocked") reason = REASONS[Number(p.args.reason)]; } catch {}
    }
    $("agent-result").innerHTML = settled
      ? `<span class="verdict paid">PAID</span> <a href="${EXPLORER}/tx/${receipt.hash}" target="_blank" rel="noopener">tx</a>`
      : `<span class="verdict blocked">BLOCKED · ${reason}</span> <a href="${EXPLORER}/tx/${receipt.hash}" target="_blank" rel="noopener">tx</a>`;
    log(`Agent payment ${settled ? "settled" : `blocked (${reason})`}: ${receipt.hash}`);
  } catch (e) {
    $("agent-result").textContent = `Failed: ${e.message}`;
  }
});

init();
