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

Uniswap v3 on Base Sepolia:
- `NonfungiblePositionManager.createAndInitializePoolIfNecessary` and `mint` to open our pool at the Chainlink price.
- `UniswapV3Factory.getPool` and `QuoterV2.quoteExactInputSingle` for discovery and quotes.
- `SwapRouter02.exactInputSingle`, called by our policy adapter (`TradeGuard`) from the governed account, for every trade.

We did not use v4 or the Trading API.

### What worked

- The v3 deployments pages, also served as markdown, gave us every Base and Base Sepolia address in one read. `getPool`, a live quote, pool creation, liquidity and swaps from viem all worked on the first try.
- The warning not to assume identical addresses across chains is clear and sits where it matters.

### Friction

1. **The hardest part of an agentic app on Uniswap is putting the swap behind on-chain policy.** The docs name UniversalRouter as the preferred entrypoint, but its recipient and amounts sit inside packed command bytes. A smart account that allowlists (target, selector) can't tell a normal swap from one that pays an attacker. We chose SwapRouter02 because its typed params let our adapter pin `recipient` to the account and check `amountOutMinimum` against an oracle.
   - **Ask:** a reference "guarded swap" for smart accounts and agents, either a Solidity decoder for UniversalRouter commands or a recipient-locked entrypoint.
   - **Ask:** an explicit support status for SwapRouter02 in contract-to-contract integrations.
2. **Testnet liquidity can't be used by oracle-bounded agents.** The existing Base Sepolia USDC/WETH v3 pools priced ETH at $3,260–$4,020 (fee tiers 100, 500, 3000 and 10000) while Chainlink ETH/USD on the same chain read $1,304. Any agent that checks slippage against an oracle cannot trade there. We deployed our own pool at the oracle price and run a keeper that moves it back.
   - **Ask:** an arbitraged reference pool per testnet, or a documented price-sync helper for hackathon pools.
