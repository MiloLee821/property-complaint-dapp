// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/**
 * @title 物业服务投诉与处理记录存证系统
 * @notice 业主提交投诉，物业按流程处理，全过程在链上留痕且不可篡改。
 *
 * 设计取舍（重要）：
 * 链上只存「投诉类别 + 内容哈希 + 状态 + 时间戳」，不存投诉正文、图片、处理意见原文。
 * 原因是链上存储按字节计费且永久可查，把几 MB 的图片和长文本写进去成本极高；
 * 而这些内容本身也不需要全网共识，只需要「被改动能发现」。
 * 所以正文和证据放在链下（数据库或 IPFS），链上留它的哈希：
 * 任何人拿链下原文重新算一次哈希，与链上对比，就能判断内容有没有被动过。
 */
contract ComplaintRegistry {
    /// @notice 投诉状态机：待处理 -> 处理中 -> 已解决 / 已驳回
    enum Status {
        Pending,    // 待处理，业主刚提交
        Processing, // 处理中，物业已接单
        Resolved,   // 已解决
        Rejected    // 已驳回（不属于物业职责、证据不足等）
    }

    struct Complaint {
        uint256 id;
        address reporter;      // 提交人（业主）
        string category;       // 类别，如「电梯」「噪音」「停车」
        string contentHash;    // 投诉正文 + 证据的哈希（链下内容指纹）
        string contentUri;     // 内容地址，如 ipfs://Qm...；未上传时为 local://xxx 或空
        uint64 createdAt;      // 提交时间
        uint64 updatedAt;      // 最后一次状态变更时间
        Status status;         // 当前状态
        uint32 recordCount;    // 处理记录条数
    }

    struct HandlingRecord {
        address handler;       // 处理人（物业）
        string contentHash;    // 处理说明 + 现场照片的哈希
        string contentUri;     // 处理材料的内容地址
        Status newStatus;      // 这一步把投诉改成了什么状态
        uint64 createdAt;      // 处理时间
    }

    /// @notice 管理方（物业公司），可增删处理人
    address public owner;

    /// @notice 被授权的处理人
    mapping(address => bool) public managers;

    /// @notice 投诉总数，同时用作自增 ID
    uint256 public complaintCount;

    mapping(uint256 => Complaint) private _complaints;
    mapping(uint256 => HandlingRecord[]) private _records;

    event ComplaintSubmitted(
        uint256 indexed id,
        address indexed reporter,
        string category,
        string contentHash,
        string contentUri,
        uint64 createdAt
    );

    event ComplaintHandled(
        uint256 indexed id,
        address indexed handler,
        Status newStatus,
        string contentHash,
        string contentUri,
        uint64 createdAt
    );

    event ManagerAdded(address indexed manager);
    event ManagerRemoved(address indexed manager);

    error NotOwner();
    error NotManager();
    error EmptyField();
    error ComplaintNotFound(uint256 id);
    error InvalidTransition(Status from, Status to);
    error AlreadyFinalized(uint256 id);

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    modifier onlyManager() {
        if (!managers[msg.sender]) revert NotManager();
        _;
    }

    constructor() {
        owner = msg.sender;
        managers[msg.sender] = true; // 部署者默认就是处理人，省一次配置
        emit ManagerAdded(msg.sender);
    }

    // ---------------------------------------------------------------
    // 权限管理
    // ---------------------------------------------------------------

    function addManager(address account) external onlyOwner {
        if (account == address(0)) revert EmptyField();
        managers[account] = true;
        emit ManagerAdded(account);
    }

    function removeManager(address account) external onlyOwner {
        managers[account] = false;
        emit ManagerRemoved(account);
    }

    // ---------------------------------------------------------------
    // 业主侧：提交投诉
    // ---------------------------------------------------------------

    /**
     * @notice 提交一条投诉
     * @param category 投诉类别，不能为空
     * @param contentHash 链下投诉内容的哈希，不能为空
     * @param contentUri 链下内容地址（如 ipfs://Qm...），可为空：内容只存在本地时传 local:// 或空串
     * @return id 新投诉的编号，从 1 开始
     * @dev 不限制提交人身份：一个地址可以代表一位业主，也可以代表业委会代提。
     *      真要限制就得引入白名单，但白名单本身又由中心化管理，反而削弱存证可信度。
     */
    function submitComplaint(
        string calldata category,
        string calldata contentHash,
        string calldata contentUri
    ) external returns (uint256 id) {
        if (bytes(category).length == 0 || bytes(contentHash).length == 0) revert EmptyField();

        id = ++complaintCount;
        uint64 now_ = uint64(block.timestamp);

        _complaints[id] = Complaint({
            id: id,
            reporter: msg.sender,
            category: category,
            contentHash: contentHash,
            contentUri: contentUri,
            createdAt: now_,
            updatedAt: now_,
            status: Status.Pending,
            recordCount: 0
        });

        emit ComplaintSubmitted(id, msg.sender, category, contentHash, contentUri, now_);
    }

    // ---------------------------------------------------------------
    // 物业侧：处理并留痕
    // ---------------------------------------------------------------

    /**
     * @notice 追加一条处理记录，并把投诉推进到新状态
     * @param id 投诉编号
     * @param contentHash 本次处理说明/照片的哈希
     * @param contentUri 本次处理材料的内容地址（如 ipfs://Qm...），可为空
     * @param newStatus 目标状态，必须符合状态机
     * @dev 每条记录只增不改：合约里没有任何修改或删除历史记录的函数，
     *      这是「处理过程可追溯」的底线。
     */
    function handleComplaint(
        uint256 id,
        string calldata contentHash,
        string calldata contentUri,
        Status newStatus
    ) external onlyManager {
        if (bytes(contentHash).length == 0) revert EmptyField();

        Complaint storage c = _complaints[id];
        if (c.id == 0) revert ComplaintNotFound(id);

        Status current = c.status;
        if (current == Status.Resolved || current == Status.Rejected) {
            revert AlreadyFinalized(id);
        }
        if (!_canTransition(current, newStatus)) {
            revert InvalidTransition(current, newStatus);
        }

        uint64 now_ = uint64(block.timestamp);

        _records[id].push(
            HandlingRecord({
                handler: msg.sender,
                contentHash: contentHash,
                contentUri: contentUri,
                newStatus: newStatus,
                createdAt: now_
            })
        );

        c.status = newStatus;
        c.updatedAt = now_;
        c.recordCount += 1;

        emit ComplaintHandled(id, msg.sender, newStatus, contentHash, contentUri, now_);
    }

    /// @dev 状态机白名单：只允许沿这几条边前进，禁止跳步和回退
    function _canTransition(Status from, Status to) private pure returns (bool) {
        if (from == Status.Pending) {
            return to == Status.Processing || to == Status.Rejected;
        }
        if (from == Status.Processing) {
            return to == Status.Resolved || to == Status.Rejected;
        }
        return false;
    }

    // ---------------------------------------------------------------
    // 查询
    // ---------------------------------------------------------------

    function getComplaint(uint256 id) external view returns (Complaint memory) {
        if (_complaints[id].id == 0) revert ComplaintNotFound(id);
        return _complaints[id];
    }

    function getRecord(uint256 id, uint256 index) external view returns (HandlingRecord memory) {
        if (index >= _records[id].length) revert ComplaintNotFound(id);
        return _records[id][index];
    }

    function getRecordCount(uint256 id) external view returns (uint256) {
        return _records[id].length;
    }

    /**
     * @notice 校验某个处理记录的内容是否被改过
     * @param id 投诉编号
     * @param index 记录下标
     * @param contentHash 由链下原文重新计算出的哈希
     * @return 是否与链上留存的哈希一致
     * @dev 这个函数本身不写链，只做比对。前端「验证存证」按钮调的就是它。
     */
    function verifyRecordHash(uint256 id, uint256 index, string calldata contentHash)
        external
        view
        returns (bool)
    {
        if (index >= _records[id].length) return false;
        return keccak256(bytes(_records[id][index].contentHash)) == keccak256(bytes(contentHash));
    }

    /// @notice 按提交人分页查询其投诉编号，避免一次返回过多数据
    function getComplaintsByReporter(address reporter, uint256 offset, uint256 limit)
        external
        view
        returns (uint256[] memory ids, uint256 total)
    {
        uint256 count = 0;
        for (uint256 i = 1; i <= complaintCount; i++) {
            if (_complaints[i].reporter == reporter) count++;
        }

        total = count;
        if (offset >= count || limit == 0) {
            return (new uint256[](0), total);
        }

        uint256 size = count - offset < limit ? count - offset : limit;
        ids = new uint256[](size);
        uint256 found = 0;
        uint256 filled = 0;
        for (uint256 i = 1; i <= complaintCount && filled < size; i++) {
            if (_complaints[i].reporter != reporter) continue;
            if (found >= offset) {
                ids[filled] = i;
                filled++;
            }
            found++;
        }
    }
}