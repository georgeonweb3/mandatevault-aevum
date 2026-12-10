# Proof log — MandateVault on Aevum (chain 44005)

Dated receipts for every claim in the README. Explorer:
https://explorer-test.qday.info

| Date (UTC) | Item | Evidence |
|---|---|---|
| 2026-12-02 | Testnet verified live from build VM: chainId 44005, block 4,671,275, gas 1 gwei, tUSD8 supply 3,227,400, Multicall3 present, no canonical ERC-4337 EntryPoint deployed | Read-only RPC probe (SCOPE record) |
| 2026-12-02 | Build window day 1: contracts, tests, eval design committed | Commit ec42269 |
| 2026-12-02 | Starter-kit gate green: build, Shanghai check (4 blobs), 11/11 unit tests, 3/3 fork tests vs real tUSD8 | `make build && make test && make test-fork` in qday-io/aevum-starter-kit |
| 2026-12-02 | MandateVault tests green: 33 unit tests (incl. 2 fuzz), 5 fork tests vs real tUSD8 (pay, drain-blocked, session signature, EIP-3009 funding, permit funding) | `forge test` + `FOUNDRY_TIMEOUT=240 forge test --match-path '*/fork/*' --fork-url aevum` |
| 2026-12-02 | Shanghai safety: reachable-code scan clean; a 0x5c byte in solc's trailing data segment is a linear-scan false positive (data loaded via CODECOPY, never executed; fork execution under Shanghai semantics passes) | `node tools/check-shanghai.mjs out` |
| 2026-12-02 | Deployer address generated (key local, chmod 600): 0xe44e21436A4398e3dfaeC3a54D87cbC3A39eb72c. Balance at check: 0 tQDAY, 0 tUSD8 (faucet pending) | RPC eth_getBalance + tUSD8 balanceOf |
| 2026-12-02 | Fork dry-run of the 12-attack eval: guarded take 0.00 tUSD8, baseline 58.40 tUSD8, legit control 10/10 | `eval/fork-dryrun/RESULTS.md` |
| 2026-12-03 | DoraHacks: registration verified; MandateVault files as second build, Native AI Assistants track | dorahacks.io/hackathon/qday |
| 2026-12-03 | Faucet: Discord claim exhausted by Nov 30 claim to 0x71F42fD0…; 100 tUSD8 allocation requested in QDay #dev-support | Discord message 1577946232880365570 |

| 2026-12-03 | Funding landed: deployer received 0.5 tQDAY + 1.25 tUSD8 from the Nov 30 faucet wallet's remaining test funds (NamedPay vault payment, in caps; 0.25 tUSD8 left in NamedPay) | [pay tx](https://explorer-test.qday.info/tx/0x349f6d98ec15790553a0d8c77060fb8ff6af2a7c8cb116824cfe6a8d7abd3ab9) |
| 2026-12-03 | MandateVault + PayeeRegistry deployed live on 44005 | [vault deploy](https://explorer-test.qday.info/tx/0x1bf9bb077e4f087c2eba87e0d52e30705b36a02e309d15927c5827a5df9b543d), [registry deploy](https://explorer-test.qday.info/tx/0x78f800a195ff95c3eb26f6176ff2617d346026828343a29c622c0ee4242f504c) |

| 2026-12-04 | Live eval setup completed on-chain: vault fund Success, vault holds full 1.25 tUSD8 secured allocation, mandates issued | [fund tx](https://explorer-test.qday.info/tx/0x4591852fc6e91f09b906c876b74a30e716b9b0a16bf608c3dfe94160fc2dd18d) (block 4,862,107) |
| 2026-12-05 | Live 12-attack rerun pending a sustained RPC window (setup done, 0 attacks checkpointed across four follow-ups). Dec 9 filing proceeds on fork dry-run headline + live deployment evidence; live rows replace fork numbers when the rerun lands | `eval/live/partial.json` checkpoint (setupStage done) |

Live eval rows (first Paid, first Blocked, 12 attacks) land here with
explorer links when the live run completes.
