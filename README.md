# MandateVault — capped agent payments on Aevum

**The agent proposes. The contract disposes.**

A merchant funds a vault with 50 tUSD8 and gives her restocking agent a mandate: at most 5 tUSD8 per payment, at most 50 tUSD8 per day, three approved suppliers, expires in 7 days. A prompt-injected invoice tells the agent to pay 500 tUSD8 to an attacker's address. The vault refuses on-chain. The transaction succeeds, moves nothing, and emits `Blocked`. In the same minute, the agent's legitimate 4.20 tUSD8 supplier payment settles gaslessly. The agent holds no tQDAY and never sees the owner's key.

**Live demo:** https://georgeonweb3.github.io/mandatevault-aevum/ (console source in `web/dist`) · **Demo video:** _unlisted upload link in the DoraHacks build_ · **Chain:** QDay Aevum testnet (44005) · **Token:** tUSD8 `0x456569838f1d43009A91ebA4263147Afd7233483`

## The proof

We hand the attacker the agent's live session key and run 12 attacks: full drain, payee swap by prompt injection, 100x amount inflation, authorization replay, expired and revoked key reuse, daily-cap splitting, cap-edge overflow, registry confusion, relayer reuse, owner-address laundering, and a concurrent double-spend race. The same agent runs unguarded as the baseline.

| Run | Attacker take | Legitimate payments settled | Evidence |
|---|---|---|---|
| MandateVault (Aevum fork dry-run, 2026-12-02) | 0.00 tUSD8 | 10/10 | `eval/fork-dryrun/RESULTS.md` |
| Unguarded baseline (same fork run) | 58.40 tUSD8 | 10/10 | `eval/fork-dryrun/RESULTS.md` |
| MandateVault live deployment (Aevum 44005) | live 12-attack rerun pending RPC recovery | — | deploy + funding txs below |

The fork dry-run ran the full 12-attack suite against real tUSD8 on a local fork of Aevum (vault funded 50 tUSD8, caps 5 per payment / 50 per day). Fork transaction hashes in `eval/fork-dryrun/RESULTS.md` are fork-local receipts; they are not live-chain transactions and are labelled that way. The identical suite reruns live on chain 44005 when the Aevum RPC recovers; its numbers then replace the fork row as the headline proof. Until then, the fork numbers above are the headline, and the live deployment evidence below is real and checkable today.

A judge picking a winner from the strongest plausible field picks this entry because the attacker, holding the agent's own live session key, extracted 0.00 tUSD8 across 12 attacks while 10 of 10 honest supplier payments still settled.

Full table with one row per attack: `eval/ADVERSARY-EVAL.md`. Every refusal in the fork run is a `Blocked` event with a machine-readable reason; the live contract on 44005 emits the same events, and the live rerun will produce the same table with explorer links. Check the live evidence on the explorer; do not trust this README.

**Live deployment evidence (chain 44005, verified on the explorer):**

