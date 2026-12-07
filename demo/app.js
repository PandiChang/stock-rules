/* StockRules frontend - plain ethers v6, no build step. */
const cfg = window.STOCKRULES_CONFIG;
const ABI = window.STOCKRULES_ABI;
const E = ethers.parseEther;
const fmt = (v, dp = 4) => {
  const n = Number(ethers.formatEther(v));
  return n.toLocaleString("en-US", { maximumFractionDigits: dp });
};
const fmtUSD = (v) => "$" + Number(ethers.formatEther(v)).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const short = (a) => (a ? a.slice(0, 6) + "…" + a.slice(-4) : "");
const status = (msg) => { document.getElementById("status").textContent = msg; };

const readProvider = new ethers.JsonRpcProvider(cfg.rpc);
const feedRO = new ethers.Contract(cfg.priceFeed, ABI.PriceFeed, readProvider);
const engineRO = new ethers.Contract(cfg.ruleEngine, ABI.RuleEngine, readProvider);
const stockByAddr = Object.fromEntries(cfg.stocks.map((s) => [s.address.toLowerCase(), s]));
const symbolOf = (addr) => {
  if (addr.toLowerCase() === cfg.usdc.toLowerCase()) return "tUSDC";
  const s = stockByAddr[addr.toLowerCase()];
  return s ? s.symbol : short(addr);
};

let signer = null, account = null, viewAddress = null;
let feedRW = null, engineRW = null;
const prices = {}; // addr(lower) -> BigInt

async function tx(label, promise) {
  try {
    status(label + " — confirm in wallet…");
    const t = await promise;
    status(label + " — waiting for block…");
    await t.wait();
    status(label + " — done.");
    await refresh();
  } catch (e) {
    status(label + " failed: " + (e.shortMessage || e.message || e));
  }
}
function needSigner() {
  if (!signer) { status("Connect a wallet first (or use Inspect for read-only)."); return false; }
  return true;
}

/* ---------------- market ---------------- */
async function renderMarket() {
  const tbody = document.querySelector("#marketTable tbody");
  tbody.innerHTML = "";
  for (const s of cfg.stocks) {
    prices[s.address.toLowerCase()] = await feedRO.prices(s.address);
    const tr = document.createElement("tr");
    tr.innerHTML = `<td>${s.symbol} <span class="mono">${s.name}</span></td>
      <td>${fmtUSD(prices[s.address.toLowerCase()])}</td>
      <td><button class="ghost" data-tick="${s.address}">Tick</button></td>
      <td><input type="number" step="any" placeholder="USD" id="setp-${s.symbol}" style="width:90px" />
          <button class="ghost" data-setprice="${s.address}" data-sym="${s.symbol}">Set (owner)</button></td>`;
    tbody.appendChild(tr);
  }
  tbody.querySelectorAll("[data-tick]").forEach((b) =>
    b.addEventListener("click", () => needSigner() && tx("Tick " + symbolOf(b.dataset.tick), feedRW.tick(b.dataset.tick)))
  );
  tbody.querySelectorAll("[data-setprice]").forEach((b) =>
    b.addEventListener("click", () => {
      const v = document.getElementById("setp-" + b.dataset.sym).value;
      if (v && needSigner()) tx("Set price", feedRW.setPrice(b.dataset.setprice, E(v)));
    })
  );
}

/* ---------------- balances ---------------- */
async function renderBalances() {
  const el = document.getElementById("balances");
  const addr = account || viewAddress;
  if (!addr) { el.textContent = "Connect a wallet or inspect an address."; return; }
  const rows = [];
  const usdcBal = await engineRO.ledger(addr, cfg.usdc);
  rows.push(`<tr><td>tUSDC (settlement, mock)</td><td>${fmt(usdcBal)}</td></tr>`);
  for (const s of cfg.stocks) {
    const bal = await engineRO.ledger(addr, s.address);
    rows.push(`<tr><td>${s.symbol}</td><td>${fmt(bal)}</td></tr>`);
  }
  const total = await engineRO.portfolioValue(addr);
  el.innerHTML = `<p class="mono">${addr}</p><table>${rows.join("")}</table>
    <p>Total account value at feed prices: <b>${fmtUSD(total)}</b></p>`;
}

