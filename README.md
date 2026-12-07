# StockRules

**Write a rule. The chain runs it. Every execution leaves a public receipt.**

StockRules is a programmable layer for tokenized stocks: instead of clicking
"buy" and "sell" yourself, you write small onchain programs — recurring buys,
price triggers, target-weight rebalances — and the rules execute onchain,
settle against a simulation pool, and record every execution in a public,
queryable history.

Built for **Base Stocks Maxxing — Programmable Stock Markets track**
(custom portfolios + financial tooling).

> **Testnet simulation.** StockRules runs on Base Sepolia (testnet) with mock
> assets only. It is not a trading venue, offers no real securities, and moves
> no real funds. The mock tokens (`tUSDC`, `mAAPL`, `mNVDA`, `mTSLA`) are
> simulations: they confer **no rights in any public company** — no voting
> rights, no dividends, no claim on any issuer — and have no real-world value.
> A production version of this primitive would plug into real tokenized-stock
> assets on Base (e.g. B20 tokens) and real price sources; this build is the
> self-contained rule layer.

## What it does

Three rule types, all enforced by one contract (`RuleEngine`):

| Rule | What happens |
| --- | --- |
| **Recurring buy (DCA)** | Buys a fixed tUSDC amount of one mock stock every interval you choose. |
| **Price trigger** | One-shot: buys the dip / takes profit / stops out when the feed price crosses your target, then switches itself off. |
| **Portfolio rebalance** | Keeps up to 3 mock stocks at target weights (e.g. 50/30/20). Executes only when some holding has drifted more than 5% from target. |

Execution is **permissionless**: once a rule's condition holds, anyone — you,
a friend, a keeper bot — can call `executeRule`. Rules are programs, not
reminders, and the executor is recorded on every receipt.

## Contracts

- `contracts/MockToken.sol` — minimal ERC-20 for the mock settlement coin and
  mock stocks.
- `contracts/PriceFeed.sol` — demo price feed. The owner can set exact demo
  prices; anyone can `tick()` a price by a small pseudo-random step
  (±2%, once per block) so the simulation moves on its own. Not a real price
  source.
- `contracts/RuleEngine.sol` — ledger, faucet, deposits/withdrawals, the three
  rule types, permissionless execution, and the public execution history.
  User funds are held as real mock ERC-20 by the contract; the internal ledger
  always sums to the contract's token balances.

## Run it locally

```bash
npm install
npx hardhat compile
npm run selftest            # full scripted user story + guard probes (30 checks)
npx hardhat node            # terminal 1: local chain
npm run deploy:local        # terminal 2: deploy + generate frontend config
npx serve frontend          # or any static server: python3 -m http.server -d frontend
```

Open the dashboard, connect a wallet on the local network, claim the faucet,
create a rule, and fire it.

## Deploy to Base Sepolia (project team only)

```bash
TEST_WALLET_PRIVATE_KEY=… npm run deploy:base-sepolia
```

The deploy script refuses to run on Base Sepolia unless the signer is the
project test wallet `0x111111cab58e134a2e3ecd8d3fb72488cf01fefa` with a
non-zero balance. Testnet submissions are judged the same as mainnet ones for
this quest, and no purchase or funding is required to enter.

## Layout

- `contracts/` — Solidity sources (`contracts/testing/` holds a test-only helper)
- `scripts/deploy.js` — deployment + frontend config generation
- `scripts/selftest.js` — end-to-end assertions against a fresh deployment
- `scripts/demo-local.js` — scripted demo against a deployed local instance
- `frontend/` — zero-build static dashboard (vendored ethers.js)

## License

MIT
