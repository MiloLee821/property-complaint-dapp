/**
 * 链下内容存储适配器。
 *
 * 链上只存哈希，正文、照片等原文必须存在别处。这个模块把"存哪里"抽象成三种模式，
 * 上层调用方只关心 put/get，不关心底层是浏览器本地还是 IPFS。
 *
 *   local  浏览器 localStorage，零配置，适合本地演示
 *   ipfs   本地 IPFS 节点（Kubo）的 HTTP API，返回 ipfs://<CID>
 *   manual 不做上传，由用户粘贴已经上传好的 CID
 *
 * 同时兼容浏览器（挂到 window.ContentStore）和 Node（module.exports），
 * 后者用于跑单元测试。
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory();
  } else {
    root.ContentStore = factory();
  }
})(typeof self !== "undefined" ? self : this, function () {
  const DEFAULT_GATEWAY = "https://ipfs.io/ipfs/";
  const DEFAULT_API = "http://127.0.0.1:5001";
  const KEY_PREFIX = "complaints:";

  /** 简易的 key-value，浏览器用 localStorage，Node 测试里可注入内存实现 */
  function resolveStorage(injected) {
    if (injected) return injected;
    if (typeof localStorage !== "undefined") return localStorage;
    throw new Error("当前环境没有可用的本地存储，请注入 storage 实现");
  }

  /** 从 ipfs:// 或裸 CID 里取出 CID 部分 */
  function extractCid(uri) {
    if (!uri) return null;
    const trimmed = String(uri).trim();
    if (trimmed.startsWith("ipfs://")) return trimmed.slice("ipfs://".length);
    if (/^(Qm[1-9A-HJ-NP-Za-km-z]{44}|bafy[a-z0-9]+)$/.test(trimmed)) return trimmed;
    return null;
  }

  /** 把 Kubo /api/v0/add 的多行 JSON 响应解析出最后的 CID */
  function parseAddResponse(text) {
    const lines = String(text)
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        const obj = JSON.parse(lines[i]);
        if (obj && obj.Hash) return obj.Hash;
      } catch (e) {
        /* 跳过无法解析的行 */
      }
    }
    return null;
  }

  function create(options) {
    const opts = options || {};
    const mode = opts.mode || "local";
    const api = (opts.ipfsApi || DEFAULT_API).replace(/\/+$/, "");
    const gateway = (opts.gateway || DEFAULT_GATEWAY).replace(/\/?$/, "/");
    const storage = resolveStorage(opts.storage);
    const fetchImpl = opts.fetch || (typeof fetch !== "undefined" ? fetch : null);

    /**
     * 保存原文，返回内容地址。
     * @param {string} text 原文
     * @param {string} [key] local 模式下用于检索的键
     * @returns {Promise<{uri: string, cid: string|null}>}
     */
    async function put(text, key) {
      if (typeof text !== "string" || text.length === 0) {
        throw new Error("内容不能为空");
      }

      if (mode === "local") {
        const k = KEY_PREFIX + (key || Date.now());
        storage.setItem(k, text);
        return { uri: "local://" + k, cid: null };
      }

      if (mode === "manual") {
        const cid = extractCid(opts.cid);
        if (!cid) throw new Error("manual 模式需要提供合法的 contentCid");
        return { uri: "ipfs://" + cid, cid };
      }

      if (mode === "ipfs") {
        if (!fetchImpl) throw new Error("当前环境没有 fetch，无法上传到 IPFS");
        const form = new FormData();
        form.append("file", new Blob([text], { type: "text/plain" }), "content.txt");

        const res = await fetchImpl(api + "/api/v0/add?pin=true", {
          method: "POST",
          body: form,
        });
        if (!res.ok) {
          throw new Error("IPFS 上传失败：HTTP " + res.status);
        }
        const cid = parseAddResponse(await res.text());
        if (!cid) throw new Error("IPFS 返回里没有解析到 CID");
        return { uri: "ipfs://" + cid, cid };
      }

      throw new Error("未知的存储模式：" + mode);
    }

    /**
     * 取回原文。取不到时返回 null，由调用方决定如何提示。
     */
    async function get(uri) {
      if (!uri) return null;

      if (uri.startsWith("local://")) {
        return storage.getItem(uri.slice("local://".length));
      }

      if (uri.startsWith("ipfs://")) {
        const cid = extractCid(uri);
        if (!cid || !fetchImpl) return null;
        try {
          const res = await fetchImpl(gateway + cid, { cache: "no-store" });
          if (!res.ok) return null;
          return await res.text();
        } catch (e) {
          return null;
        }
      }

      return null;
    }

    return { mode, api, gateway, put, get };
  }

  return { create, extractCid, parseAddResponse, DEFAULT_API, DEFAULT_GATEWAY };
});