/* ---------------- rules ---------------- */
function ruleSummary(r) {
  const kind = ["DCA", "Trigger", "Rebalance"][Number(r.kind)];
  if (kind === "DCA") return `Buy ${fmt(r.amount)} tUSDC of ${symbolOf(r.token)} every ${Number(r.interval) / 60} min`;
  if (kind === "Trigger") {
    const side = Number(r.side) === 0 ? "Buy" : "Sell";
    const cmp = r.triggerAbove ? "≥" : "≤";
    const amt = Number(r.side) === 0 ? fmt(r.amount) + " tUSDC" : fmt(r.amount) + " shares";
    return `${side} ${amt} of ${symbolOf(r.token)} when price ${cmp} ${fmtUSD(r.targetPrice)} (one-shot)`;
  }
  const parts = r.rbTokens.map((t, i) => `${symbolOf(t)} ${Number(r.rbWeights[i]) / 100}%`);
  return `Keep portfolio at ${parts.join(" / ")} (fires when drift > 5%)`;
}
function readiness(r, nowSec) {
  if (!r.active) return { ready: false, text: "inactive" };
  const kind = Number(r.kind);
  if (kind === 0) {
    const due = Number(r.lastRun) + Number(r.interval);
    return due <= nowSec ? { ready: true, text: "due now" } : { ready: false, text: `due in ${due - nowSec}s` };
  }
  if (kind === 1) {
    const p = prices[r.token.toLowerCase()];
    if (p === undefined) return { ready: false, text: "price unknown" };
    const hit = r.triggerAbove ? p >= r.targetPrice : p <= r.targetPrice;
    return { ready: hit, text: hit ? "condition met" : `now ${fmtUSD(p)} vs target ${fmtUSD(r.targetPrice)}` };
  }
  return { ready: true, text: "drift is checked onchain" };
}
async function renderRules() {
  const el = document.getElementById("myRules");
  const addr = account || viewAddress;
  if (!addr) { el.textContent = "No account selected."; return; }
  const count = Number(await engineRO.ruleCount());
  const nowSec = Math.floor(Date.now() / 1000);
  const cards = [];
  for (let i = 0; i < count; i++) {
    const r = await engineRO.getRule(i);
    if (r.owner.toLowerCase() !== addr.toLowerCase()) continue;
    const st = readiness(r, nowSec);
    const mine = account && r.owner.toLowerCase() === account.toLowerCase();
    cards.push(`<div class="rulecard">
      <b>Rule #${i}</b> <span class="badge">${["DCA", "Trigger", "Rebalance"][Number(r.kind)]}</span>
      <span class="badge ${r.active ? "on" : "off"}">${r.active ? "active" : "inactive"}</span>
      <div>${ruleSummary(r)}</div>
      <div class="meta">Executions so far: ${r.executions} · Status: ${st.text}</div>
      ${mine ? `<button data-exec="${i}" ${st.ready ? "" : "disabled"}>Execute</button>
               <button class="ghost" data-deact="${i}" ${r.active ? "" : "disabled"}>Deactivate</button>` : ""}
    </div>`);
  }
  el.innerHTML = cards.length ? cards.join("") : "This address has no rules yet.";
  el.querySelectorAll("[data-exec]").forEach((b) =>
    b.addEventListener("click", () => tx("Execute rule #" + b.dataset.exec, engineRW.executeRule(BigInt(b.dataset.exec))))
  );
  el.querySelectorAll("[data-deact]").forEach((b) =>
    b.addEventListener("click", () => tx("Deactivate rule #" + b.dataset.deact, engineRW.deactivateRule(BigInt(b.dataset.deact))))
  );
}

/* ---------------- executions ---------------- */
async function renderExecutions() {
  const tbody = document.querySelector("#execTable tbody");
  const total = Number(await engineRO.executionCount());
  const from = Math.max(0, total - 20);
  const page = await engineRO.getExecutions(from, total - from);
  tbody.innerHTML = "";
  [...page].reverse().forEach((x, idx) => {
    const tr = document.createElement("tr");
    const when = new Date(Number(x.timestamp) * 1000).toLocaleString();
    tr.innerHTML = `<td>${total - 1 - idx}</td><td>${when}</td><td>#${x.ruleId}</td>
      <td>${["DCA", "Trigger", "Rebalance"][Number(x.kind)]}</td>
      <td>${x.isBuy ? "BUY" : "SELL"}</td><td>${symbolOf(x.token)}</td>
      <td>${fmt(x.tokenAmount)}</td><td>${fmt(x.usdcAmount)}</td><td>${fmtUSD(x.price)}</td>
      <td class="mono">${short(x.executor)}</td>`;
    tbody.appendChild(tr);
  });
  if (!total) tbody.innerHTML = `<tr><td colspan="10">No executions yet — create a rule and fire it.</td></tr>`;
}

async function refresh() {
  try {
    await renderMarket();
    await renderBalances();
    await renderRules();
    await renderExecutions();
  } catch (e) {
    status("Read failed (is the node / RPC up?): " + (e.shortMessage || e.message || e));
  }
}

