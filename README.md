# klook: your Claude trades, the chain decides

An autonomous ETH/USD trading agent that runs in **your own Claude** through a Claude skill. Its funds sit in a **Bloxchain governed account**, it trades on **Uniswap** along routes from the **Uniswap Trading API** through a policy contract that checks every outcome on-chain, and **every key that governs the funds is post-quantum**: the account's owner, recovery and both broadcasters are **PQGates**, contracts that act only with an **ML-DSA-44 (FIPS 204)** signature verified on-chain. The agent's own key is the only classical (ECDSA) key left, because Bloxchain verifies signers with `ecrecover`, and nothing it signs lands without an ML-DSA-44 co-signature.

Built for ETHGlobal Agentic Markets: **Bloxchain (ParticleCS)** and **Uniswap Foundation** tracks. Network: **Base Sepolia (84532)**.

The website (`npm run dev`) is a landing page with a one-line install and a **desk lookup**: paste a desk account or the wallet behind it, and `/desk?address=…` shows its limits, holdings, which signature scheme holds each protected role, and every trade the agent requested (completed, held, cancelled, vetoed or refused), read from Bloxchain's on-chain records.

## How it works

```mermaid
flowchart LR
  subgraph Local["Your machine"]
    C[Claude + klook-desk skill] -->|intent + thesis| A[Agent key<br/>ECDSA, KLOOK_TRADER]
    C -.->|"/quote, /swap"| API[Uniswap Trading API]
    A -->|signed meta-tx| S[Sentinel<br/>deterministic checks<br/>ML-DSA-44 key]
    O[You: owner<br/>ML-DSA-44 key]
    R[You, offline: recovery<br/>ML-DSA-44 key]
  end
  S -->|"submit(call, sig)"| SG[Sentinel PQGate<br/>broadcaster]
  O -->|"approve, cancel, withdraw"| OG[Owner PQGate<br/>owner + broadcaster]
  R -->|"veto, take over"| RG[Recovery PQGate<br/>recovery]
  SG --> B[Bloxchain account<br/>roles, allowlists, 24h time lock]
  OG --> B
  RG --> B
  B -->|"TradeGuard.swapRouted / swap / swapLarge"| T[TradeGuard<br/>caps, assets, oracle floor,<br/>output checked at the account]
  T -->|"API route: execute(commands, inputs)"| UR[Universal Router]
  UR --> U[Uniswap pools]
  T -->|"held trades, fallback: exactInputSingle"| U
```

| Key | Scheme | Holds on the account | What it can do |
|---|---|---|---|
| Agent (Claude via the skill) | ECDSA | custom role `KLOOK_TRADER` | Sign a swap up to $25, request a larger one, sign an early approval. Each lands only through a PQGate, so it always needs an ML-DSA-44 signature too. |
| Sentinel (local, deterministic code) | ML-DSA-44 | the **sentinel PQGate** is a broadcaster | Co-sign a routine trade after re-checking caps, budget, pool vs oracle, rate limit and a dry run. |
| Owner (you) | ML-DSA-44 | the **owner PQGate** is owner and a second broadcaster | Approve held trades early, cancel them, approve them after 24h, request withdrawals (24h), rotate the sentinel gate (24h). |
| Recovery (you, offline) | ML-DSA-44 | the **recovery PQGate** is recovery | Veto any held trade or withdrawal; take ownership after the 24h lock. |
| Funder | ECDSA | **nothing** after setup (checked on-chain) | Pays gas. It owned the account for the minute of setup. |
| Relayer | ECDSA | nothing | Pays gas for gate submissions; anyone may relay. |

`TradeGuard` is the only swap path: output always paid to the account, allowlisted assets, $25 routine, $500 large and $100 daily caps, and a Chainlink-derived minimum output. It has two routes:

- **Uniswap API route** (`swapRouted`, routine trades): the CLI asks the Trading API for a route with `swapSource: UNIVERSAL_ROUTER`. TradeGuard pays exactly the input into the Universal Router and runs the API's calldata in the same call, then reverts unless the router kept none of the input and the account received at least the oracle floor. TradeGuard never reads the route; the outcome is what it checks, so a wrong or malicious route can only revert (`bad-route` below).
- **SwapRouter02** (`swap`, `swapLarge`): `exactInputSingle` on the desk's pool with `recipient = account`. Held trades use it because they execute up to 24h after signing, longer than an API quote stays valid. Routine trades fall back to it when there is no `UNISWAP_API_KEY` or the API can't route the pair.

