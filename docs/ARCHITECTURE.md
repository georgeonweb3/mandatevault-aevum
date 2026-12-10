# Architecture — MandateVault

## The loop

```
Owner (mandate issuer)                Agent (session key)          Relayer
        |                                    |                       |
        | fund tUSD8 (permit / EIP-3009)     |                       |
        v                                    |                       |
   MandateVault  <--- issueMandate --------  |                       |
        |          (caps, allowlist,         |                       |
        |           expiry)                  |                       |
        |                                    | sign EIP-712 intent   |
        |                                    |---------------------->|
        |<----------- payWithSessionSignature -----------------------|
        | checkMandate (deterministic)       |                       |
        |--- Paid: tUSD8 -> payee            |                       |
        |--- Blocked(reason): nothing moves  |                       |
        v                                    |                       |
   Audit trail (Paid/Blocked events, chunked reads)                  |
   Owner console: revoke in one click                               |
```

## Who owns the safety decision

`MandateVault.checkMandate` owns it. The model (or any agent software)
only proposes payments by signing intents. The contract verifies the
session-key signature, then applies, in order: replay binding,
mandate existence, revocation, expiry, per-transaction cap, daily cap
(UTC day accounting), payee allowlist, vault balance. Every refusal
emits `Blocked` with a machine-readable reason and returns false; the
transaction succeeds and moves nothing, so the refusal itself is a
permanent, explorer-verifiable receipt.

## Why session signatures instead of agent-held EIP-3009

EIP-3009 moves tokens from the signer, so an agent paying by EIP-3009
must hold tUSD8. A stolen key could then transfer that balance
directly, outside any mandate. MandateVault keeps all tUSD8 in the
vault under the owner's balance. The agent signs an EIP-712
`SessionPayment` intent (owner, session key, payee, invoice id,
amount, single-use nonce bound to (owner, invoiceId), validBefore);
the vault recovers the signer, requires it to be the mandated session
key, and settles from the vault balance. The agent holds no tQDAY and
no tUSD8, so a stolen key is worth exactly the mandate and nothing
more. tUSD8's native EIP-3009 (`receiveWithAuthorization`) and
EIP-2612 permit are used on the owner funding path
(`fundWithAuthorization`, `fundWithPermit`), where the signer is the
funds' owner.

## Contracts

- `MandateVault.sol` — funding (approve/permit/EIP-3009), mandates,
  settlement, refusals, audit events. Shanghai bytecode, legacy txs.
- `PayeeRegistry.sol` — owner-confirmed name-to-address mapping
  (Confirmation of Payee). QDay's ERC-8004 registry is closed for
  this challenge, so the mapping lives here per starter-kit guidance.
  The agent can never add payees; `resolve` shows the confirmed
  address for a final human check.

## Aevum platform integration

- tUSD8 `0x456569838f1d43009A91ebA4263147Afd7233483`: EIP-2612 permit
  and EIP-3009 funding; EIP-712 domain ("tUSD8", "2") honored in
  tests against the real token on a fork.
- Multicall3 `0xcA11bde05977b3631167028862bE2a173976CA11`: batched
  mandate + balance reads in the client (`mandateSnapshot`).
- Chunked event reads (1,000-block `eth_getLogs` limit) for the audit
  trail; HTTPS polling (no WebSocket RPC on Aevum).
- Shanghai EVM pinned (`evm_version = "shanghai"`); legacy type-0
  transactions at 1 gwei.
- Native ERC-4337 session keys: no canonical EntryPoint is deployed
  on 44005 as of 2026-12-02 and QDay has not published AA addresses,
  so the mandate policy engine lives in `MandateVault`. If QDay
  publishes session-key contracts, the vault's mandate checks slot
  behind them unchanged; the policy layer is the reusable part.

## Threat model

Attacker capabilities assumed: full control of the agent's session
key and prompt stream (prompt injection), plus a malicious relayer.
Attacker cannot: forge owner signatures, add payees, widen mandates,
or move vault funds except through `pay`/`payWithSessionSignature`.

Residual risk, stated plainly: the vault cannot judge whether an
allowlisted payee's invoice is honest. Loss is bounded by the
mandate (per-tx cap, daily cap, expiry) and ends at revocation. The
registry confirmation step is the human control on who gets
allowlisted.
