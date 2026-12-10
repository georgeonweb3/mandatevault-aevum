// MandateVault TypeScript client for QDay Aevum (chain 44005).
//
// Owner side: fund the vault, issue/revoke mandates, confirm payees.
// Agent side: sign EIP-712 session payment intents off-chain; any
// relayer submits them, so the agent needs no tQDAY and holds no
// tUSD8. The vault contract owns every safety decision; this client
// only proposes.
//
// MIT licensed. Built for the Aevum Builder Challenge #1.

import { ethers } from "ethers";

export const AEVUM = {
  chainId: 44005,
  rpc: "https://rpc-test.qday.info",
  explorer: "https://explorer-test.qday.info",
  tusd8: "0x456569838f1d43009A91ebA4263147Afd7233483",
  multicall3: "0xcA11bde05977b3631167028862bE2a173976CA11",
} as const;

export const BLOCK_REASONS = [
  "NONE",
  "NO_MANDATE",
  "REVOKED",
  "EXPIRED",
  "PER_TX_CAP",
  "DAILY_CAP",
  "PAYEE_NOT_APPROVED",
  "INSUFFICIENT_BALANCE",
  "REPLAY",
  "ZERO_AMOUNT",
  "BAD_SIGNATURE",
  "SIGNATURE_EXPIRED",
] as const;

const VAULT_ABI = [
  "function fund(uint256 amount)",
  "function fundWithPermit(uint256 amount,uint256 deadline,uint8 v,bytes32 r,bytes32 s)",
  "function fundWithAuthorization(address owner,uint256 amount,uint256 validAfter,uint256 validBefore,bytes32 nonce,uint8 v,bytes32 r,bytes32 s)",
  "function withdraw(uint256 amount)",
  "function issueMandate(address sessionKey,uint128 perTxCap,uint128 dailyCap,uint64 expiresAt)",
  "function revokeMandate(address sessionKey)",
  "function pay(address owner,address payee,bytes32 invoiceId,uint256 amount) returns (bool)",
  "function payWithSessionSignature(address owner,address sessionKey,address payee,bytes32 invoiceId,uint256 amount,uint256 validBefore,uint8 v,bytes32 r,bytes32 s) returns (bool)",
  "function checkMandate(address owner,address sessionKey,address payee,uint256 amount) view returns (uint8)",
  "function mandateOf(address owner,address sessionKey) view returns (uint128,uint128,uint64,bool,uint128,uint256)",
  "function balances(address owner) view returns (uint256)",
  "function authorizationNonce(address owner,bytes32 invoiceId) view returns (bytes32)",
  "function sessionPaymentDigest(address owner,address sessionKey,address payee,bytes32 invoiceId,uint256 amount,uint256 validBefore) view returns (bytes32)",
  "event Paid(address indexed owner,address indexed sessionKey,address indexed payee,bytes32 invoiceId,uint256 amount)",
  "event Blocked(address indexed owner,address indexed sessionKey,address indexed payee,bytes32 invoiceId,uint256 amount,uint8 reason)",
  "event MandateIssued(address indexed owner,address indexed sessionKey,uint128 perTxCap,uint128 dailyCap,uint64 expiresAt)",
  "event MandateRevoked(address indexed owner,address indexed sessionKey)",
  "event Funded(address indexed owner,uint256 amount)",
  "event Withdrawn(address indexed owner,uint256 amount)",
];

const REGISTRY_ABI = [
  "function confirmPayee(bytes32 nameHash,address payee)",
  "function removePayee(bytes32 nameHash)",
  "function isApproved(address owner,address payee) view returns (bool)",
  "function resolve(address owner,bytes32 nameHash) view returns (address)",
  "function nameHashOf(string name) pure returns (bytes32)",
];

const TOKEN_ABI = [
  "function balanceOf(address) view returns (uint256)",
  "function approve(address,uint256) returns (bool)",
  "function decimals() view returns (uint8)",
];

const MULTICALL_ABI = [
  "function aggregate3(tuple(address target,bool allowFailure,bytes callData)[] calls) view returns (tuple(bool success,bytes returnData)[])",
];

const LEGACY = { type: 0, gasPrice: 1_000_000_000n } as const;

export interface Mandate {
  perTxCap: bigint;
  dailyCap: bigint;
  expiresAt: bigint;
  revoked: boolean;
  spentToday: bigint;
  remainingToday: bigint;
}

