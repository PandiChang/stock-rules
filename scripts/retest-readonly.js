// StockRules M4 read-only retest against Base Sepolia.
// Uses exactly the same calls the frontend (frontend/app.js) makes:
//   feed.getPrice(token), token.balanceOf(engine / user), engine.ruleCount(),
//   engine.getRule(i). No signer, no transactions.
// Usage: node scripts/retest-readonly.js [address-to-check-balances-for]
import { ethers } from "ethers";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const dep = JSON.parse(readFileSync(join(root, "deployment.json"), "utf8"));
const RPC = process.env.BASE_SEPOLIA_RPC || "https://sepolia.base.org";
const provider = new ethers.JsonRpcProvider(RPC, 84532);

const load = (name) =>
  JSON.parse(readFileSync(join(root, `artifacts/contracts/${name}.sol/${name}.json`), "utf8")).abi;
const feed = new ethers.Contract(dep.priceFeed, load("PriceFeed"), provider);
const engine = new ethers.Contract(dep.ruleEngine, load("RuleEngine"), provider);
const usdc = new ethers.Contract(dep.usdc, load("MockToken"), provider);

let failures = 0;
const check = (label, ok, detail) => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? " — " + detail : ""}`);
  if (!ok) failures++;
};

console.log("== market prices (feed.getPrice, same as frontend market table) ==");
for (const s of dep.stocks) {
  const p = await feed.getPrice(s.address);
  check(`getPrice ${s.symbol}`, p === ethers.parseEther(String(s.startPriceUSD)), `${ethers.formatEther(p)} USD`);
}

console.log("== pool balances (token.balanceOf(engine), same as frontend pool panel) ==");
const poolUsdc = await usdc.balanceOf(dep.ruleEngine);
check("pool tUSDC", poolUsdc === ethers.parseEther("100000000"), ethers.formatEther(poolUsdc));
for (const s of dep.stocks) {
  const t = new ethers.Contract(s.address, load("MockToken"), provider);
  const bal = await t.balanceOf(dep.ruleEngine);
  check(`pool ${s.symbol}`, bal === ethers.parseEther("1000000"), ethers.formatEther(bal));
}

console.log("== deployer balances (faucet/mint result, frontend wallet panel path) ==");
const depUsdc = await usdc.balanceOf(dep.deployer);
console.log(`INFO  deployer tUSDC balance: ${ethers.formatEther(depUsdc)}`);
for (const s of dep.stocks) {
  const t = new ethers.Contract(s.address, load("MockToken"), provider);
  const bal = await t.balanceOf(dep.deployer);
  console.log(`INFO  deployer ${s.symbol} balance: ${ethers.formatEther(bal)}`);
}

console.log("== rule list (engine.ruleCount + getRule, same as frontend rules table) ==");
const count = await engine.ruleCount();
check("ruleCount readable", typeof count === "bigint", `count = ${count}`);
for (let i = 0n; i < count; i++) {
  const r = await engine.getRule(i);
  console.log(`INFO  rule #${i}: owner=${r.owner} token=${r.token} active=${r.active}`);
}

console.log(failures === 0 ? "\nRETEST: all read-only checks passed." : `\nRETEST: ${failures} FAILURES.`);
process.exit(failures ? 1 : 0);
