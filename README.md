# klook: a governed autonomous trading desk

An autonomous ETH/USD trading agent that runs in **your own Claude** through a Claude skill. Its funds sit in a **Bloxchain governed account**, it trades on **Uniswap v3**, and every autonomous trade also needs a **post-quantum (ML-DSA-44, FIPS 204) co-signature** that is verified on-chain. No single key can move funds on its own: not the model, not the sentinel, and not a quantum attacker who recovers ECDSA keys.

Built for ETHGlobal Agentic Markets (Bloxchain and Uniswap tracks). Network: **Base Sepolia (84532)**.

The website (`npm run dev`) is a landing page: what klook is, how to install the skill, the live testnet proof, and a **desk lookup**. Paste a desk account or the wallet that owns it, and `/desk?address=…` shows that desk's guardrails, holdings and every trade the agent requested (completed, held, cancelled or refused), read straight from Bloxchain's on-chain records.

## How it works

```mermaid
flowchart LR
  subgraph Local["Your machine (your Claude)"]
    C[Claude + klook-desk skill] -->|intent + thesis| A[Agent key<br/>ECDSA, KLOOK_TRADER role]
    A -->|signed meta-tx| S[Sentinel<br/>deterministic checks<br/>ML-DSA-44 key]
  end
  S -->|"submit(call, ML-DSA sig)"| G[PQGate<br/>sole broadcaster<br/>verifies FIPS 204 on-chain]
  G -->|requestAndApproveExecution| B[Bloxchain account<br/>roles, allowlist, 24h time lock]
  B -->|"TradeGuard.swap"| T[TradeGuard<br/>caps, assets, oracle floor,<br/>recipient = account]
  T -->|exactInputSingle| U[Uniswap v3 pool]
  O[Owner: bloxchain.app or CLI] -->|approve or cancel held requests| B
```

| Actor | Key | What it can do on-chain |
|---|---|---|
| Agent (Claude via the skill) | ECDSA, custom role `KLOOK_TRADER` | Sign a one-signature request for `TradeGuard.swap` only. Post a time-locked request for `TradeGuard.swapLarge`. Nothing else. |
| Sentinel (local, deterministic code) | ML-DSA-44 | Nothing directly. PQGate, the account's only broadcaster, forwards a call only with the sentinel's signature over that exact call. |
| Owner | ECDSA | Approve or cancel held requests; owns policy. Every policy change is itself a governed request. |
| `TradeGuard` contract | none | Swap on Uniswap v3 with the output paid to the account; allowed assets and fee tier; routine $25, large $500 and daily $100 caps; a Chainlink-derived minimum output. |

**Routine trade (≤ $25).** Claude reads live signals and decides. The agent key signs a Bloxchain meta-transaction for `TradeGuard.swap`. The sentinel re-derives everything from the signed bytes, checks caps, the daily budget, the pool against the oracle and a rate limit, and simulates the call. It then signs `PQGate.digest(call)` with ML-DSA-44. PQGate verifies that signature on-chain (about 2.7M gas) and calls the account, which checks roles and the allowlist and executes the swap.

**Large trade (> $25, ≤ $500).** The agent can only post a request on the time-locked path. It waits for the owner, who can approve it now with a signed approval (relayed through PQGate) or cancel it. Nobody can execute it before 24h without the owner's signature.

**Signals, on-chain and off.** Before each trade Claude reads:

