# 基于区块链的物业服务投诉与处理记录存证系统

业主提交投诉，物业按流程处理，全过程在链上留痕、不可篡改、可公开核验。

一个可运行的 DApp：Solidity 合约 + Hardhat 测试 + 原生 HTML/JS 前端（ethers.js v6 + MetaMask）。

## 要解决的问题

小区投诉走微信群或电话，天然有三个毛病：

1. **记录会丢**：聊天记录翻不到，物业说"没收到过"；
2. **处理过程不透明**：投诉有没有人接、处理到哪一步，业主只能等；
3. **事后可改**：纸质台账、Excel 表格谁都能改，出了纠纷没有可信凭证。

这套系统把"谁在什么时候提交了什么、物业在什么时候推进到了哪一步"写进区块链。链上数据一旦写入，物业改不了，业主也改不了，双方都能查。

## 架构

```mermaid
flowchart LR
    A["业主 / 物业人员"] -->|浏览器 + MetaMask| B["前端页面<br/>原生 HTML/JS + ethers.js"]
    B -->|读: 查询投诉与记录<br/>写: 提交 / 处理| C["ComplaintRegistry 合约<br/>Solidity 0.8.24"]
    B -->|存正文、照片等原文| D["链下存储适配器 storage.js<br/>本地 localStorage / IPFS 节点 / 手动 CID"]
    D -.->|"keccak256(原文) 上链<br/>内容地址也上链"| C
```

关键分工：**链上只放指纹和地址，链下放原文**。原文体积大、也不需要全网共识，真正要防的是"事后被偷偷改"，所以链上存它的哈希就够了；再存一个 `contentUri` 指明原文在哪，别人拿到这个地址才能自己去核对。

## 投诉状态机

```mermaid
stateDiagram-v2
    [*] --> 待处理: 业主提交
    待处理 --> 处理中: 物业接单
    待处理 --> 已驳回: 不予受理
    处理中 --> 已解决: 处理完成
    处理中 --> 已驳回: 无法处理
    已解决 --> [*]
    已驳回 --> [*]
```

合约里用白名单实现，只允许沿这几条边前进：

- **禁止跳步**：待处理不能直接到已解决，必须经过处理中，保证"处理过程"有记录；
- **禁止回退**：状态只能前进，不能退回待处理，避免撤回操作抹掉痕迹；
- **终态锁定**：已解决 / 已驳回之后，任何角色都不能再追加记录。

## 为什么链上不存正文

这是本项目最重要的设计取舍，也是被问得最多的点。

| 方案 | 成本 | 问题 |
| --- | --- | --- |
| 正文和图片全部上链 | 每 KB 都要付 gas，一张照片可能上百元 | 贵到不可用；且区块链公开，投诉人隐私泄露 |
| 只存哈希，原文放链下 | 一条投诉的存储成本固定为几十字节 | 原文可能丢失，需配合链下备份 |
| 完全不上链，只存数据库 | 便宜 | 没有第三方可信凭证，回到原点 |

选第二种。"链上哈希 + 链下原文"能证明两件事：内容确实在某时刻存在过，且至今没被改过。校验方式是拿原文重算 `keccak256`，与链上比对。

## 合约设计

### 数据结构

```solidity
struct Complaint {
    uint256 id;
    address reporter;    // 提交人
    string  category;    // 类别：电梯 / 停车 / 噪音…
    string  contentHash; // 链下正文的 keccak256
    string  contentUri;  // 内容地址：ipfs://Qm… / local://… / 空
    uint64  createdAt;
    uint64  updatedAt;
    Status  status;
    uint32  recordCount;
}

struct HandlingRecord {
    address handler;     // 处理人
    string  contentHash; // 处理说明 + 现场照片的哈希
    string  contentUri;  // 处理材料的内容地址
    Status  newStatus;   // 这一步推进到什么状态
    uint64  createdAt;
}
```

`contentHash` 和 `contentUri` 是两件事：前者回答"内容有没有被改"，后者回答"内容去哪儿找"。只存哈希的话，一旦原文没了就永远无法核对；只存地址的话，地址指向的内容可以被换掉。两个一起存，才既有定位能力又有防篡改能力。

### 主要方法

