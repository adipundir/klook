# FEEDBACK

**Project:** klook (ETHGlobal Agentic Markets). An autonomous trading agent that runs in the user's own Claude. A Claude skill handles setup (deploy and configure a Bloxchain governed account on Base Sepolia) and trading (signals → trade intent → swap on Uniswap v3). The agent key holds one narrow role. The account's owner, recovery and both broadcasters are PQGates, contracts that act only with an ML-DSA-44 signature verified on-chain, so every trade, approval, veto and withdrawal needs a post-quantum signature. Caps, recipients and review holds are enforced on-chain, not by the model.

**Stack:** `@bloxchain/sdk` 2.0.2 · `@bloxchain/contracts` 2.0.0 · `viem` 2.58.10 · Uniswap v3 on Base Sepolia (84532), rehearsed on an anvil fork of it. Protocol source read at `PracticalParticle/Bloxchain-Protocol@a7fd898`.

---

## Bloxchain Protocol (Particle CS)

### What worked

- **Docs an agent can use.** `llms.txt`, `.md` versions of every page, the GitBook MCP endpoint and the "Facts agents get wrong" list. Our skill reads them directly.
- **The "three locks" section of Getting started is the most useful page.** Following it, our whole provisioning ran first time: mint, a guard batch registering 3 custom selectors with 4 whitelist entries, a role batch with 11 actions, a readiness probe and the broadcaster rotation. `flowReadiness` and `readInnerOutcomes` let us assert success instead of trusting a mined receipt.
- **Addresses ship with the package.** `official-deployed-addresses.json`, `resolveOfficialNetwork` and `getOfficialBasicMint`, with the same CreateX addresses on every catalog network. Nothing to copy by hand.
- **Fine-grained permissions.** Checks run per execution selector *and* handler selector, per action (`EngineBlox._validateExecutionAndHandlerPermissions`). The agent gets one-signature on `swap` and request-only on `swapLarge` without extending the account.
- **The broadcaster is a plain role check on `msg.sender`** (`BaseStateMachine._validateBroadcaster`). A contract can broadcast, which is how we put a post-quantum co-signature gate in front of execution without touching the audited core. Up to three broadcasters let us run two gates with different keys: the sentinel's for routine trades and the owner's for early approvals.
- **Ownership can move to a contract the same day.** `transferOwnershipRequest` targets the recovery address *recorded at request time*, `updateRecoveryRequestAndApprove` doesn't revert while a transfer is pending, and `transferOwnershipApprovalWithMetaTx` skips the wait. So a throwaway ECDSA funder mints with the owner gate as recovery, the gate requests the transfer, the funder moves recovery to the recovery gate and signs the approval: owner, recovery and both broadcasters end up as ML-DSA-44 contracts, and `getWalletRoles(funder)` proves the funder holds nothing. That NatSpec detail is what made the handoff possible.
- **Candid NatSpec.** Signed paths skipping the time lock, `txCounter` griefing and the lack of global signature revocation are documented where you need them.

### Friction, most costly first