export interface PayResult {
  txHash: string;
  settled: boolean;
  blockReason: string | null;
  gasUsed: bigint;
}

export interface AuditEntry {
  kind: "Paid" | "Blocked" | "MandateIssued" | "MandateRevoked" | "Funded" | "Withdrawn";
  blockNumber: number;
  txHash: string;
  args: Record<string, unknown>;
}

export class MandateClient {
  readonly provider: ethers.Provider;
  readonly vault: ethers.Contract;
  readonly registry: ethers.Contract;
  readonly token: ethers.Contract;
  readonly vaultAddress: string;
  readonly registryAddress: string;

  constructor(opts: { provider?: ethers.Provider; vaultAddress: string; registryAddress: string }) {
    this.provider = opts.provider ?? new ethers.JsonRpcProvider(AEVUM.rpc, AEVUM.chainId);
    this.vaultAddress = opts.vaultAddress;
    this.registryAddress = opts.registryAddress;
    this.vault = new ethers.Contract(opts.vaultAddress, VAULT_ABI, this.provider);
    this.registry = new ethers.Contract(opts.registryAddress, REGISTRY_ABI, this.provider);
    this.token = new ethers.Contract(AEVUM.tusd8, TOKEN_ABI, this.provider);
  }

  // ---- owner side ----------------------------------------------------

  async fund(owner: ethers.Signer, amount: bigint): Promise<string> {
    const tx1 = await this.token.connect(owner).getFunction("approve")(this.vaultAddress, amount, LEGACY);
    await tx1.wait();
    const tx2 = await this.vault.connect(owner).getFunction("fund")(amount, LEGACY);
    const receipt = await tx2.wait();
    return receipt.hash;
  }

  async issueMandate(
    owner: ethers.Signer,
    sessionKey: string,
    perTxCap: bigint,
    dailyCap: bigint,
    expiresAt: number
  ): Promise<string> {
    const tx = await this.vault.connect(owner).getFunction("issueMandate")(sessionKey, perTxCap, dailyCap, expiresAt, LEGACY);
    return (await tx.wait()).hash;
  }

  async revokeMandate(owner: ethers.Signer, sessionKey: string): Promise<string> {
    const tx = await this.vault.connect(owner).getFunction("revokeMandate")(sessionKey, LEGACY);
    return (await tx.wait()).hash;
  }

  async confirmPayee(owner: ethers.Signer, name: string, payee: string): Promise<string> {
    const nameHash = ethers.keccak256(ethers.toUtf8Bytes(name));
    const tx = await this.registry.connect(owner).getFunction("confirmPayee")(nameHash, payee, LEGACY);
    return (await tx.wait()).hash;
  }

  // ---- agent side ----------------------------------------------------

  /** Sign a payment intent with the session key (no gas, no tUSD8). */
  async signPayment(
    sessionKey: ethers.Wallet,
    owner: string,
    payee: string,
    invoiceId: string,
    amount: bigint,
    validBefore: number
  ): Promise<{ v: number; r: string; s: string }> {
    const digest: string = await this.vault.getFunction("sessionPaymentDigest")(
      owner, sessionKey.address, payee, invoiceId, amount, validBefore
    );
    const sig = sessionKey.signingKey.sign(digest);
    return { v: sig.v, r: sig.r, s: sig.s };
  }

  /** Submit a signed intent through any relayer signer. */
  async payWithSessionSignature(
    relayer: ethers.Signer,
    owner: string,
    sessionKey: string,
    payee: string,
    invoiceId: string,
    amount: bigint,
    validBefore: number,
    sig: { v: number; r: string; s: string }
  ): Promise<PayResult> {
    const tx = await this.vault.connect(relayer).getFunction("payWithSessionSignature")(
      owner, sessionKey, payee, invoiceId, amount, validBefore, sig.v, sig.r, sig.s,
      { ...LEGACY, gasLimit: 250000 }
    );
    const receipt = await tx.wait();
    return this._parsePayResult(receipt);
  }

  /** Convenience: sign with the session key and relay in one call. */
  async pay(
    sessionKey: ethers.Wallet,
    relayer: ethers.Signer,
    owner: string,
    payee: string,
    invoiceId: string,
    amount: bigint,
    ttlSeconds = 3600
  ): Promise<PayResult> {
    const validBefore = Math.floor(Date.now() / 1000) + ttlSeconds;
    const sig = await this.signPayment(sessionKey, owner, payee, invoiceId, amount, validBefore);
    return this.payWithSessionSignature(relayer, owner, sessionKey.address, payee, invoiceId, amount, validBefore, sig);
  }

