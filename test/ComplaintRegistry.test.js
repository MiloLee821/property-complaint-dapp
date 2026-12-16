const { expect } = require("chai");
const { ethers } = require("hardhat");

// 与合约里的 enum 顺序保持一致
const Status = { Pending: 0, Processing: 1, Resolved: 2, Rejected: 3 };

// 测试用的内容地址，模拟上传 IPFS 后拿到的 CID
const LOCAL_URI = "";
const IPFS_URI = "ipfs://QmTestCidForComplaint1234567890";

describe("ComplaintRegistry（物业投诉存证）", function () {
  let registry;
  let owner, manager, resident, stranger;

  beforeEach(async function () {
    [owner, manager, resident, stranger] = await ethers.getSigners();
    registry = await ethers.deployContract("ComplaintRegistry");
    await registry.waitForDeployment();
  });

  // 统一封装，避免每个用例都写三个参数
  const submit = (signer, category = "电梯", hash = "hash-001", uri = LOCAL_URI) =>
    registry.connect(signer).submitComplaint(category, hash, uri);

  const handle = (signer, id, hash, status, uri = LOCAL_URI) =>
    registry.connect(signer).handleComplaint(id, hash, uri, status);

  describe("部署与权限", function () {
    it("部署者是 owner，且自动成为处理人", async function () {
      expect(await registry.owner()).to.equal(owner.address);
      expect(await registry.managers(owner.address)).to.equal(true);
    });

    it("只有 owner 能增删处理人", async function () {
      await expect(registry.connect(stranger).addManager(manager.address))
        .to.be.revertedWithCustomError(registry, "NotOwner");

      await expect(registry.addManager(manager.address))
        .to.emit(registry, "ManagerAdded").withArgs(manager.address);
      expect(await registry.managers(manager.address)).to.equal(true);

      await expect(registry.removeManager(manager.address))
        .to.emit(registry, "ManagerRemoved").withArgs(manager.address);
      expect(await registry.managers(manager.address)).to.equal(false);
    });
  });

  describe("提交投诉", function () {
    it("编号从 1 递增，初始状态为待处理", async function () {
      await submit(resident, "电梯", "hash-001");
      await submit(resident, "噪音", "hash-002");

      expect(await registry.complaintCount()).to.equal(2);

      const c = await registry.getComplaint(1);
      expect(c.id).to.equal(1);
      expect(c.reporter).to.equal(resident.address);
      expect(c.category).to.equal("电梯");
      expect(c.contentHash).to.equal("hash-001");
      expect(c.status).to.equal(Status.Pending);
      expect(c.recordCount).to.equal(0);
      expect(c.createdAt).to.be.greaterThan(0);
    });

    it("提交时发出事件，便于链下索引", async function () {
      await expect(submit(resident, "停车", "hash-003"))
        .to.emit(registry, "ComplaintSubmitted");
    });

    it("类别或哈希为空时拒绝", async function () {
      await expect(submit(resident, "", "hash"))
        .to.be.revertedWithCustomError(registry, "EmptyField");
      await expect(submit(resident, "电梯", ""))
        .to.be.revertedWithCustomError(registry, "EmptyField");
    });

    it("保存 IPFS 内容地址", async function () {
      await submit(resident, "电梯", "hash-ipfs", IPFS_URI);
      const c = await registry.getComplaint(1);
      expect(c.contentUri).to.equal(IPFS_URI);
    });

    it("内容只存本地时允许空地址", async function () {
      await submit(resident, "电梯", "hash-local", "");
      const c = await registry.getComplaint(1);
      expect(c.contentUri).to.equal("");
    });
  });

  describe("处理流程与状态机", function () {
    beforeEach(async function () {
      await submit(resident, "电梯", "hash-100");
    });

    it("非处理人无法处理投诉", async function () {
      await expect(handle(stranger, 1, "record-hash", Status.Processing))
        .to.be.revertedWithCustomError(registry, "NotManager");
    });

    it("待处理 -> 处理中，记录被追加", async function () {
      await expect(handle(owner, 1, "record-1", Status.Processing))
        .to.emit(registry, "ComplaintHandled");

      const c = await registry.getComplaint(1);
      expect(c.status).to.equal(Status.Processing);
      expect(c.recordCount).to.equal(1);

      const rec = await registry.getRecord(1, 0);
      expect(rec.handler).to.equal(owner.address);
      expect(rec.contentHash).to.equal("record-1");
      expect(rec.newStatus).to.equal(Status.Processing);
      expect(rec.createdAt).to.be.greaterThan(0);
    });

    it("处理记录保存内容地址", async function () {
      await handle(owner, 1, "record-ipfs", Status.Processing, "ipfs://QmRecordCid999");
      const rec = await registry.getRecord(1, 0);
      expect(rec.contentUri).to.equal("ipfs://QmRecordCid999");
    });

    it("处理中 -> 已解决，记录累加到两条", async function () {
      await handle(owner, 1, "record-1", Status.Processing);
      await handle(owner, 1, "record-2", Status.Resolved);

      const c = await registry.getComplaint(1);
      expect(c.status).to.equal(Status.Resolved);
      expect(c.recordCount).to.equal(2);
      expect(await registry.getRecordCount(1)).to.equal(2);
    });

    it("禁止跳步：待处理不能直接到已解决", async function () {
      await expect(handle(owner, 1, "record-x", Status.Resolved))
        .to.be.revertedWithCustomError(registry, "InvalidTransition");
    });

    it("禁止回退：处理中不能退回待处理", async function () {
      await handle(owner, 1, "record-1", Status.Processing);
      await expect(handle(owner, 1, "record-2", Status.Pending))
        .to.be.revertedWithCustomError(registry, "InvalidTransition");
    });

    it("已解决后不可再改，历史无法被追加", async function () {
      await handle(owner, 1, "record-1", Status.Processing);
      await handle(owner, 1, "record-2", Status.Resolved);

      await expect(handle(owner, 1, "record-3", Status.Rejected))
        .to.be.revertedWithCustomError(registry, "AlreadyFinalized");
    });

    it("待处理可直接驳回", async function () {
      await handle(owner, 1, "record-reject", Status.Rejected);
      const c = await registry.getComplaint(1);
      expect(c.status).to.equal(Status.Rejected);
      expect(c.recordCount).to.equal(1);
    });

    it("处理说明哈希为空时拒绝", async function () {
      await expect(handle(owner, 1, "", Status.Processing))
        .to.be.revertedWithCustomError(registry, "EmptyField");
    });

    it("处理不存在的投诉会报错", async function () {
      await expect(handle(owner, 999, "record-x", Status.Processing))
        .to.be.revertedWithCustomError(registry, "ComplaintNotFound");
    });
  });

  describe("存证校验", function () {
    beforeEach(async function () {
      await submit(resident, "电梯", "hash-200");
      await handle(owner, 1, "record-verified", Status.Processing);
    });

    it("哈希一致时校验通过", async function () {
      expect(await registry.verifyRecordHash(1, 0, "record-verified")).to.equal(true);
    });

    it("内容被改动后校验失败", async function () {
      expect(await registry.verifyRecordHash(1, 0, "record-tampered")).to.equal(false);
    });

    it("越界下标返回 false 而不是报错", async function () {
      expect(await registry.verifyRecordHash(1, 99, "whatever")).to.equal(false);
    });
  });

  describe("按提交人查询", function () {
    beforeEach(async function () {
      await submit(resident, "电梯", "h1");   // id 1
      await submit(stranger, "噪音", "h2");   // id 2
      await submit(resident, "停车", "h3");   // id 3
      await submit(resident, "绿化", "h4");   // id 4
    });

    it("只返回该地址提交的投诉", async function () {
      const [ids, total] = await registry.getComplaintsByReporter(resident.address, 0, 10);
      expect(total).to.equal(3);
      expect(ids.map((i) => Number(i))).to.deep.equal([1, 3, 4]);
    });

    it("分页参数生效", async function () {
      const [ids, total] = await registry.getComplaintsByReporter(resident.address, 1, 1);
      expect(total).to.equal(3);
      expect(ids.map((i) => Number(i))).to.deep.equal([3]);
    });

    it("没有投诉的地址返回空数组", async function () {
      const [ids, total] = await registry.getComplaintsByReporter(manager.address, 0, 10);
      expect(total).to.equal(0);
      expect(ids.length).to.equal(0);
    });
  });
});