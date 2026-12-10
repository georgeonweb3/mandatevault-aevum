// Funding route B: move tUSD8 from George's own NamedPay vault to the
// MandateVault deployer via a legitimate in-caps NamedPay payment.
// NamedPay vault holds 1.50 tUSD8; we pay 1.25 and leave 0.25 in place.
// Steps: owner registers payee "mandatevault" -> deployer; owner sends
// gas (0.5 tQDAY to deployer, 0.05 to the NamedPay agent wallet);
// agent pays 1.25 tUSD8 (invoice INV-003-MV) inside its existing caps
// (per-tx 2.0, daily 5.0).
// Usage: node tools/fund-via-namedpay.mjs [--send]
import { ethers } from "ethers";
import fs from "node:fs";
import path from "node:path";
import { curlProvider } from "./rpc-curl.mjs";

const RPC = process.env.RPC_URL ?? "https://rpc-test.qday.info";
const NAMEDPAY = "0xBC035C0AfC512062d303806D4f76992327F053F3";
const TUSD8 = "0x456569838f1d43009A91ebA4263147Afd7233483";
const DEPLOYER = "0xe44e21436A4398e3dfaeC3a54D87cbC3A39eb72c";
const WALLETS = path.join(process.env.HOME, "workspace/scratch/aevum-qday/wallets");
const AMOUNT = ethers.parseUnits("1.25", 6);

const provider = curlProvider(RPC, 44005);

const owner = new ethers.Wallet(fs.readFileSync(path.join(WALLETS, "deployer.key"), "utf8").trim(), provider);
const agent = new ethers.Wallet(fs.readFileSync(path.join(WALLETS, "agent.key"), "utf8").trim(), provider);

const npAbi = [
  "function registerPayee(string,address)",
  "function pay(string,string,uint256,bytes32)",
  "function vaultBalance() view returns (uint256)",
  "function checkPay(string,string,uint256,bytes32) view returns (bool,string)",
];
const npOwner = new ethers.Contract(NAMEDPAY, npAbi, owner);
const npAgent = new ethers.Contract(NAMEDPAY, npAbi, agent);
const token = new ethers.Contract(TUSD8, ["function balanceOf(address) view returns (uint256)"], provider);

async function withRetry(label, fn, tries = 6) {
  for (let i = 1; i <= tries; i++) {
    try { return await fn(); }
    catch (e) {
      console.log(`${label}: attempt ${i} failed: ${e.shortMessage ?? e.message}`);
      if (i === tries) throw e;
      await new Promise(r => setTimeout(r, 12_000 * i));
    }
  }
}

const legacy = { type: 0, gasPrice: 1_000_000_000n };
console.log("owner:", owner.address, "agent:", agent.address);
const vault = await withRetry("vaultBalance", () => npOwner.vaultBalance());
console.log("NamedPay vault:", ethers.formatUnits(vault, 6), "tUSD8");
const [oGas, dTok] = await withRetry("balances", () => Promise.all([
  provider.getBalance(owner.address), token.balanceOf(DEPLOYER),
]));
console.log("owner gas:", ethers.formatEther(oGas), "tQDAY; deployer tUSD8:", ethers.formatUnits(dTok, 6));

if (!process.argv.includes("--send")) { console.log("read-only; pass --send"); process.exit(0); }
if (vault < AMOUNT) { console.log("vault too low"); process.exit(1); }

const tx1 = await withRetry("registerPayee", () => npOwner.registerPayee("mandatevault", DEPLOYER, legacy));
console.log("registerPayee tx:", tx1.hash); await tx1.wait();

const tx2 = await withRetry("gas to deployer", () => owner.sendTransaction({ to: DEPLOYER, value: ethers.parseEther("0.5"), ...legacy }));
console.log("gas->deployer tx:", tx2.hash); await tx2.wait();

const tx3 = await withRetry("gas to agent", () => owner.sendTransaction({ to: agent.address, value: ethers.parseEther("0.05"), ...legacy }));
console.log("gas->agent tx:", tx3.hash); await tx3.wait();

const invoiceId = ethers.keccak256(ethers.toUtf8Bytes("INV-003-MV"));
const [allowed, reason] = await withRetry("checkPay", () => npAgent.checkPay("payroll-bot", "mandatevault", AMOUNT, invoiceId));
console.log("checkPay:", allowed, reason);
if (!allowed) { console.log("checkPay not allowed; aborting before pay"); process.exit(1); }

const tx4 = await withRetry("pay", () => npAgent.pay("payroll-bot", "mandatevault", AMOUNT, invoiceId, legacy));
console.log("pay tx:", tx4.hash); await tx4.wait();

const [dGas, dTok2, vault2] = await withRetry("final balances", () => Promise.all([
  provider.getBalance(DEPLOYER), token.balanceOf(DEPLOYER), npOwner.vaultBalance(),
]));
console.log(`deployer: ${ethers.formatEther(dGas)} tQDAY, ${ethers.formatUnits(dTok2, 6)} tUSD8; NamedPay vault left: ${ethers.formatUnits(vault2, 6)}`);