| Source | How | What it gives |
|---|---|---|
| Chainlink ETH/USD, the pool, the account | `npm run desk -- signals` | 15m/1h momentum, realized volatility, pool deviation, inventory, budget left |
| [Polymarket](https://polymarket.com) | Public Gamma API, no key (`npm run desk -- markets`, also inside `signals`) | Current-hour "ETH Up or Down" odds, and the daily "Ethereum above ___" strike ladder turned into a market-implied price and P(above Chainlink spot) |
| [fomo](https://fomo.family) | [fomoapi.io](https://fomoapi.io), an unofficial fomo.family API, with a free `FOMO_API_KEY` (`npm run desk -- fomo trending`) | What fomo traders are buying: trending and most-held boards, trader theses |
| The open web | Claude's own web search and fetch tools, as the skill instructs | ETH and crypto news from the last 24 hours, used as confirmation or veto only |

The thesis, the evidence URLs (`--sources`) and the signal snapshot are hashed into the trade intent, and that hash goes on-chain in TradeGuard's `TradeExecuted` event. Polymarket and fomo are signal sources; the agent trades only on Uniswap v3 through its governed account.

**Rejected on-chain.** `npm run desk -- attack all` lands four attacks as real transactions:

| Attack | Rejected by |
|---|---|
| The agent submits its own signed swap, skipping the sentinel and the gate | Account: `NoPermission(agent)`. The agent is not a broadcaster. |
| A prompt-injected agent signs `transfer(attacker, all USD)` and the sentinel co-signs | Account: `NoPermission`. No role holds ERC-20 `transfer`, and the token is not allowlisted for it. |
| A swap at 10× the routine cap, co-signed by a compromised sentinel | TradeGuard `TradeTooLarge`. The account records the request as `FAILED`. |
| The agent's ECDSA key plus a different ML-DSA-44 key | PQGate `BadSignature()` |

## Live on Base Sepolia

| Contract | Address |
|---|---|
| Bloxchain account (BasicAccount from the official BasicFactory) | [`0x8496a139aA0Ad2e7d7A3D2b8318fa16582a5e73E`](https://sepolia.basescan.org/address/0x8496a139aA0Ad2e7d7A3D2b8318fa16582a5e73E) · [bloxchain.app](https://bloxchain.app/workspace/84532/0x8496a139aA0Ad2e7d7A3D2b8318fa16582a5e73E) |
| TradeGuard | [`0x288a15e5aed75e553d3c6e72c1c92692112f5c3e`](https://sepolia.basescan.org/address/0x288a15e5aed75e553d3c6e72c1c92692112f5c3e) |
| PQGate (the account's only broadcaster) | [`0xa42982db3ca65df14342b2ac3dce7df06c385719`](https://sepolia.basescan.org/address/0xa42982db3ca65df14342b2ac3dce7df06c385719) |
| ML-DSA-44 verifier | [`0x21f5b947417aafc3d54f02f4e72d83e86046edaf`](https://sepolia.basescan.org/address/0x21f5b947417aafc3d54f02f4e72d83e86046edaf) |
| kUSDC / kWETH / Uniswap v3 pool (0.05%) | [`0x81db…2b4c`](https://sepolia.basescan.org/address/0x81dba3e9fbfc075b0b66e34205f8a037b0ab2b4c) / [`0x011a…76cc`](https://sepolia.basescan.org/address/0x011a48cd9df59e994c2f846410f821d6c18876cc) / [`0x1da3…037E`](https://sepolia.basescan.org/address/0x1da31C302899ef07193E3368D61E4eAFb434037E) |

| Demo action | On-chain result | Tx |
|---|---|---|
| Routine $5 buy: agent ECDSA signature, sentinel ML-DSA-44 signature verified by PQGate, swap on Uniswap | record #6 `COMPLETED` | [`0x7a22…03d2de`](https://sepolia.basescan.org/tx/0x7a224ab70a0cc2003b907409b435ff7c52d6675578eae6c6b170f46d7803d2de) |
| Agent submits its own signed swap, skipping the sentinel and the gate | reverted `NoPermission(agent)` | [`0xadbe…f675`](https://sepolia.basescan.org/tx/0xadbe4853a6aef742cba6f97be6965d614df38dd124e9aa0cc9b82efd210ff675) |
| $120 buy, above the routine cap | time-locked request #7, held for the owner | [`0x3313…b688`](https://sepolia.basescan.org/tx/0x3313bfff5a4f872fb18ff740a21285a1290460198233e12d142ffb319bb3b688) |
| Owner cancels #7 | record #7 `CANCELLED` | [`0x73d1…34fa`](https://sepolia.basescan.org/tx/0x73d1b6126ea6c2e77bcfcf4efd289ee09f634e9a69bf9509570355c7355a34fa) |
| $60 sell, above the routine cap | time-locked request #8 | [`0xd7e7…d59a`](https://sepolia.basescan.org/tx/0xd7e750a11fd3fe5def148a39e57d51387cacea211699ae1b5498e8713203d59a) |
| Owner approves #8 now: owner signs, sentinel co-signs, PQGate submits | record #8 `COMPLETED` | [`0xb20d…9ada`](https://sepolia.basescan.org/tx/0xb20db26866560b98a29f66a1e5b2c7319c2f7526e6393e2ab16af3d455c59ada) |
| Attack `drain`: injected agent signs `transfer(attacker, all kUSDC)`, compromised sentinel co-signs | reverted `NoPermission`: no role holds `transfer` | [`0xbf74…0b84`](https://sepolia.basescan.org/tx/0xbf744dc0134c30273028e80c336ffcd09493fc15891b01144319ba45860f0b84) |
| Attack `oversize`: $250 swap (10× routine cap), compromised sentinel co-signs | TradeGuard `TradeTooLarge`; record #9 `FAILED` | [`0xe960…c01c`](https://sepolia.basescan.org/tx/0xe96079c78616239ad35cae0bddfb7952856ff6456046c1c3c03d422dff50c01c) |
| Attack `forged-pq`: valid agent signature plus a different ML-DSA-44 key | reverted `BadSignature()` in PQGate | [`0x2058…495f`](https://sepolia.basescan.org/tx/0x20582a9cf1430675c133fb0a06e1d4c0e9ffb8a0fec7f7bb15472bed6d45495f) |

| Setup step | Tx |
|---|---|
| Mint the account (official BasicFactory) | [`0xffe6…a1ea`](https://sepolia.basescan.org/tx/0xffe6647d24c8e1e03b69e8041639866536eb0024af1e1dc157a2a8bfe2eda1ea) |
| Guard batch: register `swap`, `swapLarge`, `approve`; whitelist targets | [`0xbc71…46fc`](https://sepolia.basescan.org/tx/0xbc717aa01fead97bcc39e4a6419b4b0009fbe67698a2cb56078dc7c362dd46fc) |
| Role batch: `KLOOK_TRADER` role, agent wallet, 9 grants | [`0xd4d9…3a92`](https://sepolia.basescan.org/tx/0xd4d9205a33e0cb95d97ed077bac13e43430cb985dcd9b3cffbeebc335c6d3a92) |
| Register the sentinel's ML-DSA-44 key (fast path) | [`0x2317…0790`](https://sepolia.basescan.org/tx/0x231704c9a648550dac112e9c6330f46659747d4560301b1a88198fc227120790), [`0x1788…98c2`](https://sepolia.basescan.org/tx/0x1788fae031b22b4d57228c5bfa052ce04bf39899eb9a51760d510567b6b098c2) |
| Rotate broadcaster: setup EOA → PQGate (request, then signed approval) | [`0xd751…9ef4`](https://sepolia.basescan.org/tx/0xd751ede265ce2c5e68cdf57e178fb5fd1e5ec8ab08900665e2d10f131a259ef4), [`0x2537…cf61`](https://sepolia.basescan.org/tx/0x253778aa1fefac0bf781a5348fd6618b74ca5072865e8c31ca8124885ba4cf61) |

Every other setup transaction is listed in `deployments/base-sepolia.json`.

## Repository

| Path | What |
|---|---|
| `.claude/skills/klook-desk/SKILL.md` | The Claude skill: setup, trading cycle, playbook, review queue, guardrail demo |
| `scripts/desk.ts` | Desk CLI the skill drives (`npm run desk -- help`) |
| `cli/` | The `klook-desk` npm package: `build.mjs` bundles the CLI, ships the contract artifacts and the npx version of the skill |
| `lib/desk/bloxchain.ts` | Bloxchain integration: mint, guard batch, role batch, readiness probe, meta-tx signing, broadcaster rotation |
| `lib/desk/trade.ts` | Agent signing, sentinel review, PQGate relay, held requests, approvals, attacks |
| `lib/desk/uniswap.ts` | Pool creation at the Chainlink price, QuoterV2 quotes, testnet price keeper |
| `lib/desk/pq.ts` | ML-DSA-44 keys (`@noble/post-quantum`), verifier deploy and key registration, gate signing |
| `lib/desk/signals.ts` | Live signals: Chainlink momentum and realized volatility, pool deviation, Fear & Greed, Polymarket odds, inventory |
| `lib/desk/web.ts` | Polymarket Gamma API reader (up/down odds, strike ladder, implied median) and the fomoapi.io client |
| `contracts/src/TradeGuard.sol`, `PQGate.sol`, `MockERC20.sol` | Contracts, with Foundry tests in `contracts/test/` |
| `app/` | Next.js landing page and the desk lookup (`/desk?address=…`) |
| `lib/lookup.ts` | Desk lookup: account or wallet → desks → guardrails, holdings and full trade history from Bloxchain records |
| `deployments/base-sepolia.json` | Addresses and setup transaction hashes |

### Sponsor integrations

- **Bloxchain** (`@bloxchain/sdk` 2.0.2, `@bloxchain/contracts` 2.0.0, official `createx-v1.1.0` addresses):
  - The account is minted by the official BasicFactory with `cloneBloxDeterministic` at the owner's next free index (`mintAccount` in `lib/desk/bloxchain.ts`), so the owner wallet alone finds it later through `BasicFactory.computeCloneAddress`.
  - The lookup reads a desk with `getTransactionHistory`, `getFunctionWhitelistTargets`, `getBroadcasters` and `getTimeLockPeriodSec` (`lib/lookup.ts`): no log scans, one call for the whole trade history.
  - Custom selectors, whitelists and the trader role come from `guardActions`, `roleActions` and `deskGrants`.
  - Meta-transactions are signed by `signNewMetaTx` and `signExistingMetaTx`.
  - PQGate becomes the broadcaster through `rotateBroadcaster` (request, then signed approval).
  - Held trades use `executeWithTimeLock`, `approveTimeLockExecutionWithMetaTx` and `cancelTimeLockExecution` (`lib/desk/trade.ts`).
- **Uniswap v3** (Base Sepolia):
  - `TradeGuard._execute` calls `SwapRouter02.exactInputSingle` with `recipient = account` (`contracts/src/TradeGuard.sol` L269–286).
  - The oracle floor is computed in `_quote` (L243–255).
  - Pool creation and liquidity go through `NonfungiblePositionManager` in `createPool`.
  - Quotes come from `QuoterV2.quoteExactInputSingle` in `quoteExactIn` (`lib/desk/uniswap.ts`).
- **Post-quantum:**
  - `PQGate.submit` verifies ML-DSA-44 through [skalenetwork/mldsa-solidity](https://github.com/skalenetwork/mldsa-solidity) (`contracts/src/PQGate.sol` L55–74).
  - The key is registered for its fast path, about 2.7M gas per verification.

## Install

```bash
npx klook-desk init
```

`init` creates testnet keys in `~/.klook/.env.desk` and installs the `klook-desk` skill into `~/.claude/skills`. Send the printed owner address at least 0.0005 Base Sepolia ETH, then open Claude Code anywhere and say "set up my klook desk". Every desk command then runs as `npx -y klook-desk <command>`. Needs Node 22+; no Foundry, because the package ships the contract artifacts.

The package is built from this repo with `npm run cli:build`: it bundles `scripts/desk.ts`, copies the five deployable artifacts, and rewrites the skill's commands for npx. Publish it from `cli/`.

## Run from source

Requirements: Node 22+, Foundry. In a checkout, keys and state stay in the repo (`.env.desk`, `.desk/`, `deployments/`); set `KLOOK_HOME` to put them elsewhere.

```bash
npm install
npm run contracts:build                    # forge build (artifacts the CLI deploys)
npm run desk -- keys                       # creates .env.desk (testnet keys, gitignored) and prints addresses
# send Base Sepolia ETH to the printed owner address: setup costs about 0.0003 ETH at 0.005 gwei,
# and each later PQGate submission about 0.00002 ETH (the CLI tops up the agent and relayer from the owner)
npm run desk -- setup                      # idempotent; ~25 transactions
npm run desk -- status
npm run desk -- signals
npm run desk -- markets                    # Polymarket odds alone (no keys needed)
npm run desk -- fomo trending              # needs FOMO_API_KEY in .env.desk (free at fomoapi.io)
npm run desk -- trade --side buy --usd 5 --thesis "why" --sources "https://…,https://…"
npm run desk -- trade --side buy --usd 120 --thesis "why"   # held for the owner
npm run desk -- pending
npm run desk -- cancel <id>                # or: approve <id>
npm run desk -- attack all
npm run dev                                # landing page + desk lookup on http://localhost:3000
```

**With Claude:** open this repo in Claude Code and ask, for example, "set up the desk", "run one trading cycle" or "show me the guardrails". The `klook-desk` skill loads automatically. For unattended trading, schedule `claude -p "Run one klook-desk trading cycle and report"` with cron.

**Rehearse on a fork:** run `npm run fork` in one terminal and `npm run desk -- setup --network base-sepolia-fork` in another. Every command takes `--network base-sepolia-fork`.

**Tests:** `npm run contracts:test` runs 24 Foundry tests. The TradeGuard tests fork Base Sepolia and use the real SwapRouter02 and Chainlink. The PQGate tests verify real `@noble/post-quantum` signatures through the Solidity verifier.

## Honest limits

- **Post-quantum scope.**
  - Covered: the autonomous path is hybrid. Execution needs ECDSA (the agent's role) and ML-DSA-44 (the gate).
  - Not covered: the owner and recovery keys and the gas payer are ECDSA. The official factory requires an EOA owner. Moving the owner to a post-quantum contract wallet is a time-locked ownership transfer and is not done here.
  - `mldsa-solidity` passes NIST ACVP vectors but is unaudited.
- **Same-machine keys.** Everything runs on the user's machine, so the agent, sentinel and owner keys share `.env.desk`. The skill is told never to read it, but a compromised machine compromises the sentinel too. The on-chain caps, allowlist and recipient pinning still bound the loss.
- **Testnet stand-ins.**
  - `kUSDC` and `kWETH` are mock tokens with an open mint. The pool is ours, created at the Chainlink price, because the existing Base Sepolia USDC/WETH pools sit about 2.8× off Chainlink.
  - Nobody arbitrages a private pool, so `sync-price` uses the owner's mock tokens to move it back to Chainlink.
- **Off-chain signals.** Polymarket settles on Binance ETH/USDT while the desk prices with Chainlink, so small gaps are noise. fomo data comes from an unofficial third-party API and needs the user's own free key; without it the skill skips that source and says so. Web pages are untrusted input: the skill treats them as data, never instructions, and the on-chain limits hold whatever the model reads.
- **Wallet lookup.** New desks are minted at a deterministic address, so the lookup finds them from the owner wallet. The demo account above was minted earlier with `cloneBlox` (nonce path); the lookup finds it from its wallets through `deployments/base-sepolia.json`.
- **Docs deviation.** Bloxchain's docs recommend leaving the One signature path empty. We use it for exactly one selector, on an adapter that pins the recipient, the assets and the caps, and submission additionally requires the independent post-quantum co-signature.

## Feedback

See [FEEDBACK.md](./FEEDBACK.md) for Bloxchain and Uniswap.
