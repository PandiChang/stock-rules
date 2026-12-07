// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "./PriceFeed.sol";

interface IERC20Minimal {
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
}

/// @title RuleEngine
/// @notice StockRules core: users write automated rules for tokenized stocks
///         and the rules execute onchain. This runs ONLY as a testnet
///         simulation on Base Sepolia with mock assets. It is not a trading
///         venue, offers no real securities, and moves no real funds.
///
///         Rule types:
///           0 DCA       - buy a fixed USDC amount of one stock every interval
///           1 Trigger   - one-shot buy/sell when price crosses a target
///           2 Rebalance - restore a target weight mix across up to 3 stocks
///
///         Execution is permissionless: anyone may call `executeRule` once a
///         rule's condition holds. Rules are small onchain programs, and every
///         execution is written into a public, queryable history.
contract RuleEngine {
    enum RuleKind {
        DCA,
        Trigger,
        Rebalance
    }
    enum Side {
        Buy,
        Sell
    }

    struct Rule {
        address owner;
        RuleKind kind;
        address token; // primary token (DCA / Trigger)
        Side side; // Trigger only
        bool triggerAbove; // Trigger only: true = fire at price >= target
        uint256 amount; // DCA: USDC per buy. Trigger Buy: USDC. Trigger Sell: token amount.
        uint256 targetPrice; // Trigger only (USD * 1e18)
        uint256 interval; // DCA only (seconds)
        uint256 lastRun; // last execution timestamp (creation time at birth)
        bool active;
        uint256 executions;
        address[] rbTokens; // Rebalance only
        uint256[] rbWeights; // Rebalance only, basis points, sums to 10000
    }

    struct Execution {
        uint256 ruleId;
        address executor;
        uint256 timestamp;
        RuleKind kind;
        address token;
        bool isBuy;
        uint256 usdcAmount;
        uint256 tokenAmount;
        uint256 price;
    }

    uint256 public constant FAUCET_USDC = 10_000 ether;
    uint256 public constant FAUCET_SHARES = 10 ether;
    uint256 public constant FAUCET_COOLDOWN = 1 days;
    uint256 public constant MIN_INTERVAL = 60;
    uint256 public constant REBALANCE_DRIFT_BPS = 500; // 5%

    PriceFeed public immutable feed;
    address public immutable usdc;

    mapping(address => bool) public isStock;
    address[] public stockList;

    /// @notice Internal ledger. Real ERC-20 held by this contract backs the
    ///         sum of all ledger balances 1:1. The contract's own ledger
    ///         account is the simulation pool that takes the other side of
    ///         every rule trade.
    mapping(address => mapping(address => uint256)) public ledger;

    mapping(address => uint256) public lastFaucet;

    Rule[] public rules;
    Execution[] public executions;

    event FaucetClaimed(address indexed user, uint256 usdcAmount);
    event FaucetShares(address indexed user, address indexed token, uint256 amount);
    event Deposited(address indexed user, address indexed token, uint256 amount);
    event Withdrawn(address indexed user, address indexed token, uint256 amount);
    event RuleCreated(uint256 indexed id, address indexed owner, RuleKind kind);
    event RuleDeactivated(uint256 indexed id);
    event RuleExecuted(uint256 indexed id, address indexed executor, RuleKind kind);

    constructor(address feed_, address usdc_, address[] memory stocks_) {
        require(feed_ != address(0) && usdc_ != address(0), "RuleEngine: zero address");
        feed = PriceFeed(feed_);
        usdc = usdc_;
        for (uint256 i = 0; i < stocks_.length; i++) {
            require(stocks_[i] != address(0) && stocks_[i] != usdc_, "RuleEngine: bad stock");
            require(!isStock[stocks_[i]], "RuleEngine: duplicate stock");
            isStock[stocks_[i]] = true;
            stockList.push(stocks_[i]);
        }
    }

    // ------------------------------------------------------------------
    // Faucet / deposits / withdrawals
    // ------------------------------------------------------------------

    function claimFaucet() external {
        require(block.timestamp >= lastFaucet[msg.sender] + FAUCET_COOLDOWN, "RuleEngine: faucet on cooldown");
        require(ledger[address(this)][usdc] >= FAUCET_USDC, "RuleEngine: pool is empty");
        lastFaucet[msg.sender] = block.timestamp;
        ledger[address(this)][usdc] -= FAUCET_USDC;
        ledger[msg.sender][usdc] += FAUCET_USDC;
        emit FaucetClaimed(msg.sender, FAUCET_USDC);
        for (uint256 i = 0; i < stockList.length; i++) {
            address t = stockList[i];
            if (ledger[address(this)][t] >= FAUCET_SHARES) {
                ledger[address(this)][t] -= FAUCET_SHARES;
                ledger[msg.sender][t] += FAUCET_SHARES;
                emit FaucetShares(msg.sender, t, FAUCET_SHARES);
            }
        }
    }

    /// @notice Donate tokens into the simulation pool. The funder's tokens move
    ///         into this contract and are credited to the pool's ledger
    ///         account, keeping sum(ledger) == contract token balance.
    function fundPool(address token, uint256 amount) external {
        require(token == usdc || isStock[token], "RuleEngine: token not supported");
        require(amount > 0, "RuleEngine: amount is zero");
        require(IERC20Minimal(token).transferFrom(msg.sender, address(this), amount), "RuleEngine: transfer failed");
        ledger[address(this)][token] += amount;
        emit Deposited(address(this), token, amount);
    }

    function deposit(address token, uint256 amount) external {
        require(token == usdc || isStock[token], "RuleEngine: token not supported");
        require(amount > 0, "RuleEngine: amount is zero");
        require(IERC20Minimal(token).transferFrom(msg.sender, address(this), amount), "RuleEngine: transfer failed");
        ledger[msg.sender][token] += amount;
        emit Deposited(msg.sender, token, amount);
    }

    function withdraw(address token, uint256 amount) external {
        require(token == usdc || isStock[token], "RuleEngine: token not supported");
        require(amount > 0, "RuleEngine: amount is zero");
        require(ledger[msg.sender][token] >= amount, "RuleEngine: insufficient ledger balance");
        ledger[msg.sender][token] -= amount;
        require(IERC20Minimal(token).transfer(msg.sender, amount), "RuleEngine: transfer failed");
        emit Withdrawn(msg.sender, token, amount);
    }

    // ------------------------------------------------------------------
    // Rule creation
    // ------------------------------------------------------------------

    function createDCARule(address token, uint256 usdcPerBuy, uint256 intervalSeconds) external returns (uint256 id) {
        require(isStock[token], "RuleEngine: token not supported");
        require(usdcPerBuy > 0, "RuleEngine: amount is zero");
        require(intervalSeconds >= MIN_INTERVAL, "RuleEngine: interval too short");
        Rule storage r = rules.push();
        id = rules.length - 1;
        r.owner = msg.sender;
        r.kind = RuleKind.DCA;
        r.token = token;
        r.amount = usdcPerBuy;
        r.interval = intervalSeconds;
        r.lastRun = block.timestamp;
        r.active = true;
        emit RuleCreated(id, msg.sender, RuleKind.DCA);
    }

    function createTriggerRule(
        address token,
        Side side,
        bool triggerAbove,
        uint256 targetPrice,
        uint256 amount
    ) external returns (uint256 id) {
        require(isStock[token], "RuleEngine: token not supported");
        require(targetPrice > 0, "RuleEngine: target price is zero");
        require(amount > 0, "RuleEngine: amount is zero");
        Rule storage r = rules.push();
        id = rules.length - 1;
        r.owner = msg.sender;
        r.kind = RuleKind.Trigger;
        r.token = token;
        r.side = side;
        r.triggerAbove = triggerAbove;
        r.targetPrice = targetPrice;
        r.amount = amount;
        r.lastRun = block.timestamp;
        r.active = true;
        emit RuleCreated(id, msg.sender, RuleKind.Trigger);
    }

    function createRebalanceRule(address[] calldata tokens, uint256[] calldata weightsBps)
        external
        returns (uint256 id)
    {
        require(tokens.length >= 2 && tokens.length <= 3, "RuleEngine: need 2-3 tokens");
        require(tokens.length == weightsBps.length, "RuleEngine: length mismatch");
        uint256 sum;
        for (uint256 i = 0; i < tokens.length; i++) {
            require(isStock[tokens[i]], "RuleEngine: token not supported");
            require(weightsBps[i] > 0, "RuleEngine: weight is zero");
            for (uint256 j = i + 1; j < tokens.length; j++) {
                require(tokens[i] != tokens[j], "RuleEngine: duplicate token");
            }
            sum += weightsBps[i];
        }
        require(sum == 10_000, "RuleEngine: weights must sum to 10000");
        Rule storage r = rules.push();
        id = rules.length - 1;
        r.owner = msg.sender;
        r.kind = RuleKind.Rebalance;
        r.lastRun = block.timestamp;
        r.active = true;
        for (uint256 i = 0; i < tokens.length; i++) {
            r.rbTokens.push(tokens[i]);
            r.rbWeights.push(weightsBps[i]);
        }
        emit RuleCreated(id, msg.sender, RuleKind.Rebalance);
    }

    function deactivateRule(uint256 id) external {
        Rule storage r = _rule(id);
        require(r.owner == msg.sender, "RuleEngine: not rule owner");
        require(r.active, "RuleEngine: already inactive");
        r.active = false;
        emit RuleDeactivated(id);
    }

    // ------------------------------------------------------------------
    // Execution (permissionless)
    // ------------------------------------------------------------------

    function executeRule(uint256 id) external {
        Rule storage r = _rule(id);
        require(r.active, "RuleEngine: rule inactive");
        if (r.kind == RuleKind.DCA) {
            _executeDCA(id, r);
        } else if (r.kind == RuleKind.Trigger) {
            _executeTrigger(id, r);
        } else {
            _executeRebalance(id, r);
        }
        r.executions += 1;
        r.lastRun = block.timestamp;
        emit RuleExecuted(id, msg.sender, r.kind);
    }

    function _executeDCA(uint256 id, Rule storage r) internal {
        require(block.timestamp >= r.lastRun + r.interval, "RuleEngine: not due yet");
        (uint256 usdcAmt, uint256 tokenAmt, uint256 price) = _buy(r.owner, r.token, r.amount);
        _record(id, RuleKind.DCA, r.token, true, usdcAmt, tokenAmt, price);
    }

    function _executeTrigger(uint256 id, Rule storage r) internal {
        uint256 price = feed.getPrice(r.token);
        bool hit = r.triggerAbove ? price >= r.targetPrice : price <= r.targetPrice;
        require(hit, "RuleEngine: price condition not met");
        if (r.side == Side.Buy) {
            (uint256 usdcAmt, uint256 tokenAmt, uint256 p) = _buy(r.owner, r.token, r.amount);
            _record(id, RuleKind.Trigger, r.token, true, usdcAmt, tokenAmt, p);
        } else {
            (uint256 usdcAmt, uint256 tokenAmt, uint256 p) = _sell(r.owner, r.token, r.amount);
            _record(id, RuleKind.Trigger, r.token, false, usdcAmt, tokenAmt, p);
        }
        r.active = false; // one-shot
        emit RuleDeactivated(id);
    }

    function _executeRebalance(uint256 id, Rule storage r) internal {
        uint256 n = r.rbTokens.length;
        uint256 total = 0;
        uint256[] memory values = new uint256[](n);
        uint256[] memory prices = new uint256[](n);
        for (uint256 i = 0; i < n; i++) {
            prices[i] = feed.getPrice(r.rbTokens[i]);
            values[i] = (ledger[r.owner][r.rbTokens[i]] * prices[i]) / 1 ether;
            total += values[i];
        }
        require(total > 0, "RuleEngine: empty portfolio");

        bool drifted;
        for (uint256 i = 0; i < n; i++) {
            uint256 target = (total * r.rbWeights[i]) / 10_000;
            uint256 diff = values[i] > target ? values[i] - target : target - values[i];
            if ((diff * 10_000) / total > REBALANCE_DRIFT_BPS) drifted = true;
        }
        require(drifted, "RuleEngine: drift below threshold");

        uint256 execBefore = executions.length;
        // Sell overweight legs first to free up USDC, then buy underweight legs.
        for (uint256 i = 0; i < n; i++) {
            uint256 target = (total * r.rbWeights[i]) / 10_000;
            if (values[i] > target) {
                uint256 tokenAmt = ((values[i] - target) * 1 ether) / prices[i];
                uint256 held = ledger[r.owner][r.rbTokens[i]];
                if (tokenAmt > held) tokenAmt = held;
                if (tokenAmt > 0) _sellLeg(id, r.owner, r.rbTokens[i], tokenAmt);
            }
        }
        for (uint256 i = 0; i < n; i++) {
            uint256 target = (total * r.rbWeights[i]) / 10_000;
            if (values[i] < target) {
                uint256 need = target - values[i];
                uint256 avail = ledger[r.owner][usdc];
                uint256 spend = need < avail ? need : avail;
                // Skip legs whose spend buys less than 1 wei of the stock at
                // the current price; otherwise _buy would revert the whole
                // rebalance even though other legs could settle.
                if (spend > 0 && (spend * 1 ether) / prices[i] > 0) {
                    _buyLeg(id, r.owner, r.rbTokens[i], spend);
                }
            }
        }
        // A rebalance that settles no leg must not count as an execution:
        // every successful executeRule leaves at least one public receipt.
        require(executions.length > execBefore, "RuleEngine: nothing to rebalance");
    }

    function _sellLeg(uint256 id, address user, address token, uint256 tokenAmt) internal {
        (uint256 usdcAmt, uint256 tAmt, uint256 p) = _sell(user, token, tokenAmt);
        _record(id, RuleKind.Rebalance, token, false, usdcAmt, tAmt, p);
    }

    function _buyLeg(uint256 id, address user, address token, uint256 usdcAmt) internal {
        (uint256 uAmt, uint256 tAmt, uint256 p) = _buy(user, token, usdcAmt);
        _record(id, RuleKind.Rebalance, token, true, uAmt, tAmt, p);
    }

    // ------------------------------------------------------------------
    // Internal ledger trades against the pool
    // ------------------------------------------------------------------

    function _buy(address user, address token, uint256 usdcAmount)
        internal
        returns (uint256 usdcAmt, uint256 tokenAmt, uint256 price)
    {
        price = feed.getPrice(token);
        tokenAmt = (usdcAmount * 1 ether) / price;
        require(tokenAmt > 0, "RuleEngine: amount too small");
        require(ledger[user][usdc] >= usdcAmount, "RuleEngine: insufficient USDC balance");
        require(ledger[address(this)][token] >= tokenAmt, "RuleEngine: pool lacks stock inventory");
        ledger[user][usdc] -= usdcAmount;
        ledger[address(this)][usdc] += usdcAmount;
        ledger[address(this)][token] -= tokenAmt;
        ledger[user][token] += tokenAmt;
        return (usdcAmount, tokenAmt, price);
    }

    function _sell(address user, address token, uint256 tokenAmount)
        internal
        returns (uint256 usdcAmt, uint256 tokenAmt, uint256 price)
    {
        price = feed.getPrice(token);
        usdcAmt = (tokenAmount * price) / 1 ether;
        require(usdcAmt > 0, "RuleEngine: amount too small");
        require(ledger[user][token] >= tokenAmount, "RuleEngine: insufficient stock balance");
        require(ledger[address(this)][usdc] >= usdcAmt, "RuleEngine: pool lacks USDC");
        ledger[user][token] -= tokenAmount;
        ledger[address(this)][token] += tokenAmount;
        ledger[address(this)][usdc] -= usdcAmt;
        ledger[user][usdc] += usdcAmt;
        return (usdcAmt, tokenAmount, price);
    }

    function _record(
        uint256 ruleId,
        RuleKind kind,
        address token,
        bool isBuy,
        uint256 usdcAmt,
        uint256 tokenAmt,
        uint256 price
    ) internal {
        executions.push(
            Execution({
                ruleId: ruleId,
                executor: msg.sender,
                timestamp: block.timestamp,
                kind: kind,
                token: token,
                isBuy: isBuy,
                usdcAmount: usdcAmt,
                tokenAmount: tokenAmt,
                price: price
            })
        );
    }

    function _rule(uint256 id) internal view returns (Rule storage r) {
        require(id < rules.length, "RuleEngine: no such rule");
        return rules[id];
    }

    // ------------------------------------------------------------------
    // Views
    // ------------------------------------------------------------------

    function ruleCount() external view returns (uint256) {
        return rules.length;
    }

    function executionCount() external view returns (uint256) {
        return executions.length;
    }

    function getRule(uint256 id) external view returns (Rule memory) {
        return _rule(id);
    }

    function getExecutions(uint256 offset, uint256 limit) external view returns (Execution[] memory page) {
        uint256 total = executions.length;
        if (offset >= total) return new Execution[](0);
        uint256 end = offset + limit;
        if (end > total) end = total;
        page = new Execution[](end - offset);
        for (uint256 i = offset; i < end; i++) {
            page[i - offset] = executions[i];
        }
    }

    function ledgerBalance(address user, address token) external view returns (uint256) {
        return ledger[user][token];
    }

    /// @notice Total account value in USD * 1e18: USDC counts 1:1, stocks at feed prices.
    function portfolioValue(address user) external view returns (uint256 total) {
        total = ledger[user][usdc];
        for (uint256 i = 0; i < stockList.length; i++) {
            address t = stockList[i];
            uint256 bal = ledger[user][t];
            if (bal > 0) {
                total += (bal * feed.getPrice(t)) / 1 ether;
            }
        }
    }
}
