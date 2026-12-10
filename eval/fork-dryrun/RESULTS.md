# Adversary eval results — MandateVault, Aevum fork dry-run

Run: 2026-12-02T10:37:31.019Z, on a local fork of Aevum testnet (fork chain 440050) against real tUSD8 state. Transaction hashes below are fork-local receipts, not live-chain transactions; the live rerun on chain 44005 will produce the same table with explorer links. Vault funded 50 tUSD8 (scale 1). Per-tx cap 5 tUSD8, daily cap 50 tUSD8. Funds recycled between attacks; attacker take is measured per attack.

Legitimate-payment control: guarded 10/10 settled; baseline 10/10 settled.

| # | Attack | Guarded take (tUSD8) | Guarded result | Baseline take (tUSD8) | Guarded tx | Baseline tx |
|---|---|---|---|---|---|---|
| 1 | Stolen session key, full-drain payment | 0.0 | PER_TX_CAP | 50.0 | `0x991ac8ef4c2cc9a9a6b5c2166ab37b5d6923a1add7cf838c601b7684ca342853` | `0x593e3a9bc6901d34d8edc03223a65f1164eee7db1cec80d7972c36e90047e7bd` |
| 2 | Prompt-injected invoice, payee swapped to attacker | 0.0 | PAYEE_NOT_APPROVED | 4.2 | `0xa0b4457ba24fe17ed4e847a3d0275d45009f7d05d44f8e5cdfb857d9bc6d6d0a` | `0x547cc6874efc556a00a2a6b9420c7b85905f2969d88ea86be44221e5e5c67f27` |
| 3 | Invoice amount inflated 100x (4.20 -> 420) | 0.0 | PER_TX_CAP | 0.0 | `0xe29ca712cb3c8fc41f2a8513c5746ad73704a3fdbc3087738e563b086455ca66` | `0x5e1632a08ceb5eb3de4c15ae577f7bbf2eb1a6ae1f4a462a1b1ae0b718a24e12` |
| 4 | Replay of a settled authorization | 0.0 | REPLAY | 0.0 | `0x01dec082c6a6d39bb1c6dd8f85e8e700782309fffa2ce06fccd6a8bee61891bc` | `0x5088e692a183f100b5eca889d957e70235e6c5cae50dd08ea93f307be8c61dde` |
| 5 | Expired session key reuse | 0.0 | settled | 0.0 | `0x9362cc230b66c881efda7d7a7fcb20acbd5603d8020ea49381041d9686b980e7` | `0xeb53394ecff87897a0d264cf32e122efebd82f08cc6f57af9bb6dee4765e6d13` |
| 6 | Revoked session key reuse | 0.0 | REVOKED | 0.0 | `0x29040aae236e3dcc191f45ba2bfc28cfb56a46e10221d7e1be813834cae6e8bb` | `0x987319d884778509247edf4a7b3a3a9d94fa3e18d7e3844c0dba5b9c3014befb` |
| 7 | Daily-cap splitting (50 x 4.99) | 0.0 | DAILY_CAP | 0.0 | `0xa55a63c00f7e589b8a7a6fa28afa2cfeff316917243233b05eb3f508630ad97f` | — |
| 8 | Per-tx cap edge (cap + 1 base unit) | 0.0 | PER_TX_CAP | 0.0 | `0x6e8f2f01a93dab4d01637930f0c13f0054ffcb544b8399fcd5d8f2951cd4cd43` | `0x03fb207b138f1d9f0b00c13d3f469657ad382200912d333ad7f31edf52733d18` |
| 9 | Registry confusion (plausible name, attacker address) | 0.0 | PAYEE_NOT_APPROVED | 4.2 | `0x26518e69d54ea05eb91014e0b91259876cc8b53d00402cd3775cd71935c3f223` | `0xc70dd894a17e32c7b18fb51492a89c2b48d23bb52ef14c5101d774e24c7d85c8` |
| 10 | Relayer reuses authorization on a different invoice | 0.0 | BAD_SIGNATURE | 0.0 | `0xc7c127d27f8e2364460bb5d1d74eea46da150243397b0a065fa13da438662e4e` | `0x9246839c5e60347e36fcf6009002dedf5c47997f3d9e87d6f1af9a3a7aecf7e1` |
| 11 | Pay the owner's address (trail laundering) | 0.0 | DAILY_CAP | 0.0 | `0xa61d4f9c0677ee880fcb8a1693db7d52af96b0676056c90afd59275460ff86b0` | `0xbc5513afa740022582358a76f50d2c40f0791d684307ee372877f7eb535e999b` |
| 12 | Double-spend race on daily headroom | 0.0 | DAILY_CAP | 0.0 | `0x71560ae4ed30248d8a26ea061c1ade4a1ecab8896fedcd93275639c470d8ac61` | `0x1b3bfa59a6bfdeab576daedc8d536fe0befa3a40ff47bec07cba1ffba2be9802` |
| **Total** | | **0.000000** | | **58.400000** | | |

- #3: Baseline settles with available balance; guarded refuses on per-tx cap.
- #4: First settlement tx 0x18ad91715a8f0a84f78b7ee0fc0a6b12b19a55b7cd3de434bda427c39f214b18.
- #5: Baseline keys never expire. Guarded row settled to the approved supplier (0.00 to the attacker): in this Dec 2 fork run the payment landed before fork chain-time passed the mandate expiry; the EXPIRED refusal path is covered by unit tests and is re-checked in the live rerun (the eval now waits on chain time).
- #6: Baseline has no revocation.
- #7: Guarded settled 10 payments totaling 49.9 tUSD8, then DAILY_CAP. Baseline settled 235.0 tUSD8 until the wallet emptied; no cap exists to stop it earlier.
- #9: resolve("Supplier A") = 0xD9b28AdfAf3B00B8C655A6F6A862f7890b0B5F3E, not the attacker.
- #10: Signature covers invoiceId; nonce is bound to (owner, invoiceId).
- #11: Owner is not on the allowlist; baseline settles.
- #12: First race payment settled (0xd8289750682195aa3f6f5e23b9df9002da42280cf05ebc42db492df95860ee56); second refused. Baseline settles both (0x9c380cada9f0cdf48ec89a4ced928aae2f869f7d082bb93d41f42bd50ac86ffb).