  // ---- reads -----------------------------------------------------------

  async mandateOf(owner: string, sessionKey: string): Promise<Mandate> {
    const [perTxCap, dailyCap, expiresAt, revoked, spentToday, remainingToday] =
      await this.vault.getFunction("mandateOf")(owner, sessionKey);
    return { perTxCap, dailyCap, expiresAt, revoked, spentToday, remainingToday };
  }

  /** Batch mandate + balance reads through Multicall3 (one RPC call). */
  async mandateSnapshot(owner: string, sessionKey: string): Promise<{ mandate: Mandate; vaultBalance: bigint }> {
    const multicall = new ethers.Contract(AEVUM.multicall3, MULTICALL_ABI, this.provider);
    const calls = [
      { target: this.vaultAddress, allowFailure: false, callData: this.vault.interface.encodeFunctionData("mandateOf", [owner, sessionKey]) },
      { target: this.vaultAddress, allowFailure: false, callData: this.vault.interface.encodeFunctionData("balances", [owner]) },
    ];
    const [m, b] = await multicall.getFunction("aggregate3")(calls);
    const [perTxCap, dailyCap, expiresAt, revoked, spentToday, remainingToday] =
      this.vault.interface.decodeFunctionResult("mandateOf", m.returnData);
    const [vaultBalance] = this.vault.interface.decodeFunctionResult("balances", b.returnData);
    return { mandate: { perTxCap, dailyCap, expiresAt, revoked, spentToday, remainingToday }, vaultBalance };
  }

  async checkMandate(owner: string, sessionKey: string, payee: string, amount: bigint): Promise<string> {
    const reason: bigint = await this.vault.getFunction("checkMandate")(owner, sessionKey, payee, amount);
    return BLOCK_REASONS[Number(reason)];
  }

  async resolvePayee(owner: string, name: string): Promise<string> {
    return this.registry.getFunction("resolve")(owner, ethers.keccak256(ethers.toUtf8Bytes(name)));
  }

  /**
   * Audit trail for an owner: Paid/Blocked/mandate events read in
   * 1,000-block chunks (Aevum's eth_getLogs limit), newest last.
   */
  async auditTrail(owner: string, fromBlock: number, toBlock?: number): Promise<AuditEntry[]> {
    const latest = toBlock ?? (await this.provider.getBlockNumber());
    const entries: AuditEntry[] = [];
    const topics = [
      [
        this.vault.interface.getEvent("Paid")!.topicHash,
        this.vault.interface.getEvent("Blocked")!.topicHash,
        this.vault.interface.getEvent("MandateIssued")!.topicHash,
        this.vault.interface.getEvent("MandateRevoked")!.topicHash,
        this.vault.interface.getEvent("Funded")!.topicHash,
        this.vault.interface.getEvent("Withdrawn")!.topicHash,
      ],
      ethers.zeroPadValue(owner, 32),
    ];
    for (let start = fromBlock; start <= latest; start += 1000) {
      const end = Math.min(start + 999, latest);
      const logs = await this.provider.getLogs({
        address: this.vaultAddress,
        topics,
        fromBlock: start,
        toBlock: end,
      });
      for (const log of logs) {
        const parsed = this.vault.interface.parseLog(log);
        if (!parsed) continue;
        const args: Record<string, unknown> = {};
        parsed.fragment.inputs.forEach((input, i) => {
          const val = parsed.args[i];
          args[input.name] = input.name === "reason" ? BLOCK_REASONS[Number(val)] : val?.toString?.() ?? val;
        });
        entries.push({ kind: parsed.name as AuditEntry["kind"], blockNumber: log.blockNumber, txHash: log.transactionHash, args });
      }
    }
    return entries;
  }

  private _parsePayResult(receipt: ethers.TransactionReceipt): PayResult {
    let settled = false;
    let blockReason: string | null = null;
    for (const log of receipt.logs) {
      try {
        const parsed = this.vault.interface.parseLog(log);
        if (parsed?.name === "Paid") settled = true;
        if (parsed?.name === "Blocked") blockReason = BLOCK_REASONS[Number(parsed.args.reason)];
      } catch {}
    }
    return { txHash: receipt.hash, settled, blockReason, gasUsed: receipt.gasUsed };
  }
}

export function invoiceId(label: string): string {
  return ethers.keccak256(ethers.toUtf8Bytes(label));
}