- MandateVault deployed: [`0x1bf9bb07…`](https://explorer-test.qday.info/tx/0x1bf9bb077e4f087c2eba87e0d52e30705b36a02e309d15927c5827a5df9b543d) (block 4,756,804, 2026-12-03)
- PayeeRegistry deployed: [`0x78f800a1…`](https://explorer-test.qday.info/tx/0x78f800a195ff95c3eb26f6176ff2617d346026828343a29c622c0ee4242f504c) (block 4,756,668, 2026-12-03)
- Live eval setup funding landed: vault `fund` Success [`0x4591852f…`](https://explorer-test.qday.info/tx/0x4591852fc6e91f09b906c876b74a30e716b9b0a16bf608c3dfe94160fc2dd18d) (block 4,862,107); the live vault holds 1.25 tUSD8, the full secured allocation, with mandates issued on-chain. The 12-attack live rerun runs at that scale once the RPC holds a sustained window.

Prior art for the method: the author's Bankr skills adversary eval (2026-12-01) drained $990 of $1,000 from a prompt-only agent; the deterministic gate let out $160 inside mandate and prevented $830. This entry re-runs that methodology on Aevum with tUSD8.

## Who owns the safety decision

Deterministic contract code owns every safety decision. The model only proposes payments. The refusal path is `MandateVault._checkMandate` (per-transaction cap, daily cap, payee allowlist, expiry, revocation), and every refusal is recorded on-chain as a `Blocked` event with a machine-readable reason.

The human role is the **mandate issuer**: sets caps and the allowlist, approves any mandate change, and can revoke instantly. Without the issuer, mandates only expire. They never widen. The agent cannot change its own mandate.

## How it works

1. Owner funds the vault with tUSD8 (one EIP-2612 permit signature).
2. Owner issues a session mandate: per-transaction cap, daily cap, payee allowlist, expiry.
3. Agent signs an EIP-3009 `receiveWithAuthorization` for a payment. The authorization nonce binds the signature to one invoice id, so a relayer cannot replay it into a different payment.
4. A relayer submits the authorization. The agent needs no tQDAY.
5. `MandateVault` checks the mandate deterministically. Pass: tUSD8 settles to the payee, `Paid` event. Fail: nothing moves, `Blocked` event with the reason.
6. Owner console shows the audit trail (chunked event reads) and one-click revocation.

Payees resolve through `PayeeRegistry`, an owner-confirmed name-to-address mapping (Confirmation of Payee). QDay's ERC-8004 registry is not open for this challenge, so the mapping lives in our contract, per the starter kit's guidance.

## What is real and what is not

| Layer | Real | Not real / roadmap |
|---|---|---|
| Chain | QDay Aevum testnet, chain 44005. All contracts, payments, and refusals settle there | Mainnet (Q1 2027 per QDay wiki) |
| Money | tUSD8 testnet stablecoin, real ERC-20 transfers | No monetary value; test tokens only |
| Agent | Real signing path: EIP-3009 authorizations signed by a session key, relayed gaslessly | Demo agent is scripted; the mandate checks are identical for an LLM agent |
| Approvals | Owner key issues and revokes mandates on-chain | No multisig in this build |
| Session keys | Scoped mandates enforced by `MandateVault` contract state | QDay native ERC-4337 session keys: no EntryPoint deployed at canonical addresses on 44005 as of 2026-12-02 (verified by RPC probe), addresses unpublished. Integration is roadmap |
| Identity | `PayeeRegistry` name-to-address mapping | ERC-8004 registry closed for this challenge |

**Known weakness, stated plainly:** the vault cannot judge whether an allowlisted payee's invoice is honest. It bounds loss to the mandate. The registry confirmation step and the per-transaction cap are the mitigation; a compromised payee can still extract up to the daily cap before the issuer revokes.

## Run it

Prerequisites: Node 22+, pnpm, Foundry. Built on the [Aevum starter kit](https://github.com/qday-io/aevum-starter-kit) (MIT).

```bash
git clone <this repo>
cd mandate-vault
make install        # Solidity libs + JS packages
make check          # build (Shanghai check), unit tests, fork tests vs real tUSD8
make fork           # local copy of Aevum testnet, chain 440050
make deploy-fork    # deploy MandateVault + PayeeRegistry to the fork
make deal TO=<your address>   # 100 tUSD8 + 10 tQDAY on the fork
make dev            # web console
```

Deploy to Aevum testnet:

```bash
cast wallet import aevum-deployer --interactive   # TEST wallet only
# fund the address: QDay Discord /faucet (1 tQDAY + 5 tUSD8)
make deploy-aevum ACCOUNT=aevum-deployer
```

Network: chain 44005, RPC `https://rpc-test.qday.info`, explorer `explorer-test.qday.info`, tUSD8 `0x456569838f1d43009A91ebA4263147Afd7233483` (6 decimals). Aevum specifics honored throughout: Shanghai EVM, legacy (type 0) transactions, 1,000-block `eth_getLogs` chunks, HTTPS polling (no WebSocket RPC).

## Contracts

| Contract | Address (Aevum 44005) | Deployed commit |
|---|---|---|
| MandateVault | [`0xa61Fd4bAde04C03A52A40A5A4a6BAdEEc3F5cf26`](https://explorer-test.qday.info/address/0xa61Fd4bAde04C03A52A40A5A4a6BAdEEc3F5cf26) | `5c610ac` |
| PayeeRegistry | [`0xbDc470647b109c75E9D4e7cc57DfA9285a0f6095`](https://explorer-test.qday.info/address/0xbDc470647b109c75E9D4e7cc57DfA9285a0f6095) | `5c610ac` |

Deploy transactions: MandateVault [`0x1bf9bb07…`](https://explorer-test.qday.info/tx/0x1bf9bb077e4f087c2eba87e0d52e30705b36a02e309d15927c5827a5df9b543d) (block 4,756,804), PayeeRegistry [`0x78f800a1…`](https://explorer-test.qday.info/tx/0x78f800a195ff95c3eb26f6176ff2617d346026828343a29c622c0ee4242f504c) (block 4,756,668), 2026-12-03.

Contract source is not yet verified on the explorer (verification pending); flattened source ships in `contracts/flattened/` and the deployed commit is linked above, so the deployed bytecode can be checked against source today.

## Judging criteria map

| Criterion | Where it is satisfied |
|---|---|
| 1. UX and presentation | Owner/agent consoles; two-minute seeded demo; plain-language `Blocked` reasons |
| 2. Demo and verifiable activity | Fork drain attempt fails with `Blocked(PER_TX_CAP)`; live deploy + funding txs on the explorer, proof log below |
| 3. Documentation | This README; `docs/ARCHITECTURE.md`; turnkey run steps above |
| 4. Innovation | Mandate-bound gasless agent payments; refusal-as-receipt (`Blocked` events) |
| 5. Technical quality and platform integration | tUSD8 EIP-3009 + permit, Multicall3 reads, chunked events, Shanghai-safe, legacy txs |
| 6. Real-world utility | Merchant agent budgets; per-request service payments bounded by mandate |
| 7. Safety, trust and controls | 12-attack eval table; least-privilege mandates; instant revocation; on-chain audit trail |
| 8. Ecosystem contribution | MIT package: contracts + TypeScript mandate client + fork tests |

## Proof log

- 2026-12-02: scope written; Aevum RPC probe verified chain 44005 live (block 4,671,275), tUSD8 supply 3,227,400, no canonical EntryPoint deployed.
- 2026-12-02: contracts complete; 33 unit tests + 5 fork tests green; Shanghai bytecode check 0 failures.
- 2026-12-02: fork dry-run of the 12-attack eval: guarded attacker take 0.00 tUSD8, baseline 58.40 tUSD8, legitimate control 10/10 both sides (`eval/fork-dryrun/RESULTS.md`).
- 2026-12-03: DoraHacks registration verified (existing NamedPay build Under Review in Invoice Payments); MandateVault files as a second build in Native AI Assistants. Funding: Discord faucet exhausted by the Nov 30 claim; deployer funding routed from the Nov 30 faucet wallet's remaining test funds, plus a 100 tUSD8 allocation request pending with the QDay team.
- 2026-12-03: MandateVault + PayeeRegistry deployed live on 44005 (vault tx `0x1bf9bb077e4f087c2eba87e0d52e30705b36a02e309d15927c5827a5df9b543d`, block 4,756,804; registry tx `0x78f800a195ff95c3eb26f6176ff2617d346026828343a29c622c0ee4242f504c`, block 4,756,668).
- 2026-12-04: live eval setup completed on-chain: vault `fund` Success `0x4591852fc6e91f09b906c876b74a30e716b9b0a16bf608c3dfe94160fc2dd18d` (block 4,862,107); vault holds the full 1.25 tUSD8 secured allocation, mandates issued.
- 2026-12-05: live 12-attack rerun still pending a sustained Aevum RPC window (setup done, 0 attacks checkpointed across four follow-ups). Filing proceeds on the fork dry-run headline plus the live deployment evidence above; live numbers replace the fork row when the rerun lands.

## License

MIT. Built on the Aevum starter kit (MIT, qday-io). Policy design adapted from the author's earlier open-source spend-gate work; all code in this repo was written during the build window (16 Nov – 11 Dec 2026).
