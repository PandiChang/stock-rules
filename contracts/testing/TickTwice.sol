// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "../PriceFeed.sol";

/// @notice Test helper only: calls PriceFeed.tick twice inside ONE
///         transaction (one block) to prove the same-block guard fires.
///         Not part of the product.
contract TickTwice {
    function tickTwice(PriceFeed feed, address token) external {
        feed.tick(token);
        feed.tick(token);
    }
}