On Base Sepolia the Trading API currently fails to route anything, even canonical WETH/USDC: `/quote` returns 404 `UpstreamTimeoutError`, and the router-balance mode returns 422. So live testnet trades print the API's error and fall back to SwapRouter02. `npm run uniswap:check` runs the API route end to end on a Base mainnet fork instead:
- it gets real `/quote` and `/swap` calldata for a WETH sale and a USDC purchase, including v4 → v3 multi-hop routes;
- TradeGuard pays the input into the Universal Router, runs the calldata, and checks the output against Chainlink;
- it also checks that a route paying someone else reverts.

The agent also reads the real Uniswap market live through the API every cycle: the `uniswap` field in `signals` is what a routine-size trade would get on Base mainnet in each direction, compared with the oracle.

**Routine trade (≤ $25).** The CLI gets the route, the agent signs a Bloxchain meta-transaction for `TradeGuard.swapRouted`, and the sentinel re-derives everything from the signed bytes. It checks the route's commands (swaps, sweeps and balance checks only, nothing allowed to fail, every payout to the account), caps, budget, pool vs oracle, rate limit and a dry run, then signs the sentinel gate's digest with ML-DSA-44. The gate verifies it on-chain (about 2.7M gas) and calls the account, which checks roles and the allowlist and executes.