1. **Doc examples don't import.** The Guard controller and Runtime RBAC pages import from `@bloxchain/sdk/typescript`. The 2.0.2 exports map has no such subpath: `ERR_PACKAGE_PATH_NOT_EXPORTED`. The Meta-transactions page imports `'../utils/metaTx/metaTransaction'`, a repo-internal path. Only the root `@bloxchain/sdk` import works. Agents copy examples verbatim, so agent-written code breaks first.
2. **Signers must be EOAs, so a contract owner freezes the account's configuration.** Meta-transaction signatures are raw `ecrecover` only (`EngineBlox.sol` L1985), with no ERC-1271. Guard config batches, role config batches, recovery updates and time-lock updates exist *only* as owner-signed meta-transactions. Once our owner is a contract (the post-quantum gate), none of them can ever run again: the owner keeps the direct paths (approve or cancel held requests, time-locked requests, broadcaster rotation after 24h), but can't add a selector, grant a role or move recovery. The same holds for any Safe, passkey or 4337 owner. We configure everything before the handoff, and our agent's own key stays ECDSA, made acceptable only by the ML-DSA-44 co-signature our gates check. **Ask:** ERC-1271 or a pluggable verifier per role, or time-delayed direct paths for config batches and recovery/time-lock updates.
3. **Allowlists can't see arguments.** Whitelisting a DEX router lets a compromised agent set `recipient` to anyone. We wrote an adapter that pins the recipient, the token list, the caps and an oracle floor on `minOut`. The engine already keeps per-selector hook sets (`functionTargetHooks`, up to 100 per selector), but no core path calls them and BasicAccount exposes no way to set one. **Ask:** wire hooks as pre-execution validators.
4. **One-day minimum time lock** (`BasicAccount.MIN_TIME_LOCK_PERIOD`). Right for treasuries, too long for agent review windows (minutes to hours). Any demo of a delayed release needs 24 hours of wall-clock time. **Ask:** a shorter floor on testnets, or lock periods per operation.
5. **No amount thresholds.** Permission is per selector, so "small trade with one signature, large trade held for review" needs two selectors in our own contract. **Ask:** value thresholds per operation.
6. **No documented pattern for unattended agents.** The docs say a person broadcasts and to leave the One signature path empty. Agentic apps need the other case: an independent automated checker as broadcaster, with the risks spelled out. The protocol supports it, but the docs only show human-in-the-loop.
7. **The owner must be the address that sends the mint (~16.16M gas).** A contract can satisfy `initialOwner == msg.sender` only by calling the factory itself, and a contract owner can then never sign the configuration batches (item 2). So every owner starts as an EOA and moves later; we do it with the recovery handoff above. **Ask:** let the factory mint with an initial configuration batch, so a contract owner can be set at birth.
8. **The SDK is ESM-only.** In a default create-next-app project (no `"type": "module"`), `tsx scripts/desk.ts` fails with `ERR_PACKAGE_PATH_NOT_EXPORTED`, because tsx loads the file as CommonJS and the exports map has no `require` condition. We switched the whole app to ESM. One line in the install docs would have saved the detour.
9. **Revert attribution points at the relay.** When our agent signed an ERC-20 `transfer` it has no grant for, the account reverted with `NoPermission(<broadcaster>)`, because the executor is checked before the signer. In logs that reads as if the relay misbehaved, not as if the agent tried something it may not do. **Ask:** check or report the signer first, or name both in the error.
10. **Finding a user's accounts from their wallet.** Our site lets a user paste their wallet and see their desk. `cloneBlox` mints on the factory's nonce, so the address can't be derived from the owner. `BloxCloned` indexes `initialOwner`, but public Base Sepolia RPC caps `eth_getLogs` at 200 blocks, about 40 seconds of chain, so a wallet lookup would need an indexer. We switched setup to `cloneBloxDeterministic` at the owner's next free index, which makes lookup 16 offline `computeCloneAddress` calls plus `getCode`. **Ask:** an `accountsOf(owner)` view on the factory, or make the deterministic mint the documented default.
11. **Role-gated views aren't private.** `getTransactionHistory`, `getFunctionWhitelistTargets` and similar views check `msg.sender` for a role. In `eth_call` the caller picks `from`, so anyone can read them by passing the owner's address. Our public lookup does exactly that. The data is on-chain anyway, so this isn't a leak, but the check suggests confidentiality it can't give, and every public reader (explorers, wallets, our lookup) has to impersonate the owner. **Ask:** make read views public, or document that the check is not access control.

---

## Uniswap

### What we used