/* ---------------- wiring ---------------- */
function fillSelects() {
  const opts = cfg.stocks.map((s) => `<option value="${s.address}">${s.symbol}</option>`).join("");
  document.getElementById("dcaToken").innerHTML = opts;
  document.getElementById("trigToken").innerHTML = opts;
  document.getElementById("dwToken").innerHTML =
    `<option value="${cfg.usdc}">tUSDC</option>` + opts;
  const defaults = [50, 30, 20];
  document.getElementById("rbRows").innerHTML = cfg.stocks
    .map(
      (s, i) => `<label>${s.symbol} weight %
        <input type="number" class="rbWeight" data-addr="${s.address}" value="${defaults[i]}" min="0" max="100" /></label>`
    )
    .join("");
}
document.querySelectorAll(".tab").forEach((b) =>
  b.addEventListener("click", () => {
    document.querySelectorAll(".tab").forEach((x) => x.classList.remove("active"));
    document.querySelectorAll(".tabpanel").forEach((x) => x.classList.add("hidden"));
    b.classList.add("active");
    document.getElementById("tab-" + b.dataset.tab).classList.remove("hidden");
  })
);

document.getElementById("connectBtn").addEventListener("click", async () => {
  if (!window.ethereum) { status("No injected wallet found. Install MetaMask or OKX Wallet, or use Inspect."); return; }
  try {
    const bp = new ethers.BrowserProvider(window.ethereum);
    await bp.send("eth_requestAccounts", []);
    try {
      await window.ethereum.request({ method: "wallet_switchEthereumChain", params: [{ chainId: "0x" + cfg.chainId.toString(16) }] });
    } catch (e) {
      if (e.code === 4902 && cfg.chainId === 84532) {
        await window.ethereum.request({
          method: "wallet_addEthereumChain",
          params: [{ chainId: "0x14a34", chainName: "Base Sepolia", rpcUrls: ["https://sepolia.base.org"], nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 }, blockExplorerUrls: ["https://sepolia.basescan.org"] }],
        });
      }
    }
    signer = await bp.getSigner();
    account = await signer.getAddress();
    viewAddress = null;
    feedRW = new ethers.Contract(cfg.priceFeed, ABI.PriceFeed, signer);
    engineRW = new ethers.Contract(cfg.ruleEngine, ABI.RuleEngine, signer);
    document.getElementById("accountLabel").textContent = "Connected: " + short(account);
    await refresh();
  } catch (e) {
    status("Connect failed: " + (e.shortMessage || e.message || e));
  }
});
document.getElementById("lookupBtn").addEventListener("click", async () => {
  const v = document.getElementById("lookupAddr").value.trim();
  if (ethers.isAddress(v)) { viewAddress = v; await refresh(); }
  else status("That does not look like an address.");
});

document.getElementById("faucetBtn").addEventListener("click", () => needSigner() && tx("Claim faucet", engineRW.claimFaucet()));
document.getElementById("depositBtn").addEventListener("click", async () => {
  if (!needSigner()) return;
  const token = document.getElementById("dwToken").value;
  const amt = E(document.getElementById("dwAmount").value || "0");
  const erc = new ethers.Contract(token, ABI.MockToken, signer);
  await tx("Approve + deposit", (async () => { const a = await erc.approve(cfg.ruleEngine, amt); await a.wait(); return engineRW.deposit(token, amt); })());
});
document.getElementById("withdrawBtn").addEventListener("click", () => {
  if (!needSigner()) return;
  const token = document.getElementById("dwToken").value;
  const amt = E(document.getElementById("dwAmount").value || "0");
  tx("Withdraw", engineRW.withdraw(token, amt));
});
document.getElementById("dcaCreate").addEventListener("click", () => {
  if (!needSigner()) return;
  const token = document.getElementById("dcaToken").value;
  const amt = E(document.getElementById("dcaAmount").value || "0");
  const interval = BigInt(Math.round(Number(document.getElementById("dcaInterval").value || "0") * 60));
  tx("Create DCA rule", engineRW.createDCARule(token, amt, interval));
});
document.getElementById("trigCreate").addEventListener("click", () => {
  if (!needSigner()) return;
  const token = document.getElementById("trigToken").value;
  const side = Number(document.getElementById("trigSide").value);
  const above = document.getElementById("trigAbove").value === "true";
  const target = E(document.getElementById("trigTarget").value || "0");
  const amt = E(document.getElementById("trigAmount").value || "0");
  tx("Create trigger rule", engineRW.createTriggerRule(token, side, above, target, amt));
});
document.getElementById("rbCreate").addEventListener("click", () => {
  if (!needSigner()) return;
  const rows = [...document.querySelectorAll(".rbWeight")]
    .map((i) => ({ addr: i.dataset.addr, w: Math.round(Number(i.value || "0") * 100) }))
    .filter((r) => r.w > 0);
  if (rows.length < 2) { status("Rebalance needs at least two stocks with weight > 0."); return; }
  if (rows.reduce((a, r) => a + r.w, 0) !== 10000) { status("Weights must add to exactly 100%."); return; }
  tx("Create rebalance rule", engineRW.createRebalanceRule(rows.map((r) => r.addr), rows.map((r) => r.w)));
});

fillSelects();
refresh();
setInterval(refresh, 20000);
