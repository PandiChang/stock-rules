// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title PriceFeed
/// @notice Demo price feed for the StockRules testnet simulation.
///         Prices are quoted in USD scaled by 1e18 per whole token.
///         The owner can set prices for a controlled demo, and anyone can
///         call `tick` to nudge a price by a small pseudo-random walk so the
///         simulation moves without an administrator. This is NOT a real
///         market price source and must never be used for real assets.
contract PriceFeed {
    address public owner;

    mapping(address => uint256) public prices; // token => USD price * 1e18
    mapping(address => uint256) public lastTickBlock; // token => block of last tick

    event PriceSet(address indexed token, uint256 price);
    event PriceTicked(address indexed token, uint256 oldPrice, uint256 newPrice);

    modifier onlyOwner() {
        require(msg.sender == owner, "PriceFeed: not owner");
        _;
    }

    constructor() {
        owner = msg.sender;
    }

    function setPrice(address token, uint256 price) external onlyOwner {
        require(token != address(0), "PriceFeed: zero token");
        require(price > 0, "PriceFeed: price must be > 0");
        prices[token] = price;
        emit PriceSet(token, price);
    }

    function getPrice(address token) external view returns (uint256) {
        uint256 p = prices[token];
        require(p > 0, "PriceFeed: price not set");
        return p;
    }

    /// @notice Advance a token's price by a pseudo-random step in [-2%, +2%].
    ///         One effective tick per token per block, so nobody can grind the
    ///         price inside a single block.
    function tick(address token) external returns (uint256 newPrice) {
        uint256 p = prices[token];
        require(p > 0, "PriceFeed: price not set");
        require(lastTickBlock[token] < block.number, "PriceFeed: already ticked this block");
        lastTickBlock[token] = block.number;

        uint256 seed = uint256(keccak256(abi.encodePacked(blockhash(block.number - 1), token, msg.sender)));
        uint256 deltaBps = seed % 401; // 0..400 -> -200..+200 bps after shift
        int256 signedDelta = int256(deltaBps) - 200;
        uint256 magnitude = uint256(signedDelta >= 0 ? signedDelta : -signedDelta);
        if (signedDelta >= 0) {
            newPrice = p + (p * magnitude) / 10_000;
        } else {
            newPrice = p - (p * magnitude) / 10_000;
        }
        if (newPrice == 0) newPrice = 1;
        prices[token] = newPrice;
        emit PriceTicked(token, p, newPrice);
    }
}
