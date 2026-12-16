#!/usr/bin/env node
/**
 * 计算一段文本的内容哈希，与前端、合约里用的算法保持一致（keccak256）。
 *
 * 用途：把投诉正文、处理说明、现场照片描述等链下内容算成哈希，再写进链上。
 * 校验时同理：拿链下原文重新算一次，与链上哈希比对，就能发现内容有没有被改过。
 *
 * 用法：
 *   node scripts/hash.js "3 号楼电梯异响"
 *   node scripts/hash.js --file ./complaint.txt
 */
const fs = require("fs");
const { ethers } = require("ethers");

function main() {
  const args = process.argv.slice(2);
  if (args.length === 0) {
    console.error("用法: node scripts/hash.js \"文本\"");
    console.error("      node scripts/hash.js --file ./complaint.txt");
    process.exit(1);
  }

  let text;
  if (args[0] === "--file") {
    if (!args[1]) {
      console.error("--file 后面要跟文件路径");
      process.exit(1);
    }
    text = fs.readFileSync(args[1], "utf8");
  } else {
    text = args.join(" ");
  }

  const hash = ethers.keccak256(ethers.toUtf8Bytes(text));
  console.log("原文长度:", Buffer.byteLength(text, "utf8"), "字节");
  console.log("keccak256:", hash);
}

main();