const fs = require("fs");
const path = require("path");
const { ethers } = require("hardhat");

async function main() {
  const [deployer] = await ethers.getSigners();
  console.log("部署账户:", deployer.address);
  console.log(
    "账户余额:",
    ethers.formatEther(await ethers.provider.getBalance(deployer.address)),
    "ETH"
  );

  const registry = await ethers.deployContract("ComplaintRegistry");
  await registry.waitForDeployment();

  const address = await registry.getAddress();
  console.log("合约地址:", address);

  // 把地址和 ABI 写进前端可直接读取的文件，省掉手工复制
  const artifact = await ethers.getContractFactory("ComplaintRegistry");
  const frontendDir = path.join(__dirname, "..", "frontend");
  const out = path.join(frontendDir, "deployed.json");
  fs.mkdirSync(frontendDir, { recursive: true });
  fs.writeFileSync(
    out,
    JSON.stringify({ address, abi: artifact.interface.format("json") }, null, 2),
    "utf8"
  );
  console.log("已导出前端配置:", out);

  // 顺手造两条演示数据，方便打开页面就能看到效果
  // contentUri 留空表示「内容只存在本地」，前端会提示未上传内容地址；
  // 想演示 IPFS，就在页面里切到 IPFS 模式自己上传一条。
  const [, , resident] = await ethers.getSigners();
  if (resident) {
    const h1 = ethers.keccak256(ethers.toUtf8Bytes("3 号楼 2 单元电梯异响，夜间尤其明显"));
    await (await registry.connect(resident).submitComplaint("电梯", h1, "")).wait();
    const h2 = ethers.keccak256(ethers.toUtf8Bytes("地库 B2 层长期有车辆占用消防通道"));
    await (await registry.connect(resident).submitComplaint("停车", h2, "")).wait();

    const handleHash = ethers.keccak256(ethers.toUtf8Bytes("已联系维保单位，明日上门检修"));
    await (await registry.connect(deployer).handleComplaint(1, handleHash, "", 1)).wait();
    console.log("已写入 2 条演示投诉，其中 1 条进入处理中");
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});