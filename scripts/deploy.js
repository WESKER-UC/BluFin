const fs = require("fs");
const path = require("path");
const hre = require("hardhat");

async function main() {
  const FoodTrace = await hre.ethers.getContractFactory("FoodTrace");
  const foodTrace = await FoodTrace.deploy();
  await foodTrace.waitForDeployment();

  const address = await foodTrace.getAddress();
  const artifact = await hre.artifacts.readArtifact("FoodTrace");
  const network = await hre.ethers.provider.getNetwork();

  const deployment = {
    network: hre.network.name,
    chainId: Number(network.chainId),
    rpcUrl: hre.network.config.url || "http://127.0.0.1:8545",
    address,
    abi: artifact.abi,
    deployedAt: new Date().toISOString(),
  };

  const out = path.join(__dirname, "..", "deployment.json");
  fs.writeFileSync(out, JSON.stringify(deployment, null, 2));

  console.log(`FoodTrace deployed to ${address}`);
  console.log(`Deployment info written to ${out}`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
