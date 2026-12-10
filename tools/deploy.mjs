// Deploy MandateVault + PayeeRegistry to Aevum 44005 via ethers over
// the curl RPC transport (forge's HTTP client times out through this
// VM's proxy; bytecode comes from the same forge build artifacts).
// Usage: node tools/deploy.mjs
import { ethers } from "ethers";
import fs from "node:fs";
import path from "node:path";
import { curlProvider } from "./rpc-curl.mjs";

const RPC = process.env.RPC_URL ?? "https://rpc-test.qday.info";
const TUSD8 = "0x456569838f1d43009A91ebA4263147Afd7233483";
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const legacy = { type: 0, gasPrice: 1_000_000_000n };

const provider = curlProvider(RPC, 44005);
const deployer = new ethers.Wallet(
  fs.readFileSync(path.join(ROOT, ".keys/deployer.key"), "utf8").trim(), provider);
console.log("deployer:", deployer.address);

function artifact(name) {
  const p = path.join(ROOT, "out", `${name}.sol`, `${name}.json`);
  const a = JSON.parse(fs.readFileSync(p, "utf8"));
  return { abi: a.abi, bytecode: a.bytecode.object };
}

async function deploy(name, args) {
  const { abi, bytecode } = artifact(name);
  const factory = new ethers.ContractFactory(abi, bytecode, deployer);
  const contract = await factory.deploy(...args, legacy);
  const tx = contract.deploymentTransaction();
  console.log(`${name} deploy tx:`, tx.hash);
  const receipt = await tx.wait();
  const addr = await contract.getAddress();
  console.log(`${name}:`, addr, "block", receipt.blockNumber, "gasUsed", receipt.gasUsed.toString());
  return { addr, hash: tx.hash, block: receipt.blockNumber, gasUsed: receipt.gasUsed.toString() };
}

const bal = await provider.getBalance(deployer.address);
console.log("deployer balance:", ethers.formatEther(bal), "tQDAY");
if (bal === 0n) { console.log("deployer unfunded; run funding first"); process.exit(1); }

const registry = await deploy("PayeeRegistry", []);
const vault = await deploy("MandateVault", [TUSD8, registry.addr]);

const out = {
  chainId: 44005,
  tusd8: TUSD8,
  payeeRegistry: registry.addr,
  mandateVault: vault.addr,
  deployBlock: vault.block,
};
fs.writeFileSync(path.join(ROOT, "deployments/aevum.json"), JSON.stringify(out, null, 2) + "\n");
fs.writeFileSync(path.join(ROOT, "deployments/deploy-txs.json"), JSON.stringify({
  deployer: deployer.address,
  payeeRegistry: registry,
  mandateVault: vault,
  deployedAt: new Date().toISOString(),
}, null, 2) + "\n");
console.log("wrote deployments/aevum.json + deployments/deploy-txs.json");
