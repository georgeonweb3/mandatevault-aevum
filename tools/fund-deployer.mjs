// Fund the MandateVault deployer from the Nov 30 faucet wallet (0x71F42fD0).
// Usage: node tools/fund-deployer.mjs [--send]
// Without --send: read-only balance report. With --send: transfers
// 0.5 tQDAY + up to 4.5 tUSD8 to the deployer (keeps 0.1 tQDAY reserve on source).
import { ethers } from "ethers";
import fs from "node:fs";
import path from "node:path";
import { curlProvider } from "./rpc-curl.mjs";

const RPC = process.env.RPC_URL ?? "https://rpc-test.qday.info";
const TUSD8 = "0x456569838f1d43009A91ebA4263147Afd7233483";
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const SRC_KEY = path.join(process.env.HOME, "workspace/scratch/aevum-qday/wallets/deployer.key");
const DEPLOYER = "0xe44e21436A4398e3dfaeC3a54D87cbC3A39eb72c";

const provider = curlProvider(RPC, 44005);

const src = new ethers.Wallet(fs.readFileSync(SRC_KEY, "utf8").trim(), provider);
const token = new ethers.Contract(TUSD8, [
  "function balanceOf(address) view returns (uint256)",
  "function transfer(address,uint256) returns (bool)",
], src);

async function withRetry(label, fn, tries = 5) {
  for (let i = 1; i <= tries; i++) {
    try { return await fn(); }
    catch (e) {
      console.log(`${label}: attempt ${i} failed: ${e.shortMessage ?? e.message}`);
      if (i === tries) throw e;
      await new Promise(r => setTimeout(r, 10_000 * i));
    }
  }
}

const chainId = await withRetry("chainId", () => provider.getNetwork().then(n => n.chainId));
console.log("chainId:", chainId.toString());
const srcAddr = src.address;
const [srcGas, depGas, srcTok, depTok] = await withRetry("balances", () => Promise.all([
  provider.getBalance(srcAddr),
  provider.getBalance(DEPLOYER),
  token.balanceOf(srcAddr),
  token.balanceOf(DEPLOYER),
]));
console.log(`source ${srcAddr}: ${ethers.formatEther(srcGas)} tQDAY, ${ethers.formatUnits(srcTok, 6)} tUSD8`);
console.log(`deployer ${DEPLOYER}: ${ethers.formatEther(depGas)} tQDAY, ${ethers.formatUnits(depTok, 6)} tUSD8`);

if (!process.argv.includes("--send")) { console.log("read-only mode; pass --send to transfer"); process.exit(0); }

const legacy = { type: 0, gasPrice: 1_000_000_000n };
const gasSend = ethers.parseEther("0.5");
const reserve = ethers.parseEther("0.1");
if (srcGas < gasSend + reserve) { console.log("source tQDAY too low for 0.5 + reserve"); process.exit(1); }
const tokSend = srcTok > ethers.parseUnits("4.5", 6) ? ethers.parseUnits("4.5", 6) : srcTok;
if (tokSend === 0n) { console.log("source has no tUSD8"); process.exit(1); }

const tx1 = await withRetry("send tQDAY", () => src.sendTransaction({ to: DEPLOYER, value: gasSend, ...legacy }));
console.log("tQDAY tx:", tx1.hash);
await tx1.wait();
const tx2 = await withRetry("send tUSD8", () => token.transfer(DEPLOYER, tokSend, legacy));
console.log("tUSD8 tx:", tx2.hash);
await tx2.wait();

const [dGas2, dTok2] = await Promise.all([provider.getBalance(DEPLOYER), token.balanceOf(DEPLOYER)]);
console.log(`deployer after: ${ethers.formatEther(dGas2)} tQDAY, ${ethers.formatUnits(dTok2, 6)} tUSD8`);