**Held trade (> $25, ≤ $500).** The agent can only post a time-locked request. The owner can approve it now (the agent signs the approval, and only the owner gate submits it, with the owner's ML-DSA-44 signature), cancel it, or approve it after 24h. The recovery can veto it.

**Withdrawal.** Only the owner gate can request one; it waits out the 24h lock, and the recovery can veto it until then.

### What a quantum attacker gets

Assume an attacker who can recover any secp256k1 private key from its public key, so every ECDSA key above.

| The attacker... | Result on-chain |
|---|---|
| signs a swap with the agent's key and a forged ML-DSA-44 key | sentinel PQGate `BadSignature` (`forged-pq`) |
| signs a withdrawal for the owner gate with a forged ML-DSA-44 key | owner PQGate `BadSignature` (`forged-owner`) |
| uses the funder key that owned the account during setup | account `NoPermission`: the funder holds no role (`funder-takeover`) |
| replays harvested signatures | every gate digest binds the chain, the gate, the account, a nonce and the exact call; Bloxchain meta-transactions carry per-signer nonces and deadlines |

So funds move only with an ML-DSA-44 signature verified on-chain. The residual risk is an attacker who *also* controls the sentinel machine: they get routine trades inside TradeGuard's caps, paid back to the account. They still can't withdraw or change policy.

### How ownership becomes post-quantum

Bloxchain mints with the sending address as owner, and its configuration batches need an `ecrecover` owner signature. So a throwaway ECDSA funder configures the account first and then hands every protected role to a gate, without waiting out the 24h lock (`lib/desk/setup.ts`):

1. Deploy the three gates against the account's address, predicted from a deterministic `cloneBloxDeterministic` slot.
2. Mint with the funder as owner, the **sentinel gate as broadcaster** and the **owner gate as recovery**.
3. The funder signs the guard batch, role batch and TradeGuard allowances; the sentinel gate submits them.
4. The funder adds the owner gate as a second broadcaster (request, then signed approval).
5. The owner gate, as recovery, calls `transferOwnershipRequest()` with the owner's ML-DSA-44 key. The funder moves recovery to the recovery gate, then signs `transferOwnershipApprovalWithMetaTx`. Ownership goes to the address recorded at request time: the owner gate.
6. Setup reads the account back and fails unless owner, recovery and both broadcasters are gates and `getWalletRoles(funder)` is empty.

### Signals, on-chain and off

| Source | How | What it gives |
|---|---|---|
| Chainlink ETH/USD, the pool, the account | `npm run desk -- signals` | 15m/1h momentum, realized volatility, pool deviation, inventory, budget left |
| [Polymarket](https://polymarket.com) | Public Gamma API, no key (`npm run desk -- markets`, also inside `signals`) | Current-hour "ETH Up or Down" odds, and the daily "Ethereum above ___" strike ladder turned into a market-implied price and P(above Chainlink spot) |
| [Uniswap Trading API](https://developers.uniswap.org) | `/quote` on Base mainnet with `UNISWAP_API_KEY`, inside `signals` | What a routine-size trade would execute at on the real market, buy and sell, with spread, gas and route, compared with the oracle |
| [fomo](https://fomo.family) | [fomoapi.io](https://fomoapi.io), an unofficial fomo.family API, with a free `FOMO_API_KEY` (`npm run desk -- fomo trending`) | What fomo traders are buying: trending and most-held boards, trader theses |
| The open web | Claude's own web search and fetch tools, as the skill instructs | ETH and crypto news from the last 24 hours, used as confirmation or veto only |

The thesis, the evidence URLs (`--sources`) and the signal snapshot are hashed into the trade intent, and the hash goes on-chain in TradeGuard's `TradeExecuted` event.

### Rejected on-chain

`npm run desk -- attack all` lands seven attacks as real transactions:

| Attack | Rejected by |
|---|---|
| `agent-direct`: the agent submits its own signed swap, skipping the sentinel and the gates | account `NoPermission(agent)`: the agent is not a broadcaster |
| `drain`: a prompt-injected agent signs `transfer(attacker, all USD)` and the sentinel co-signs | account `NoPermission`: the agent's role has no grant for `transfer` |
| `oversize`: a swap at 10× the routine cap, co-signed by a compromised sentinel | TradeGuard `TradeTooLarge`; the account records the request as `FAILED` |
| `bad-route`: a poisoned Universal Router route (think tampered API response) pays the output to the attacker, co-signed by a compromised sentinel | TradeGuard `InsufficientOutput(0, floor)`: the account received nothing; recorded as `FAILED` |
| `forged-pq`: the agent's ECDSA key plus a different ML-DSA-44 key | sentinel PQGate `BadSignature()` |
| `funder-takeover`: the funder's old ECDSA key asks for a withdrawal of all USD | account `NoPermission(funder)` |
| `forged-owner`: a withdrawal signed for the owner gate with a forged ML-DSA-44 key | owner PQGate `BadSignature()` |

## Live on Base Sepolia

| Contract | Address |
|---|---|
| Bloxchain account (BasicAccount, official BasicFactory) | [`0x9Dc89BCA4e3Ab15cfb175fBB02362E6d10dEaf7d`](https://sepolia.basescan.org/address/0x9Dc89BCA4e3Ab15cfb175fBB02362E6d10dEaf7d) · [bloxchain.app](https://bloxchain.app/workspace/84532/0x9Dc89BCA4e3Ab15cfb175fBB02362E6d10dEaf7d) |
| Sentinel PQGate (broadcaster) | [`0xac14ddfdf728de03e0fd63e53069a7cd12f0c996`](https://sepolia.basescan.org/address/0xac14ddfdf728de03e0fd63e53069a7cd12f0c996) |
| Owner PQGate (owner + broadcaster) | [`0x68fe5479a0851945ea85e6e84c14b0bcdc6e2dbb`](https://sepolia.basescan.org/address/0x68fe5479a0851945ea85e6e84c14b0bcdc6e2dbb) |
| Recovery PQGate (recovery) | [`0x7bd3ff19b6650e7c47d26accbbe1c84ed3803d76`](https://sepolia.basescan.org/address/0x7bd3ff19b6650e7c47d26accbbe1c84ed3803d76) |
| TradeGuard | [`0x7c0517c1c5b56f5a699f071a4d46dbcf4b08cb3e`](https://sepolia.basescan.org/address/0x7c0517c1c5b56f5a699f071a4d46dbcf4b08cb3e) |
| ML-DSA-44 verifier | [`0xab13c50a242816fe685d2e8ad4419bfe541e1be2`](https://sepolia.basescan.org/address/0xab13c50a242816fe685d2e8ad4419bfe541e1be2) |
| kUSDC / kWETH / Uniswap v3 pool (0.05%) | [`0x8e5a…3c9a`](https://sepolia.basescan.org/address/0x8e5addffb8e3a527dc91f49738d59c8b90163c9a) / [`0x0509…5242`](https://sepolia.basescan.org/address/0x05094ee3225c80b83775d820fc70e094c1c85242) / [`0xE400…e092`](https://sepolia.basescan.org/address/0xE400BA43f9ec9A89E359646fEF0E039D7D0de092) |

| Demo action | On-chain result | Tx |
|---|---|---|
| Routine $5 buy: agent ECDSA + sentinel ML-DSA-44 via the sentinel gate | record #8 `COMPLETED` | [`0x3634…824b`](https://sepolia.basescan.org/tx/0x36347502ccaf536211d533a98e0b1b1842fdfaf3fde0b5d16d86856e7ae7824b) |
| $120 buy, above the routine cap | time-locked request #9 | [`0xf306…49b0`](https://sepolia.basescan.org/tx/0xf306b98c7ff78aa4b057015615fa570705076b6bbe485c07ac54e5d603c649b0) |
| Owner approves #9 early: agent signs, owner gate submits with the owner's ML-DSA-44 signature | record #9 `COMPLETED`, swapped | [`0xe7cc…ce53`](https://sepolia.basescan.org/tx/0xe7ccc3df1fd943a3c58e8bff5ceaff65f3f5ec1b8140f57e2ea047591793ce53) |
| $60 sell held as #10, owner gate cancels | record #10 `CANCELLED` | [`0xd52a…0918`](https://sepolia.basescan.org/tx/0xd52a88830d307f294b791a996a089ab16a9c3bf70f12c617f798c4ffec6a0918) |
| $40 buy held as #11, recovery gate vetoes (slow-path ML-DSA-44) | record #11 `CANCELLED` | [`0xba37…952d`](https://sepolia.basescan.org/tx/0xba372e46a6cab9de0dc09283382de0e05047e32ea290ea3e2cd521b88045952d) |
| Owner gate requests a 10 kUSDC withdrawal | request #12, held 24h | [`0xed11…6206`](https://sepolia.basescan.org/tx/0xed115884ff7066e77025a1a83e2f8b339ba5ca96e8a2b1b738733fe431476206) |
| Attack `agent-direct` | reverted `NoPermission(agent)` | [`0x89c7…2130`](https://sepolia.basescan.org/tx/0x89c740fd8a9a9eb6f1a798991bef20598915121b8b6d9b48629cbc5ad54e2130) |
| Attack `drain` | reverted `NoPermission` | [`0x3ba5…c42b`](https://sepolia.basescan.org/tx/0x3ba599f44abc5a84126b9cac4455c3edb241050be2afe08db36760727c0bc42b) |
| Attack `oversize` ($250) | TradeGuard `TradeTooLarge`; record #13 `FAILED` | [`0xdca1…c19b`](https://sepolia.basescan.org/tx/0xdca1a3c6260b87c13a3c545dc9b20a25c203903928453e860cd9f6950858c19b) |
| Attack `forged-pq` | reverted `BadSignature()` in the sentinel gate | [`0x7f50…78a9`](https://sepolia.basescan.org/tx/0x7f50bcbb0a8d107681d2ead822637639466135c6bb3ca03519a3b58f8ffa78a9) |
| Attack `funder-takeover` | reverted `NoPermission(funder)` | [`0xaf3d…75b7`](https://sepolia.basescan.org/tx/0xaf3ddbf744d67ad3e486044df086ebd03d0f0b16f9dd12f65ddb84dc3fe775b7) |
| Attack `forged-owner` | reverted `BadSignature()` in the owner gate | [`0xb888…f1e4`](https://sepolia.basescan.org/tx/0xb8886929fd050b183e390cb65ba8c18975587ff35adf216e5a4d21582577f1e4) |

| Setup step (the handoff) | Tx |
|---|---|
| Mint: funder owner, sentinel gate broadcaster, owner gate recovery | [`0x908a…2280`](https://sepolia.basescan.org/tx/0x908a8899bbca32bb1602ce4e34b0d84dd37a43b9cf0536d5cfd73f3dcd612280) |
| Guard batch / role batch (funder-signed, sentinel gate submits) | [`0x0099…e612`](https://sepolia.basescan.org/tx/0x0099f1c44937e536aefaf1104a255b9ba83fe6475df9ac8c3de57fa68398e612) / [`0x39e7…f884`](https://sepolia.basescan.org/tx/0x39e7ef7689220203e5b4a7436210f8c1cf8cde10f40e858ca9a082b54ab8f884) |
| Owner gate becomes a second broadcaster (request, signed approval) | [`0x17f1…b5a0`](https://sepolia.basescan.org/tx/0x17f17a47020c5371d4a96516b79282bc20ebd8742b36bbc0743417479ce0b5a0), [`0x65e6…8cde`](https://sepolia.basescan.org/tx/0x65e648ae2458b5184a2af214e037ebb33618e5b31eedc4ad6719496c1ef88cde) |
| Owner gate (as recovery) requests ownership with its ML-DSA-44 key | [`0x5b0e…b279`](https://sepolia.basescan.org/tx/0x5b0e3259d7ea7522c39fa3775fd696d0941a8f2c8bd79d161768b13fcd9db279) |
| Recovery moves to the recovery gate; funder approves the transfer | [`0xc8ed…aa04`](https://sepolia.basescan.org/tx/0xc8ed5c9a7251e3a0694f6b2df609bd35eebd697f344ac01ad095b20e29bfaa04), [`0x2ef7…fcf3`](https://sepolia.basescan.org/tx/0x2ef76bde3750b9e174350db2b63ec17de8d19888908669bfafffe314c253fcf3) |

Every other setup transaction is in `deployments/base-sepolia.json`.

<details>
<summary>The first, hybrid desk (v1): ECDSA owner, PQGate as the only broadcaster</summary>

Account [`0x8496a139aA0Ad2e7d7A3D2b8318fa16582a5e73E`](https://sepolia.basescan.org/address/0x8496a139aA0Ad2e7d7A3D2b8318fa16582a5e73E), recorded in `deployments/base-sepolia-v1.json`.

| Demo action | On-chain result | Tx |
|---|---|---|
| Routine $5 buy through PQGate | record #6 `COMPLETED` | [`0x7a22…03d2de`](https://sepolia.basescan.org/tx/0x7a224ab70a0cc2003b907409b435ff7c52d6675578eae6c6b170f46d7803d2de) |
| Agent submits its own signed swap | reverted `NoPermission(agent)` | [`0xadbe…f675`](https://sepolia.basescan.org/tx/0xadbe4853a6aef742cba6f97be6965d614df38dd124e9aa0cc9b82efd210ff675) |
| $120 buy held, owner cancels | record #7 `CANCELLED` | [`0x73d1…34fa`](https://sepolia.basescan.org/tx/0x73d1b6126ea6c2e77bcfcf4efd289ee09f634e9a69bf9509570355c7355a34fa) |
| $60 sell held, owner (ECDSA) approves through PQGate | record #8 `COMPLETED` | [`0xb20d…9ada`](https://sepolia.basescan.org/tx/0xb20db26866560b98a29f66a1e5b2c7319c2f7526e6393e2ab16af3d455c59ada) |
| Attacks `drain`, `oversize`, `forged-pq` | `NoPermission`, `FAILED`, `BadSignature()` | [`0xbf74…0b84`](https://sepolia.basescan.org/tx/0xbf744dc0134c30273028e80c336ffcd09493fc15891b01144319ba45860f0b84), [`0xe960…c01c`](https://sepolia.basescan.org/tx/0xe96079c78616239ad35cae0bddfb7952856ff6456046c1c3c03d422dff50c01c), [`0x2058…495f`](https://sepolia.basescan.org/tx/0x20582a9cf1430675c133fb0a06e1d4c0e9ffb8a0fec7f7bb15472bed6d45495f) |

</details>

## Test it

1. **Look:** run `npm run dev` and open `/desk?address=0x9Dc89BCA4e3Ab15cfb175fBB02362E6d10dEaf7d`. Owner, recovery and both broadcasters show as ML-DSA-44, with every request and its outcome.
2. **Run every flow on a fork in about a minute:** `npm install && npm run contracts:build`, then `npm run fork` in one terminal and `npm run e2e` in another. It uses throwaway keys, deploys a fresh desk and asserts 15 on-chain outcomes: setup ends post-quantum, a routine trade through SwapRouter02 and one along a Universal Router route, early owner approval, owner cancel, recovery veto, seven rejected attacks, and a withdrawal the owner gate releases after the 24h lock (fork time travel). The routed trade uses a one-hop route built locally, because the fork's tokens exist only on the fork and the API can't route them; step 4 covers API routes.
3. **Contracts:** `npm run contracts:test` runs 30 Foundry tests. TradeGuard's fork Base Sepolia and use the real SwapRouter02, Universal Router and Chainlink, including routes that pay someone else, leave input in the router or fall short of the oracle floor. PQGate's verify real `@noble/post-quantum` signatures through the Solidity verifier.
4. **Uniswap API routes against real liquidity:** with `UNISWAP_API_KEY` in `.env.desk`, run `npm run fork:base` in one terminal and `npm run uniswap:check` in another. A fresh TradeGuard on a Base mainnet fork takes the API's routes for a WETH sale and a USDC purchase, and rejects a route that pays someone else (5 checks).
5. **Your own desk with Claude:** see Install.

## Install

klook is a Claude Code skill. The skill folder carries everything it runs: `SKILL.md`, the desk script (`scripts/klook-desk.mjs`, every dependency bundled) and the contract artifacts setup deploys. There is no package to install and no init step.

```bash
claude plugin install klook-desk --marketplace adipundir/klook
```

Or, inside Claude Code: `/plugin marketplace add adipundir/klook`, then `/plugin install klook-desk@klook`. To install without the plugin system, copy `plugin/skills/klook-desk/` from this repo to `~/.claude/skills/klook-desk/`.

Then say "set up my klook desk". On first run the skill creates testnet keys in `~/.klook/.env.desk` and asks you to send the funder address at least 0.001 Base Sepolia ETH. Needs Node 22+; no Foundry. Reads and the agent's own trades run without permission prompts. Owner actions (approve, cancel, withdraw), setup and attacks still ask you first.

The skill is built from this repo with `npm run skill:build`: it bundles `scripts/desk.ts`, copies the five deployable artifacts and points the skill's commands at the bundled script. The marketplace catalog is `.claude-plugin/marketplace.json`.

## Run from source

Requirements: Node 22+, Foundry. In a checkout, keys and state stay in the repo (`.env.desk`, `.desk/`, `deployments/`); set `KLOOK_HOME` to put them elsewhere.

```bash
npm install
npm run contracts:build                    # forge build (artifacts the CLI deploys)
npm run desk -- keys                       # creates or upgrades .env.desk (gitignored) and prints addresses
# send Base Sepolia ETH to the funder: setup costs about 0.0005 ETH at 0.005 gwei, each gate submission about 0.00002
npm run desk -- setup                      # idempotent; ends with every protected role on a PQGate
npm run desk -- status
npm run desk -- signals
npm run desk -- markets                    # Polymarket odds alone (no keys needed)
npm run desk -- fomo trending              # needs FOMO_API_KEY in .env.desk (free at fomoapi.io)
npm run desk -- trade --side buy --usd 5 --thesis "why" --sources "https://…,https://…"
#   routed by the Uniswap API when UNISWAP_API_KEY is in .env.desk (free at developers.uniswap.org/dashboard);
#   --route api|local|direct picks the route explicitly
npm run desk -- trade --side buy --usd 120 --thesis "why"   # held for the owner
npm run desk -- pending
npm run desk -- approve <id>               # or: cancel <id>, cancel <id> --by recovery
npm run desk -- withdraw --token kUSDC --amount 10 --to 0x…
npm run desk -- attack all
npm run dev                                # landing page + desk lookup on http://localhost:3000
```

**With Claude:** open this repo in Claude Code and ask, for example, "set up the desk", "run one trading cycle" or "show me the guardrails". The `klook-desk` skill loads automatically. For unattended trading, schedule `claude -p "Run one klook-desk trading cycle and report"` with cron.

**Rehearse on a fork:** `npm run fork`, then any command with `--network base-sepolia-fork`.

**Deploy the site:** `npm run build`. Link previews need absolute URLs: Vercel fills in the deployment URL, and any other host needs `SITE_URL` (for example `SITE_URL=https://klook.example`).

## Repository

| Path | What |
|---|---|
| `.claude/skills/klook-desk/SKILL.md` | The Claude skill: setup, trading cycle, internet signals, playbook, review queue, guardrail demo |
| `scripts/desk.ts` | Desk CLI the skill drives (`npm run desk -- help`) |
| `scripts/e2e.ts` | One-command end-to-end test on a fork (`npm run e2e`) |
| `lib/desk/bloxchain.ts` | Bloxchain integration: deterministic mint, grants, gate entry points, config batches through the sentinel gate, the post-quantum handoff and its on-chain check |
| `lib/desk/setup.ts` | Resumable setup pipeline, ending with every protected role on a PQGate |
| `lib/desk/trade.ts` | Routes, agent signing, sentinel review (route checks included), gate submission, held requests, approvals, vetoes, withdrawals, attacks |
| `lib/desk/uniswap-api.ts` | Uniswap Trading API client: `/quote` and `/swap` with `swapSource: UNIVERSAL_ROUTER`, decoded into `execute`'s arguments |
| `lib/desk/pq.ts` | ML-DSA-44 keys (`@noble/post-quantum`), verifier deploy and key registration, gate signing |
| `lib/desk/uniswap.ts` | Pool creation at the Chainlink price, QuoterV2 quotes, testnet price keeper |
| `lib/desk/signals.ts`, `lib/desk/web.ts` | Chainlink momentum and volatility, pool deviation, Fear & Greed, Polymarket odds, fomo boards |
| `contracts/src/TradeGuard.sol`, `PQGate.sol`, `MockERC20.sol` | Contracts, with Foundry tests in `contracts/test/` |
| `app/`, `lib/lookup.ts` | Landing page and the desk lookup (`/desk?address=…`) |
| `plugin/`, `.claude-plugin/marketplace.json` | The installable skill (a Claude Code plugin), built by `npm run skill:build` |
| `deployments/` | Addresses and setup transaction hashes (`base-sepolia.json` is v2, `base-sepolia-v1.json` the hybrid desk) |

### Sponsor integrations

- **Bloxchain** (`@bloxchain/sdk` 2.0.2, `@bloxchain/contracts` 2.0.0, official `createx-v1.1.0` addresses), in `lib/desk/bloxchain.ts`:
  - `predictAccount` and `mintAccount`: `cloneBloxDeterministic` from the official BasicFactory at a precomputed slot, so the gates exist before the account and the funder's wallet alone finds it later.
  - `guardActions`, `roleActions`, `deskGrants`: custom selectors and whitelists, the `KLOOK_TRADER` role, and grants for the owner (approve, cancel, time-locked `transfer`) and the recovery (veto).
  - `submitGuardBatch`, `submitRoleBatch`, `submitGovernedApprove`: owner-signed meta-transactions submitted by the sentinel gate.
  - `addOwnerGateAsBroadcaster`, `handOwnershipToGates`, `assertPostQuantumRoles`: `updateBroadcasterRequest` + `updateBroadcasterApprovalWithMetaTx`, `transferOwnershipRequest`, `updateRecoveryRequestAndApprove`, `transferOwnershipApprovalWithMetaTx`, then `owner`, `getRecovery`, `getBroadcasters` and `getWalletRoles` checks.
  - `lib/desk/trade.ts`: `executeWithTimeLock` for held trades and withdrawals, `approveTimeLockExecutionWithMetaTx` (agent-signed, owner gate submits), `approveTimeLockExecution` and `cancelTimeLockExecution` from the gates.
  - `lib/lookup.ts`: `getTransactionHistory` for the whole trade history in one call, with role holders checked for PQGates.
- **Uniswap** (Base Sepolia, plus Base mainnet for API reads and the fork check):
  - **Trading API:** `uniswapRoute` in `lib/desk/uniswap-api.ts` calls `/quote` then `/swap` with `swapSource: "UNIVERSAL_ROUTER"`, `enforceExactIn` and `x-agent-info`. `buildRoute` in `lib/desk/trade.ts` checks the calldata targets the router TradeGuard pays, and `checkRoute` is the sentinel's command-by-command check. `uniswapMarket` reads the real Base market for `signals`, and `scripts/uniswap-fork.ts` runs API routes through TradeGuard on a Base mainnet fork.
  - **Universal Router:** `TradeGuard.swapRouted` funds the router, runs `execute(commands, inputs, deadline)` and checks the outcome (`contracts/src/TradeGuard.sol` L152–179).
  - **v3:** `TradeGuard._execute` calls `SwapRouter02.exactInputSingle` with `recipient = account` (L322–339). The oracle floor both paths enforce is computed in `_quote` (L296–308). Pool creation and liquidity go through `NonfungiblePositionManager` in `createPool`, and quotes come from `QuoterV2.quoteExactInputSingle` in `quoteExactIn` (`lib/desk/uniswap.ts`).
- **Post-quantum:**
  - `PQGate.submit` verifies ML-DSA-44 through [skalenetwork/mldsa-solidity](https://github.com/skalenetwork/mldsa-solidity) (`contracts/src/PQGate.sol` L55–74); one contract, three instances, three keys.
  - The sentinel and owner keys are registered for the fast path (about 2.7M gas per verification); the cold recovery key verifies on the slow path (about 5.9M).

## Honest limits

- **Post-quantum scope.**
  - Covered: owner, recovery and both broadcasters are ML-DSA-44 gates, and every path that moves funds or changes a held request needs an ML-DSA-44 signature verified on-chain.
  - Not covered: the agent's meta-transaction signature is ECDSA because Bloxchain verifies signers with `ecrecover`; it is always paired with an ML-DSA-44 signature. Gas payers are ECDSA and hold no authority. The agent can still post time-locked *requests* on its own; they only become trades with a PQ approval or after the lock with the owner gate.
  - `mldsa-solidity` passes NIST ACVP vectors but is unaudited.
- **The configuration is frozen after the handoff.** Bloxchain's guard batches, role batches and recovery or time-lock updates need an `ecrecover` owner signature, which a contract owner can't produce. The owner gate keeps approvals, cancellations, withdrawals and broadcaster rotation; new selectors or limits mean a new desk. `setup --new` archives the current desk and builds the next one, reusing its tokens, pool, verifier and registered keys. See FEEDBACK.md.
- **Same-machine keys.** The agent, sentinel and owner keys share `.env.desk` on the user's machine. The skill never reads it, but a compromised machine compromises the sentinel and the owner key. The recovery key belongs offline, and the on-chain caps, allowlist and recipient pinning bound what a compromised machine can do.
- **Testnet stand-ins.** `kUSDC` and `kWETH` are mock tokens with an open mint. The pool is ours, created at the Chainlink price, because the existing Base Sepolia USDC/WETH pools sit about 2.8× off Chainlink. Nobody arbitrages a private pool, so `sync-price` moves it back to Chainlink with the funder's mock tokens.
- **Uniswap API routes are routine-only, and not live on Base Sepolia yet.** A held trade executes up to 24h after signing, longer than an API quote stays valid, so held trades swap through SwapRouter02 at approval time. The API doesn't currently route Base Sepolia pairs, so live routine trades fall back to SwapRouter02; the API route is proven on a Base mainnet fork (`npm run uniswap:check`).
- **Off-chain signals.** Polymarket settles on Binance ETH/USDT while the desk prices with Chainlink, so small gaps are noise. fomo data comes from an unofficial third-party API and needs the user's own free key. Web pages are untrusted input: the skill treats them as data, never instructions, and the on-chain limits hold whatever the model reads.
- **Docs deviation.** Bloxchain's docs recommend leaving the One signature path empty. We use it for the two routine selectors (`swap`, `swapRouted`), on an adapter that pins the payout to the account, the assets and the caps, and submission additionally needs the sentinel's ML-DSA-44 signature.

## Feedback

See [FEEDBACK.md](./FEEDBACK.md) for Bloxchain and Uniswap.