| 方法 | 权限 | 说明 |
| --- | --- | --- |
| `submitComplaint(category, contentHash, contentUri)` | 任何人 | 提交投诉，返回自增编号 |
| `handleComplaint(id, contentHash, contentUri, newStatus)` | 处理人 | 追加处理记录并推进状态 |
| `addManager` / `removeManager` | 合约 owner | 管理物业处理人名单 |
| `getComplaint(id)` | 任何人 | 查询单条投诉 |
| `getRecord(id, index)` | 任何人 | 查询某条处理记录 |
| `verifyRecordHash(id, index, hash)` | 任何人 | 校验链下内容是否被改过 |
| `getComplaintsByReporter(addr, offset, limit)` | 任何人 | 按提交人分页查询 |

### 几条设计原则

**历史只增不改。** 合约里没有任何修改或删除 `HandlingRecord` 的函数。想让记录消失，只能把整条链回滚，而那不是某个物业能做到的事。

**用自定义 error 而不是 require 字符串。** `revert InvalidTransition(from, to)` 比 `require(false, "invalid")` 省 gas，错误信息还能带上具体状态，前端可以直接提示"待处理不能直接改成已解决"。

**提交不限制身份。** 没有引入业主白名单：白名单本身由物业维护，反而把信任重新交回中心，削弱了存证的意义。是否本人小区业主，属于链下实名认证的事。

**事件优先。** 每次提交和推进都发事件，链下可以用事件做索引，不用遍历全部投诉。

## 目录结构

```
property-complaint-dapp/
├── contracts/
│   └── ComplaintRegistry.sol     # 合约，约 280 行
├── test/
│   └── ComplaintRegistry.test.js # 合约测试，23 个用例
├── scripts/
│   ├── deploy.js                 # 部署 + 写入演示数据 + 导出前端配置
│   ├── hash.js                   # 计算内容哈希的小工具
│   └── test-storage.js           # 链下存储适配器测试，14 个用例
├── frontend/
│   ├── index.html                # 单页前端，ethers.js 走 jsDelivr
│   └── storage.js                # 链下存储适配器（本地 / IPFS / 手动）
├── hardhat.config.js
└── package.json
```

## 快速开始

### 1. 安装与测试

```bash
npm install
npx hardhat test          # 合约：23 passing
npm run test:storage      # 链下存储适配器：14 passing
```

存储适配器的测试不需要装 IPFS：脚本里起一个本地 HTTP 服务模拟 Kubo 的 `/api/v0/add` 和 `/ipfs/<cid>` 两个接口，验证上传、CID 解析、回读和出错处理。

### 2. 起本地链

```bash
npx hardhat node
```

会打印 20 个测试账户和私钥，记下第一个（部署账户）。

### 3. 部署合约

另开一个终端：

```bash
npm run deploy:local
```

脚本会输出合约地址、写入 2 条演示投诉（其中 1 条进入处理中），并把地址和 ABI 写到 `frontend/deployed.json`，前端会自动读取。

### 4. 打开前端

`frontend/index.html` 需要经 HTTP 访问（`file://` 下 `fetch` 取不到 `deployed.json`）：

```bash
cd frontend
python -m http.server 8080
```

浏览器打开 `http://127.0.0.1:8080`，点「连接 MetaMask」，网络选 `Localhost 8545`（或手动添加 `http://127.0.0.1:8545`，链 ID `31337`），导入 hardhat node 打印的测试账户。

### 5. 换合约地址

如果重开了本地链，地址会变。可以直接在 URL 上覆盖，不必改文件：

```
http://127.0.0.1:8080/?address=0x你的合约地址
```

## 链下存储：三种模式

前端左侧「链下存储」可以切换，选择会记在 localStorage 里，刷新不丢。

| 模式 | 原文存在哪 | 链上 `contentUri` | 适合 |
| --- | --- | --- | --- |
| 本地浏览器 | localStorage | `local://complaints:content-…` | 零依赖演示，只需要链和钱包 |
| IPFS 节点 | 本机 Kubo，按 CID 寻址 | `ipfs://Qm…` | 想演示"换台机器也能取回原文并校验" |
| 手动填 CID | 你自己在别处上传 | `ipfs://Qm…` | 没有本地节点，但已经有 CID |

