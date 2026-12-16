#!/usr/bin/env node
/**
 * 链下存储适配器的单元测试。
 *
 * 不需要真的装 IPFS：这里起一个本地 HTTP 服务，模拟 Kubo 的两个接口
 *   POST /api/v0/add   返回多行 JSON，最后一行带 Hash
 *   GET  /ipfs/<cid>   返回之前存进去的内容
 * 用来验证适配器的上传、解析、回读和错误处理是否正常。
 *
 * 运行：npm run test:storage
 */
const http = require("http");
const assert = require("assert");
const ContentStore = require("../frontend/storage.js");

// 真实的 CIDv0 是 46 位 base58 字符串（不含 0 O I l），测试值也要符合这个规则
const FAKE_CID = "QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG";
const MISSING_CID = "QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdH";

/** 从 multipart/form-data 的请求体里把文件内容抽出来 */
function extractMultipartFile(body, contentType) {
  const match = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType || "");
  if (!match) return null;
  const boundary = "--" + (match[1] || match[2]).trim();

  const parts = body.split(boundary);
  for (const part of parts) {
    const sep = part.indexOf("\r\n\r\n");
    if (sep === -1) continue;
    const headers = part.slice(0, sep);
    if (!/filename=/i.test(headers)) continue;
    // 去掉结尾的 \r\n
    return part.slice(sep + 4).replace(/\r\n$/, "");
  }
  return null;
}

/** 内存版 localStorage，接口与浏览器一致 */
function memoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
    _dump: () => map,
  };
}

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log("  √ " + name);
  } catch (err) {
    failed++;
    console.log("  × " + name);
    console.log("    " + (err && err.message));
  }
}

/** 起一个假的 IPFS 节点 */
function startFakeIpfs() {
  const stored = new Map();

  const server = http.createServer((req, res) => {
    // 上传：读完整 body，存下来，返回 Kubo 风格的多行 JSON
    if (req.method === "POST" && req.url.startsWith("/api/v0/add")) {
      let raw = "";
      req.on("data", (chunk) => (raw += chunk));
      req.on("end", () => {
        const content = extractMultipartFile(raw, req.headers["content-type"]);
        stored.set(FAKE_CID, content === null ? raw : content);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({ Name: "content.txt", Hash: FAKE_CID, Size: String(raw.length) }) + "\n"
        );
      });
      return;
    }

    // 下载
    if (req.method === "GET" && req.url.startsWith("/ipfs/")) {
      const cid = req.url.slice("/ipfs/".length);
      if (!stored.has(cid)) {
        res.writeHead(404);
        res.end("not found");
        return;
      }
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end(stored.get(cid));
      return;
    }

    res.writeHead(404);
    res.end("not found");
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      resolve({ server, base: "http://127.0.0.1:" + port, stored });
    });
  });
}

async function main() {
  console.log("ContentStore 存储适配器");
  const fake = await startFakeIpfs();

  try {
    console.log("  CID 解析");
    await test("能从 ipfs:// 前缀里取出 CID", () => {
      assert.strictEqual(ContentStore.extractCid("ipfs://" + FAKE_CID), FAKE_CID);
    });
    await test("裸 CID 也能识别", () => {
      assert.strictEqual(ContentStore.extractCid(FAKE_CID), FAKE_CID);
    });
    await test("非法字符串返回 null", () => {
      assert.strictEqual(ContentStore.extractCid("http://example.com/a"), null);
      assert.strictEqual(ContentStore.extractCid(""), null);
    });

    console.log("  响应解析");
    await test("多行 JSON 取最后一个 Hash", () => {
      const text =
        '{"Name":"a","Hash":"first"}\n{"Name":"b","Hash":"second"}\n';
      assert.strictEqual(ContentStore.parseAddResponse(text), "second");
    });
    await test("含坏行时跳过而不是报错", () => {
      const text = "not-json\n" + JSON.stringify({ Hash: "good" }) + "\n";
      assert.strictEqual(ContentStore.parseAddResponse(text), "good");
    });

    console.log("  local 模式");
    const mem = memoryStorage();
    const local = ContentStore.create({ mode: "local", storage: mem });
    let localUri = "";
    await test("put 返回 local:// 地址并写入存储", async () => {
      const r = await local.put("电梯异响", "1");
      localUri = r.uri;
      assert.ok(localUri.startsWith("local://"));
      assert.strictEqual(mem.getItem(localUri.slice("local://".length)), "电梯异响");
    });
    await test("get 能按地址读回原文", async () => {
      assert.strictEqual(await local.get(localUri), "电梯异响");
    });
    await test("空内容被拒绝", async () => {
      await assert.rejects(() => local.put(""), /不能为空/);
    });

    console.log("  ipfs 模式");
    const ipfs = ContentStore.create({
      mode: "ipfs",
      storage: mem,
      ipfsApi: fake.base,
      gateway: fake.base + "/ipfs/",
    });
    let ipfsUri = "";
    await test("put 上传后返回 ipfs://<CID>", async () => {
      const r = await ipfs.put("3 号楼电梯异响，夜间明显");
      ipfsUri = r.uri;
      assert.strictEqual(ipfsUri, "ipfs://" + FAKE_CID);
    });
    await test("get 通过网关把原文取回来", async () => {
      const text = await ipfs.get(ipfsUri);
      assert.strictEqual(text, "3 号楼电梯异响，夜间明显");
    });
    await test("取不存在的 CID 返回 null 而不是抛错", async () => {
      const text = await ipfs.get("ipfs://" + MISSING_CID);
      assert.strictEqual(text, null);
    });

    console.log("  manual 模式");
    await test("使用外部已上传的 CID", async () => {
      const manual = ContentStore.create({ mode: "manual", storage: mem, cid: FAKE_CID });
      const r = await manual.put("内容已由别处上传");
      assert.strictEqual(r.uri, "ipfs://" + FAKE_CID);
    });
    await test("CID 非法时拒绝", async () => {
      const manual = ContentStore.create({ mode: "manual", storage: mem, cid: "bad" });
      await assert.rejects(() => manual.put("x"), /合法的 contentCid/);
    });

    console.log("  错误处理");
    await test("节点不可达时 put 报错", async () => {
      const broken = ContentStore.create({
        mode: "ipfs",
        storage: mem,
        ipfsApi: "http://127.0.0.1:1",
      });
      await assert.rejects(() => broken.put("x"));
    });
  } finally {
    fake.server.close();
  }

  console.log("\n  共 " + (passed + failed) + " 项，" + passed + " 通过，" + failed + " 失败");
  if (failed > 0) process.exitCode = 1;
}

main();