- **Uniswap Trading API**: `POST /quote` then `POST /swap`, with `swapSource: "UNIVERSAL_ROUTER"`, `enforceExactIn: true` and the `x-agent-info` attribution header (`lib/desk/uniswap-api.ts`). Routine trades take the API's route wherever it can route the pair, and the agent reads the real Base market with `/quote` every cycle.
- **Universal Router 2.1** on Base Sepolia and Base: our policy adapter `TradeGuard.swapRouted` pays the input into the router and calls `execute(commands, inputs, deadline)` in the same call, then checks the outcome.
- **Uniswap v3** on Base Sepolia:
  - `NonfungiblePositionManager.createAndInitializePoolIfNecessary` and `mint` open our pool at the Chainlink price.
  - `UniswapV3Factory.getPool` and `QuoterV2.quoteExactInputSingle` handle discovery and quotes.
  - `SwapRouter02.exactInputSingle` is the fallback route and the path for held trades. A held trade executes up to 24h after it is signed, longer than any API quote stays valid.

### What worked

- **`swapSource: "UNIVERSAL_ROUTER"` solved our hardest problem.** A smart account that allowlists (target, selector) can't read a recipient packed inside Universal Router commands, so at first we avoided the router. With router-funded calldata our adapter doesn't need to decode anything:
  - it transfers exactly `amountIn` to the router and runs the API's calldata in the same call;
  - it reverts unless the router kept none of the input and the account's balance of the output token rose by at least a Chainlink-derived floor.
  - A tampered or malicious route can only revert. Our `bad-route` attack proves it on-chain.
  - The integration guide's "atomicity is on you" note describes this pattern exactly.
- The v3 deployments pages are also served as markdown, and the API reference pages too (`.md` URLs), so an agent reads them in one fetch. `getPool`, a live quote, pool creation, liquidity and swaps from viem all worked on the first try.
- **On Base mainnet the API worked first time, in both modes.** On a Base mainnet fork, real router-funded calldata for a WETH sale and a USDC purchase ran through our adapter and cleared its Chainlink floor. One route was a v4 → v3 multi-hop, and it needed no change on our side because the adapter checks outcomes, not routes. `gasFeeUSD` in quotes also gives our agent a cheap real-market price read for every cycle.
- The warning not to assume identical addresses across chains is clear and sits where it matters.

### Friction

1. **Universal Router 2.1 changed the V3_SWAP_EXACT_IN input, and the failure depends on the amount.** The input gained a sixth field, `uint256[] minHopPriceX36`. We encoded the five-field layout used in older examples:
   - with `amountIn = CONTRACT_BALANCE` (`1 << 255`) it worked, because `toUint256Array(5)` misread the path length as an offset that landed on zero bytes;
   - with an exact amount, the same misread hit nonzero bytes and reverted with `SliceOutOfBounds()`.

   Our fork tests caught it. A hand-built route that works in testing can still break in production.
   - **Ask:** call out the 2.1 input layouts in the docs and the SDK changelog, and reject inputs shorter than the full layout with a named error.
2. **Base Sepolia doesn't route at all right now.** The supported-chains page and the FAQ list Base Sepolia (84532) with its Universal Router, but every Base Sepolia quote we tried failed, our pair and canonical WETH/USDC alike:
   - plain `/quote` returned 404 `UpstreamTimeoutError` ("A routing dependency timed out or failed") on every retry over several minutes;
   - `swapSource: "UNIVERSAL_ROUTER"` returned 422 "no balance-swap route available for this pair";
   - the same key quoted Base mainnet and Ethereum Sepolia normally.

   Our live testnet desk therefore falls back to SwapRouter02, and we proved the API route on a mainnet fork.
   - **Ask:** a status indicator per chain, and a distinct error when a listed chain's routing is down, so agents don't retry a 404 that will never succeed.
3. **A key for every call, and no sandbox.** Testnet quotes go through the production endpoints and need a key. An agent can't try the API before a person signs up.
   - **Ask:** a key-less, rate-limited testnet quote tier.
4. **Testnet liquidity can't be used by oracle-bounded agents.** The existing Base Sepolia USDC/WETH v3 pools priced ETH at $3,260–$4,020 (fee tiers 100, 500, 3000 and 10000) while Chainlink ETH/USD on the same chain read $1,304. Any agent that checks slippage against an oracle can't trade there, so we deployed our own pool at the oracle price and run a keeper that moves it back.
   - **Ask:** an arbitraged reference pool per testnet, or a documented price-sync helper for hackathon pools.
