# 2.0 能力迁移矩阵

审计基线为 main 的 `15bfa98c113ec5dfd881420c350da4d90d48346d`。旧服务以 TS 注册 14 个微信、4 个 QQ 工具；Python 还提供了用于早期桌面集成的内部方法。2.0 保留这 18 个公开工具名称、微信与 QQ 的结果封装和版本 1 定位符编码，新增 4 个盘点/读取/统计工具和 7 个产品写工具。2.0.1 增加立即刷新数据源的工具，共 30 个。[基线 MCP](https://github.com/chuali-zi/Wechat_mcp/tree/15bfa98c113ec5dfd881420c350da4d90d48346d/mcp) · [基线数据层](https://github.com/chuali-zi/Wechat_mcp/tree/15bfa98c113ec5dfd881420c350da4d90d48346d/python)

| 旧能力 | 2.0 路径 | 边界 |
| --- | --- | --- |
| 账号状态、配置、打开/关闭、快照版本 | 单文件清单、`get_status`、`qq_get_status`、`list_sources` | 按显式路径只读打开。2.0.1 可在同一 stdio 连接上切换已准备副本并重载清单。跨库一致性取决于操作者如何准备文件；缺失或未知结构有单独状态。 |
| 联系人、群主、创建证据、成员和昵称 | `find_chats`、`get_group_members`；需要其他原始资料字段时用 `read_table_rows` | 仅基于本地结构、已存在的群成员表与可解析昵称。最早发言与群主身份不能单独证明建群时间或创建者。 |
| 会话、消息流和定位、前后文、引用、全文字面搜索 | `read_messages`、`search_messages`、`get_message_context`；清洗显示和短引用走 conversation 系列 | 按源版本缓存，跨分库保留 64 位标识。相同源/账号标识有助于复用已有 ID；仅靠旧路径定位的本地 ID 和内存游标应重新生成。 |
| 消息数、日期、类型、按会话/群/年聚合 | `get_chat_overview`、`get_chat_statistics`；原始列可另行分页核对 | 新统计需要显式会话和时间范围。超出资源预算要缩小范围重查。 |
| 表清单、元数据、列、索引、关联、库检查 | `inspect_schema`、`list_sources` 和 `read_table_rows` | 支持未知结构的盘点，以及普通 rowid 表上的固定查询。内部 Python RPC 和任意 SQL 接口退出产品。 |
| 明文阅读、技术字段、长文整段导出、重启恢复引用 | `read_conversation`、`get_conversation_context`、`export_conversation`、`export_messages` | 每次导出独立建目录。导出根可在本地启动时授权；失败、取消和不完整来源可从 manifest/coverage 判断。 |
| 图片、文件、本地路径、预览和图片块 | 同名附件/媒体工具与 prepared_asset 库。2.0.2 增加选定 UTF-8 文件的正文检索工具 `search_attachment_text` | 原有清单、三列资源表及 ID 可继续使用。2.0.2 显式请求 HEIC 原图时返回 HEIC 字节，JPEG 阅读版使用 preview。旧 DAT、WXGF 容器需要预先准备。见[附件指南](media.md)。 |
| QQ 文本、群与联系人资料、覆盖名、筛选分页 | 四个 `qq_*` 工具，按列签名识别 QQ NT 表与可选资料库 | QQ 本人标识依赖账号配置。语音、图片内容、完整成员名单、引用和未知元素保持明确的未解析状态。 |
| 账号/目录发现、进程、密钥、SQLCipher、监视 live/WAL、旧 profile 与应用锁 | 从操作者准备的自包含 SQLite 开始 | 在线库准备、获取密钥、进程访问和自动发送均不属于本版入口。旧加密库或受锁配置不能直接作为输入。 |
| 应用启动器、客户端注册、默认路径 | 独立 stdio、`wechat-mcp.cmd`、产品目录和独立发行包 | 旧 JSON/TOML 客户端注册可显式预演并旁路迁移。新片段不覆盖旧文件，提供校验回退；旧源配置和密钥留在原处。 |
| 旧内部 raw 数据库导出、头像/表情原生组件、云报告 | 消息导出、附件导出、单列选择性副本和本地统计 | 隔离副本只包含被选中的文本单元格。整库解密/克隆、在线服务和旧 GUI 私有调用未移植。 |

## 需要官方授权的后续能力

- 企业微信应用向可见范围内的成员发送应用消息，需要组织批准的应用及接口权限。后续若接入，应单独配置发送身份、接收范围及用户确认。[企业微信「发送应用消息」](https://developer.work.weixin.qq.com/document/path/90236)
- 企业微信客户联系场景的在线标签变更，应评估「编辑客户企业标签」接口，使用企业授权的客户联系权限。2.0 的标签只保存在本机。[企业微信「编辑客户企业标签」](https://developer.work.weixin.qq.com/document/path/92118)

这两个候选适用于企业微信授权场景。个人微信已发送消息和在线原库的编辑没有在本项目中验证过可用的官方入口。

## 证据范围

源代码证明读取器曾尝试哪些表和字段；合成 DDL 与测试证明本版本在这些输入上的行为。微信/QQ 客户端发版号和 SQLite 的 `user_version` 没有经过实机对应验证。可复现实验及输入结构见 [SQLite 盘点](sqlite-schema.md) 和[合成基准](benchmarks.md)。
