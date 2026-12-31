// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

// Blockchain notary for FoodTrace.
// The app stores each record's fingerprint (keccak256 hash) here with a timestamp.
// To verify a record later: recompute its hash and look it up with recordedAt(hash).
// If someone edits the data in the database, the hash changes and verification fails.
contract FoodTrace {
    mapping(bytes32 => uint256) public recordedAt; // hash => block timestamp (0 = not recorded)

    function record(bytes32 hash) public {
        require(recordedAt[hash] == 0, "Already recorded");
        recordedAt[hash] = block.timestamp;
    }
}
