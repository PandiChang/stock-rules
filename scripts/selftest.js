// StockRules self-test + scripted demo.
//
// Runs against the in-process Hardhat network: deploys the full system,
// seeds the pool, then walks a complete user story with assertions at every
// step (faucet -> DCA -> price trigger buy -> price trigger sell ->
// rebalance), plus negative probes for the validation and guard paths.
// Run: npx hardhat run scripts/selftest.js
import { network } from "hardhat";
import assert from "node:assert";

const E = (n) => 10n ** 18n * BigInt(n);
let passed = 0;
function ok(name, cond) {
  assert(cond, `FAILED: ${name}`);
  passed++;
  console.log(`  PASS ${name}`);
}
async function reverts(name, promise, needle) {
  try {
    await promise;
  } catch (e) {
    ok(`${name} (reverts: ${needle})`, String(e.message).includes(needle));
    return;
  }
  assert.fail(`FAILED: ${name} - expected revert containing "${needle}"`);
}
const near = (a, b, tolBps = 100n) => {
  const diff = a > b ? a - b : b - a;
  return diff * 10_000n <= (b === 0n ? 1n : b) * tolBps;
};

async function main() {
  const { ethers } = await network.connect();
  const [owner, alice, bob, keeper] = await ethers.getSigners();
  const provider = ethers.provider;
  const increaseTime = async (s) => {
    await provider.send("evm_increaseTime", [s]);
    await provider.send("evm_mine", []);
  };

  console.log("== Deploy ==");
  const feed = await (await ethers.getContractFactory("PriceFeed")).deploy();
  const usdc = await (await ethers.getContractFactory("MockToken")).deploy("Test USD Coin (mock)", "tUSDC");
  const aapl = await (await ethers.getContractFactory("MockToken")).deploy("Simulated Apple Inc. (mock)", "mAAPL");
  const nvda = await (await ethers.getContractFactory("MockToken")).deploy("Simulated NVIDIA Corp. (mock)", "mNVDA");
  const tsla = await (await ethers.getContractFactory("MockToken")).deploy("Simulated Tesla Inc. (mock)", "mTSLA");
  const engine = await (await ethers.getContractFactory("RuleEngine")).deploy(
    await feed.getAddress(),
    await usdc.getAddress(),
    [await aapl.getAddress(), await nvda.getAddress(), await tsla.getAddress()]
  );
  const engineAddr = await engine.getAddress();
  await feed.setPrice(await aapl.getAddress(), E(232));
  await feed.setPrice(await nvda.getAddress(), E(187));
  await feed.setPrice(await tsla.getAddress(), E(248));
  // Seed pool: 100M tUSDC + 1M shares each.
  for (const [tok, amt] of [
    [usdc, E(100_000_000)],
    [aapl, E(1_000_000)],
    [nvda, E(1_000_000)],
    [tsla, E(1_000_000)],
  ]) {
    await tok.mint(owner.address, amt);
    await tok.approve(engineAddr, amt);
    await engine.fundPool(await tok.getAddress(), amt);
  }
  ok("pool seeded", (await engine.ledger(engineAddr, await usdc.getAddress())) === E(100_000_000));
  ok("prices set", (await feed.getPrice(await nvda.getAddress())) === E(187));

  console.log("== PriceFeed tick ==");
  const before = await feed.prices(await aapl.getAddress());
  await feed.connect(bob).tick(await aapl.getAddress());
  const after = await feed.prices(await aapl.getAddress());
  ok("tick moves price within +/-2%", after * 100n >= before * 98n && after * 100n <= before * 102n);
  const tickTwice = await (await ethers.getContractFactory("TickTwice")).deploy();
  await reverts("two ticks inside one block", tickTwice.tickTwice(await feed.getAddress(), await aapl.getAddress()), "already ticked");
  await feed.setPrice(await aapl.getAddress(), E(232)); // restore for later math

  console.log("== Faucet ==");
  await engine.connect(alice).claimFaucet();
  ok("alice got 10,000 tUSDC", (await engine.ledger(alice.address, await usdc.getAddress())) === E(10_000));
  ok("alice got 10 mAAPL", (await engine.ledger(alice.address, await aapl.getAddress())) === E(10));
  await reverts("faucet twice in a day", engine.connect(alice).claimFaucet(), "cooldown");

  console.log("== Deposit / withdraw round trip ==");
  await usdc.mint(alice.address, E(500));
  await usdc.connect(alice).approve(engineAddr, E(500));
  await engine.connect(alice).deposit(await usdc.getAddress(), E(500));
  ok("deposit credited", (await engine.ledger(alice.address, await usdc.getAddress())) === E(10_500));
  await engine.connect(alice).withdraw(await usdc.getAddress(), E(500));
  ok("withdraw returned tokens", (await usdc.balanceOf(alice.address)) === E(500));
  await reverts("withdraw too much", engine.connect(alice).withdraw(await usdc.getAddress(), E(99_999)), "insufficient");

  console.log("== DCA rule ==");
  const dcaId = await engine.connect(alice).createDCARule.staticCall(await nvda.getAddress(), E(100), 60);
  await engine.connect(alice).createDCARule(await nvda.getAddress(), E(100), 60);
  await reverts("execute DCA before due", engine.connect(keeper).executeRule(dcaId), "not due yet");
  await increaseTime(61);
  await engine.connect(keeper).executeRule(dcaId); // permissionless: keeper triggers Alice's rule
  const nvdaBal = await engine.ledger(alice.address, await nvda.getAddress());
  ok("DCA bought mNVDA with 100 tUSDC at $187", near(nvdaBal, E(10) + (E(100) * E(1)) / E(187), 1n));
  ok("DCA execution recorded", (await engine.executionCount()) === 1n);
  const ex0 = (await engine.getExecutions(0, 1))[0];
  ok("execution fields sane", ex0.ruleId === dcaId && ex0.isBuy === true && ex0.usdcAmount === E(100));

  console.log("== Trigger rule: buy the dip ==");
  await feed.setPrice(await aapl.getAddress(), E(210));
  const trigId = await engine.connect(alice).createTriggerRule.staticCall(await aapl.getAddress(), 0, false, E(200), E(500));
  await engine.connect(alice).createTriggerRule(await aapl.getAddress(), 0, false, E(200), E(500));
  await reverts("trigger not met at $210", engine.connect(keeper).executeRule(trigId), "price condition not met");
  await feed.setPrice(await aapl.getAddress(), E(195));
  const aaplBefore = await engine.ledger(alice.address, await aapl.getAddress());
  await engine.connect(keeper).executeRule(trigId);
  const aaplAfter = await engine.ledger(alice.address, await aapl.getAddress());
  ok("dip buy filled at $195", near(aaplAfter - aaplBefore, (E(500) * E(1)) / E(195), 1n));
  ok("trigger deactivated after firing", (await engine.getRule(trigId)).active === false);
  await reverts("one-shot trigger cannot fire twice", engine.connect(keeper).executeRule(trigId), "rule inactive");

  console.log("== Trigger rule: take-profit sell ==");
  const sellId = await engine.connect(alice).createTriggerRule.staticCall(await tsla.getAddress(), 1, true, E(300), E(5));
  await engine.connect(alice).createTriggerRule(await tsla.getAddress(), 1, true, E(300), E(5));
  await feed.setPrice(await tsla.getAddress(), E(310));
  const usdcBefore = await engine.ledger(alice.address, await usdc.getAddress());
  await engine.connect(keeper).executeRule(sellId);
  const usdcAfter = await engine.ledger(alice.address, await usdc.getAddress());
  ok("sold 5 mTSLA at $310", usdcAfter - usdcBefore === E(1550));

  console.log("== Rebalance rule ==");
  await engine.connect(bob).claimFaucet();
  await feed.setPrice(await aapl.getAddress(), E(232));
  await feed.setPrice(await nvda.getAddress(), E(187));
  await feed.setPrice(await tsla.getAddress(), E(248));
  const rbId = await engine.connect(bob).createRebalanceRule.staticCall(
    [await aapl.getAddress(), await nvda.getAddress(), await tsla.getAddress()],
    [5000, 3000, 2000]
  );
  await engine.connect(bob).createRebalanceRule(
    [await aapl.getAddress(), await nvda.getAddress(), await tsla.getAddress()],
    [5000, 3000, 2000]
  );
  await engine.connect(keeper).executeRule(rbId);
  const val = async (tok) => ((await engine.ledger(bob.address, await tok.getAddress())) * (await feed.getPrice(await tok.getAddress()))) / E(1);
  const total = (await val(aapl)) + (await val(nvda)) + (await val(tsla));
  ok("rebalance hits 50% AAPL", near(await val(aapl), (total * 50n) / 100n, 100n));
  ok("rebalance hits 30% NVDA", near(await val(nvda), (total * 30n) / 100n, 100n));
  ok("rebalance hits 20% TSLA", near(await val(tsla), (total * 20n) / 100n, 100n));
  await reverts("rebalance again with no drift", engine.connect(keeper).executeRule(rbId), "drift below threshold");

  console.log("== Validation & ownership probes ==");
  await reverts("DCA interval too short", engine.connect(alice).createDCARule(await nvda.getAddress(), E(10), 30), "interval too short");
  await reverts(
    "rebalance weights must sum to 10000",
    engine.connect(alice).createRebalanceRule([await aapl.getAddress(), await nvda.getAddress()], [5000, 4000]),
    "weights must sum"
  );
  await reverts(
    "rebalance duplicate token",
    engine.connect(alice).createRebalanceRule([await aapl.getAddress(), await aapl.getAddress()], [5000, 5000]),
    "duplicate token"
  );
  await reverts("rule on unsupported token", engine.connect(alice).createDCARule(await engine.getAddress(), E(10), 60), "not supported");
  await reverts("deactivate by non-owner", engine.connect(bob).deactivateRule(dcaId), "not rule owner");
  await engine.connect(alice).deactivateRule(dcaId);
  await reverts("execute deactivated rule", engine.connect(keeper).executeRule(dcaId), "rule inactive");
  ok("portfolioValue positive for alice", (await engine.portfolioValue(alice.address)) > 0n);

  console.log("== Regression: second-pass findings F1/F2/F5 ==");
  const [, , , , carol] = await ethers.getSigners();
  // F1: dust portfolio (1 wei of one stock) rebalances into zero legs.
  // It must revert instead of recording a phantom execution with no receipt.
  await aapl.mint(carol.address, 1n);
  await aapl.connect(carol).approve(engineAddr, 1n);
  await engine.connect(carol).deposit(await aapl.getAddress(), 1n);
  const dustId = await engine.connect(carol).createRebalanceRule.staticCall(
    [await aapl.getAddress(), await nvda.getAddress()],
    [5000, 5000]
  );
  await engine.connect(carol).createRebalanceRule([await aapl.getAddress(), await nvda.getAddress()], [5000, 5000]);
  await reverts("dust rebalance settles nothing", engine.connect(keeper).executeRule(dustId), "nothing to rebalance");
  // F2: a buy leg whose spend buys < 1 wei at the current price is skipped,
  // not a whole-rebalance revert. Fresh engine: Dave holds only a dust AAPL
  // position; the rebalance sells half of it (settles) and the NVDA buy leg
  // prices out to 0 wei at a $10^12 demo price (skipped, no revert).
  const feed3 = await (await ethers.getContractFactory("PriceFeed")).deploy();
  const usdc3 = await (await ethers.getContractFactory("MockToken")).deploy("Test USD Coin (mock)", "tUSDC");
  const aapl3 = await (await ethers.getContractFactory("MockToken")).deploy("Simulated Apple Inc. (mock)", "mAAPL");
  const nvda3 = await (await ethers.getContractFactory("MockToken")).deploy("Simulated NVIDIA Corp. (mock)", "mNVDA");
  const engine3 = await (await ethers.getContractFactory("RuleEngine")).deploy(
    await feed3.getAddress(),
    await usdc3.getAddress(),
    [await aapl3.getAddress(), await nvda3.getAddress()]
  );
  const e3 = await engine3.getAddress();
  await feed3.setPrice(await aapl3.getAddress(), E(232));
  await feed3.setPrice(await nvda3.getAddress(), 10n ** 30n); // $10^12 per share
  for (const [tok, amt] of [
    [usdc3, E(1_000_000)],
    [aapl3, E(1_000_000)],
    [nvda3, E(1_000_000)],
  ]) {
    await tok.mint(owner.address, amt);
    await tok.approve(e3, amt);
    await engine3.fundPool(await tok.getAddress(), amt);
  }
  const dave = (await ethers.getSigners())[5];
  await aapl3.mint(dave.address, 1_000_000n);
  await aapl3.connect(dave).approve(e3, 1_000_000n);
  await engine3.connect(dave).deposit(await aapl3.getAddress(), 1_000_000n);
  const f2Id = await engine3.connect(dave).createRebalanceRule.staticCall(
    [await aapl3.getAddress(), await nvda3.getAddress()],
    [5000, 5000]
  );
  await engine3.connect(dave).createRebalanceRule([await aapl3.getAddress(), await nvda3.getAddress()], [5000, 5000]);
  await engine3.connect(keeper).executeRule(f2Id);
  ok("F2 rebalance settles sell leg, skips sub-wei buy leg", (await engine3.executionCount()) === 1n);
  // F5: faucet with a stock the pool cannot cover still pays out the rest,
  // and the shortfall is observable (no FaucetShares event for that stock).
  const feed2 = await (await ethers.getContractFactory("PriceFeed")).deploy();
  const usdc2 = await (await ethers.getContractFactory("MockToken")).deploy("Test USD Coin (mock)", "tUSDC");
  const aapl2 = await (await ethers.getContractFactory("MockToken")).deploy("Simulated Apple Inc. (mock)", "mAAPL");
  const engine2 = await (await ethers.getContractFactory("RuleEngine")).deploy(
    await feed2.getAddress(),
    await usdc2.getAddress(),
    [await aapl2.getAddress()]
  );
  const e2 = await engine2.getAddress();
  await usdc2.mint(owner.address, E(100_000));
  await usdc2.approve(e2, E(100_000));
  await engine2.fundPool(await usdc2.getAddress(), E(100_000));
  await aapl2.mint(owner.address, E(5)); // only 5 shares in pool, faucet wants 10
  await aapl2.approve(e2, E(5));
  await engine2.fundPool(await aapl2.getAddress(), E(5));
  const f5tx = await engine2.connect(carol).claimFaucet();
  const f5rc = await f5tx.wait();
  const shareEvents = f5rc.logs.filter((l) => {
    try { return engine2.interface.parseLog(l)?.name === "FaucetShares"; } catch { return false; }
  });
  ok("F5 faucet pays USDC despite share shortfall", (await engine2.ledger(carol.address, await usdc2.getAddress())) === E(10_000));
  ok("F5 shortfall stock visibly skipped (no event, zero balance)",
    (await engine2.ledger(carol.address, await aapl2.getAddress())) === 0n && shareEvents.length === 0);

  console.log(`\nALL ${passed} CHECKS PASSED`);
  console.log(`Rules created: ${await engine.ruleCount()}, executions recorded: ${await engine.executionCount()}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