三种模式共用 `frontend/storage.js` 一个接口：`put(原文, key)` 返回内容地址，`get(uri)` 把原文取回来。页面不关心底层是 localStorage 还是 IPFS，只拿地址去比对哈希。

想跑 IPFS 模式，先装 Kubo 并起节点：

```bash
ipfs init
ipfs daemon
# 上传接口默认 http://127.0.0.1:5001
# 本机网关默认 http://127.0.0.1:8080/ipfs/
```

浏览器从页面直连节点属于跨域请求，Kubo 需要放行来源：

```bash
ipfs config --json API.HTTPHeaders.Access-Control-Allow-Origin '["*"]'
ipfs config --json API.HTTPHeaders.Access-Control-Allow-Methods '["PUT","POST","GET"]'
# 改完重启 ipfs daemon
```

不想装节点就把网关换成公共网关（如 `https://ipfs.io/ipfs/`），读取能用；上传仍需要一个节点或第三方 Pinning 服务。

## 演示篡改检测（答辩可以直接演）

1. 用业主账户提交一条投诉，前端先把正文存进浏览器 localStorage，拿到 `contentUri`，再把哈希和地址一起上链；
2. 打开浏览器控制台，改掉刚才那条正文（本地模式存的是纯文本，键名以 `complaints:` 开头）：
   ```js
   const k = Object.keys(localStorage).find(k => k.startsWith("complaints:content-"));
   localStorage.setItem(k, "这条内容被物业偷偷改过了");
   ```
3. 刷新页面，投诉卡片下会显示 **✗ 内容已被改动**。

链上哈希没变，链下内容变了，比对立刻失败。这就是存证系统的核心价值。换成 IPFS 模式同理：CID 是不可变的，改内容必然改变 CID，链上记的地址就再也指向不到它。

## 测试覆盖

合约 23 个用例，分四组：

- **部署与权限**：owner 设置、处理人增删、非 owner 越权被拒
- **提交投诉**：编号自增、初始状态、事件触发、空字段被拒、保存 IPFS 地址、允许空地址
- **处理流程与状态机**：正常流转、跳步被拒、回退被拒、终态锁定、非处理人越权、不存在的投诉、处理哈希为空被拒
- **存证校验与查询**：哈希一致通过、内容改动后失败、越界下标返回 false、按提交人分页

```bash
npx hardhat test
# 23 passing (794ms)
```

链下存储适配器 14 个用例：

- **CID 解析**：`ipfs://` 前缀、裸 CID、非法字符串
- **响应解析**：Kubo 多行 JSON 取最后的 Hash、坏行跳过
- **local 模式**：写入返回 `local://`、按地址回读、空内容被拒
- **ipfs 模式**：上传返回 CID、经网关回读原文、不存在的 CID 返回 null
- **manual 模式**：使用外部 CID、非法 CID 被拒
- **错误处理**：节点不可达时 `put` 报错

```bash
npm run test:storage
# 共 14 项，14 通过，0 失败
```

## 已知限制

- **默认还是本地存储**。想让别人也能校验，得切到 IPFS 模式并保证节点在线；只用 localStorage 时，换设备或清缓存就看不到原文了。
- **IPFS 上传依赖本机节点或第三方服务**，页面没有内置 Pinata 之类的 API Key，也没有做上传进度与重试。
- **没有身份认证**。合约不校验提交人是不是真实业主，这属于链下实名环节。
- **没有分页查询全部投诉**的接口，前端是一次性遍历 1..count。投诉量上千时应该改成事件索引 + 链下缓存。
- **图片证据没有实现**。目前哈希的是文本，`storage.js` 的 `put` 接收字符串，换 IPFS 后同一套逻辑可以扩展到图片。

## 后续规划

- [x] 链下存储换成 IPFS，前端支持本地 IPFS 节点直传
- [ ] 支持图片证据：上传后拿 CID，正文与图片一起算哈希
- [ ] 增加按状态、类别的链下索引服务，支持筛选与统计
- [ ] 处理超时自动升级：物业 72 小时不接单，事件触发提醒
- [ ] 合约升级为可验证的 UUPS 代理，预留字段扩展

## License

MIT