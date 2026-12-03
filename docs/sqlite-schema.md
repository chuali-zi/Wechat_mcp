# 已准备 SQLite 数据源及结构边界

清单描述由操作者取得授权、已单独导出的本地 SQLite 副本。每个条目只授予一个文件。文件名和所在目录没有授权含义，也不参与识别。清单路径可从启动参数指定，文件路径可相对于清单。每个文件须能单独打开，保留待合并的 WAL 或回滚日志时应重新导出一致副本。不要手工删除日志文件来满足这一条件。

```json
{
  "version": 1,
  "sources": [
    { "id": "contacts", "platform": "wechat", "account": "demo", "path": "demo/contacts.sqlite" },
    { "id": "sessions", "platform": "wechat", "account": "demo", "path": "demo/sessions.sqlite" },
    { "id": "messages-0", "platform": "wechat", "account": "demo", "path": "demo/shard-0.sqlite" },
    { "id": "assets", "platform": "wechat", "account": "demo", "role": "assets", "path": "demo/assets.sqlite" },
    { "id": "qq-messages", "platform": "qq", "account": "demo-qq", "path": "demo/qq.sqlite" }
  ]
}
```

`id` 为唯一源别名。`role`、`account` 可选，允许 ASCII 字母、数字、点、短横线和下划线，以字母或数字开头，最多 64 字符。选择账号和判断本人消息时，按 README 约定配置账号标识。QQ 消息源可设 `chat_names` 对象，键为同一账号的 `qq:<account>:<private|group>:<peer>`，值为本地覆盖名称。诊断只返回源别名、平台、结构标签与状态。应选用不含姓名、账号或路径的源别名。

## 盘点一个副本

`list_sources` 的 `reload` 报告清单状态（`ready`、`blocked` 或 `unconfigured`）及最近一次生效变更的版本和条目数。`refresh_sources({})` 立即重新校验原清单，返回本次清单变更的 `added / updated / removed` 和当前源诊断。这些计数描述授权条目。替换相同路径下的 SQLite 内容可以改变快照版本而不增加清单计数。状态只显示源别名、计数和诊断。

| MCP 调用 | 返回内容 |
| --- | --- |
| `list_sources({})` | 所有授权条目的别名、平台、结构标签、SQLite `application_id`、`user_version`、表数及元数据不完整的表数。每个文件独立报告可用性。 |
| `list_sources({"verify_integrity":true})` | 逐个文件执行 `PRAGMA quick_check(1)`。可读且通过检查的文件返回 `integrity: ok`。遇到损坏只返回该源的错误码。这项检查会读取数据页，默认诊断只检查结构。 |
| `inspect_schema({"source_id":"messages-0"})` | 按名称排序的用户表、视图、虚表与 shadow 表，列序、声明类型、主键顺序、非空/默认值存在性、隐藏/生成列标记、STRICT、WITHOUT ROWID、索引和关系。 |

结构枚举默认每页 25 个对象，可用 `table_prefix`（忽略大小写）、`limit`（1–100）和 `offset` 选择范围。继续时保留相同前缀和 limit，传回 `next_offset` 作为 `offset`，并携带上一页的 `revision` 以检测中途换库。 `next_offset: null` 表示当前筛选已枚举完。 `total_tables` 是此源对象总数，`matched_tables` 是前缀匹配数。每页包含起点位于本页表内的全部关系，目标表可在其他页；遍历所有页即可获得全库关系列表。

索引记录名称、唯一性、来源（普通索引、UNIQUE、主键）、是否部分索引，以及每个键列和辅助列的位置、排序方向和排序规则。`cid=-2` 代表表达式键，`cid=-1` 代表 rowid。结构枚举不返回可能含私有常量的原始 DDL、列默认值、部分索引谓词或表达式正文。SQLite 内部 `sqlite_*` 表省略，表上的自动索引仍会显示。无法解析的视图或缺少模块的虚表记录名称和 `metadataStatus: unavailable`。底层文件错误按源返回。

