// End-to-end demo against the DEPLOYED instance on the local node
// (same calls the frontend makes). Run hardhat node + deploy first.
import { JsonRpcProvider, Contract, Wallet, NonceManager, parseEther, formatEther } from "ethers";
import deployment from "../deployment.json" with { type: "json" };
import { readFileSync } from "node:fs";

const abi = (name) => JSON.parse(readFileSync(new URL(`../artifacts/contracts/${name}.sol/${name}.json`, import.meta.url))).abi;
const provider = new JsonRpcProvider("http://127.0.0.1:8545");
// Hardhat node default accounts #1 and #2 (well-known local test keys, node-local only).
// NonceManager: rapid consecutive sends against the local node otherwise race on nonce.
const alice = new NonceManager(new Wallet("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d", provider));
const keeper = new NonceManager(new Wallet("0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a", provider));
const feed = new Contract(deployment.priceFeed, abi("PriceFeed"), alice);
const engine = new Contract(deployment.ruleEngine, abi("RuleEngine"), alice);
const nvda = deployment.stocks[1].address;

const aliceAddr = await alice.getAddress();
console.log("demo user:", aliceAddr);
await (await engine.claimFaucet()).wait();
console.log("faucet claimed; tUSDC ledger =", formatEther(await engine.ledger(aliceAddr, deployment.usdc)));
const id = await engine.createDCARule.staticCall(nvda, parseEther("100"), 60);
await (await engine.createDCARule(nvda, parseEther("100"), 60)).wait();
console.log("DCA rule created, id =", id.toString());
await provider.send("evm_increaseTime", [61]);
await provider.send("evm_mine", []);
await (await engine.connect(keeper).executeRule(id)).wait();
console.log("keeper executed the rule (permissionless)");
console.log("alice mNVDA ledger =", formatEther(await engine.ledger(aliceAddr, nvda)));
const page = await engine.getExecutions(0, 10);
console.log("executions onchain:", page.length, "| first: rule", page[0].ruleId.toString(), "buy", formatEther(page[0].tokenAmount), "mNVDA for", formatEther(page[0].usdcAmount), "tUSDC @ $", formatEther(page[0].price));
console.log("portfolio value:", formatEther(await engine.portfolioValue(aliceAddr)), "USD");
console.log("DEMO OK");
