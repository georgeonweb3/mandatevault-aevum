// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script} from "forge-std/Script.sol";
import {console} from "forge-std/console.sol";
import {MandateVault} from "../contracts/src/MandateVault.sol";
import {PayeeRegistry} from "../contracts/src/PayeeRegistry.sol";

/// @notice Deploy MandateVault + PayeeRegistry.
///         Aevum testnet (44005):
///           DEPLOYER_PK=$(cat .keys/deployer.key) forge script script/Deploy.s.sol \
///             --rpc-url aevum --broadcast --legacy
///         Writes deployments/aevum.json with addresses + deploy block.
///         Explorer verification is not working on Aevum yet; the
///         README publishes these addresses with the exact commit.
contract Deploy is Script {
    address constant TUSD8 = 0x456569838f1d43009A91ebA4263147Afd7233483;

    function run() external {
        uint256 pk = uint256(vm.envBytes32("DEPLOYER_PK"));
        vm.startBroadcast(pk);
        PayeeRegistry registry = new PayeeRegistry();
        MandateVault vault = new MandateVault(TUSD8, address(registry));
        vm.stopBroadcast();

        console.log("PayeeRegistry:", address(registry));
        console.log("MandateVault:", address(vault));
        console.log("Deploy block:", block.number);

        string memory json = string.concat(
            "{\n",
            '  "chainId": 44005,\n',
            '  "tusd8": "0x456569838f1d43009A91ebA4263147Afd7233483",\n',
            '  "payeeRegistry": "',
            vm.toString(address(registry)),
            '",\n',
            '  "mandateVault": "',
            vm.toString(address(vault)),
            '",\n',
            '  "deployBlock": ',
            vm.toString(block.number),
            "\n}\n"
        );
        vm.writeFile("deployments/aevum.json", json);
    }
}