`relations[].evidence` 中的 `declared` 取自实际 `PRAGMA foreign_key_list`，支持复合外键；表内 `foreignKeys` 保留外键序号、列序、更新/删除规则。标为 `reader-source` 的关系来自旧读取器明确使用的 join，仅在两端存在匹配结构时出现。跨文件的字符串关联、按会话计算的表名列在下表中。

## 本仓库可说明的微信结构

下表中的文件名用于对照旧项目历史。源码证据来自基线提交 `15bfa98c113ec5dfd881420c350da4d90d48346d` 的适配器、后端和 TS 查询端。合成证据来自该提交的测试建表脚本以及 2.0 测试。没有微信客户端实机数据库或官方全版本结构证明。[微信适配器](https://github.com/chuali-zi/Wechat_mcp/blob/15bfa98c113ec5dfd881420c350da4d90d48346d/python/wxtext/adapter.py) · [旧后端](https://github.com/chuali-zi/Wechat_mcp/blob/15bfa98c113ec5dfd881420c350da4d90d48346d/python/weflow_backend/backend.py) · [查询端](https://github.com/chuali-zi/Wechat_mcp/blob/15bfa98c113ec5dfd881420c350da4d90d48346d/mcp/query.ts) · [基线合成夹具](https://github.com/chuali-zi/Wechat_mcp/blob/15bfa98c113ec5dfd881420c350da4d90d48346d/python/tests/fixtures.py)

| 文件族/表 | 源码依据与字段 | 关系和证据边界 |
| --- | --- | --- |
| `contact/contact.db` → `contact` | 识别键 `username`。历史读取 `alias, nick_name, remark, local_type`，头像 URL 在部分结构用 `big_head_img_url, big_head_url, small_head_img_url, small_head_url, head_img_url`。 | `username` 对应会话的 `username`。合成夹具有文本主键；实机的索引定义须枚举。 |
| 同库 `chat_room, chatroom_member, name2id, stranger` | 群名单签名要求 `chat_room(id, username, ext_buffer)`、`chatroom_member(room_id, member_id)`、`name2id(username)`。资料表用 `username, nick_name, remark`。TS 历史候选群主字段 `room_owner, owner, owner_id, chatroom_owner`，群创建时间候选 `create_time, create_timestamp, created_at`。 | `room_id → chat_room.id`、`member_id → name2id.rowid`，再以用户名匹配 `contact/stranger`。`ext_buffer` 可提供群昵称。仅有参与发言记录不能证明全体成员。 |
| `session/session.db` → `SessionTable` | 识别键 `username, last_timestamp`。其他已读列 `sort_timestamp, last_msg_type, unread_count`。 | 会话标识对应联系人和消息表名，时间反映本地记录。合成夹具有前三列。 |
| `message/message_N.db` → `Msg_<md5>`、`Name2Id` | `local_id, local_type, real_sender_id, create_time, message_content`。兼容字段 `server_id, sort_seq, compress_content, WCDB_CT_message_content`。映射列为拼写不同的 `Name2Id.user_name`。 | 表名后缀为会话标识 UTF-8 字节的 MD5。每个分片使用自己的 `real_sender_id → Name2Id.rowid`。合成夹具有 `local_id INTEGER PRIMARY KEY` 与用户名的 TEXT PRIMARY KEY；同名对象在另一分片可用不同 rowid。 |
| `hardlink.db` → `image_hardlink_info_v4, dir2id` | 历史查询使用 `md5, file_name, type, dir1, dir2, modify_time`、`dir2id.username`。 | 两个目录引用分别指向 `dir2id.rowid`。盘点支持这个结构；索引中的文件名不授予文件系统访问。 |
| `media/media_N.db` | 历史合成夹具示例 `media_item(id INTEGER PRIMARY KEY, file_name TEXT)`。 | 表名和列仅是测试样本。实际副本按结构枚举。 |
| `sns.db` | 历史后端按名称解析该库，基线缺少可验证的朋友圈业务表字段契约。 | 可枚举显式提供的普通 SQLite；业务结构标签可为 `unknown_schema`。 |
| 产品自定义资源源，`role=assets` → `prepared_asset` | `md5 TEXT PRIMARY KEY, mime_type TEXT, content BLOB`。2.0.2 可选 `variant TEXT`，记录 `original`、`standard` 或 `thumbnail`。 | 通过消息提供的摘要匹配同账号的已授权资源。额外列和角色是产品输入约定，已用合成夹具验证；具体用法见[附件指南](media.md)。 |

旧合成库验证文本主键、整数主键及其 SQLite 自动索引。2.0 目录测试还构造了部分复合索引、逆序列和显式外键。这里没有关于微信真实分库索引名称或列顺序的静态承诺，`inspect_schema` 返回当前副本的实际值。

## QQ NT 结构

来源为历史 QQ 读取器和合成测试。字段以 SQLite **标识符** 的数字字符串记录。不同 QQ NT 构建可能增删数字列，同一数字在其他表中不自动沿用这里的语义。[历史 QQ 读取器](https://github.com/chuali-zi/Wechat_mcp/blob/15bfa98c113ec5dfd881420c350da4d90d48346d/python/qqhistory/reader.py) · [历史 QQ 测试](https://github.com/chuali-zi/Wechat_mcp/blob/15bfa98c113ec5dfd881420c350da4d90d48346d/python/tests/test_qqhistory.py)

| 文件/表 | 字段及已知用途 |
| --- | --- |
| `nt_msg.db` → `c2c_msg_table, group_msg_table` | `40001` 消息标识、`40030` 对端、`40033` 发送方、`40050` 时间、`40013` 方向、`40800` 消息体。可选 `40020, 40021` 作为发送方、对端回退，`40093, 40090` 作为昵称、群名片。|
| `group_info.db` → `group_list, group_detail_info_ver1` | 群标识 `60001`，显示名称候选 `60026, 60007`。元数据识别自描述别名 `group_id, group_code, member_count, member_num, owner_id, owner_uin, group_owner, create_time, created_at`。 |
| `profile_info.db` → `profile_info_v6` | `1002` 用户标识，名称候选 `20009, 20002`。 |

QQ 消息与群或私聊资料按同账号下的类型和对端标识关联。这是读取器逻辑；实际声明的外键和索引仍以副本枚举为准。用户本地的名称覆盖优先于辅助资料。

## 版本与故障解释

历史微信适配器标注为 4.x。结构识别按表名和字段进行，`recognized` 表示该源至少有一个匹配的签名；签名不证明全部分片、全部聊天或整个客户端版本都可读。不同功能还会核对其必需列。`user_version` 和 `application_id` 是 SQLite 文件里的整数，不能反推出微信/QQ 发行版本。`unknown_schema` 保留可用的结构清单；缺损或非 SQLite 文件返回 `SOURCE_INVALID`，缺少文件返回 `SOURCE_UNAVAILABLE`，存在日志边车等不适合不可变读取的状态返回 `SOURCE_NOT_PREPARED`。

源连接使用 SQLite 只读和 immutable 模式，禁用扩展、可信 schema 和写查询。状态数据库写在独立目录。相同源的连接及结构复用；源的文件身份、大小或纳秒时间戳变化会使其失效，新的读取将重新打开。准备好新副本后，请原子替换完整文件，或使用新文件名并原子替换原清单。后者同样适用于 Windows 上旧文件被占用的情况。服务在每次调用时检查清单。未配置清单的进程需要通过本地启动参数指定授权文件。首次诊断未要求全库检查时，`integrity: unchecked`；即使 `quick_check` 通过也只表示通过 SQLite 快速结构检查，不能证明数据采集的完整性。
