# WeChat MCP 2.0.2

通过 MCP stdio 查询本机**明确授权、已准备好的 SQLite 副本**。微信和 QQ NT 读者运行在 Node.js 24 内，使用内置 SQLite。源文件只读。标签和笔记保存在产品自己的数据库，批量编辑仅作用于显式导出的隔离副本。

## 2.0.2 的图片与文件查询

- **找人发过的资料。** 可以问「上周项目群里，小陈发的文件中，哪些名字含‘报价’、后缀是 PDF？」。结果保留来源消息，可继续问「把第二份文件前后各三条发言给我」。
- **先看预览，再取原图。** 可以问「预览昨天私聊里那张图，告诉我有没有能确认的原图」。只有缩略图时会说明；拿到已确认的原图时可以逐字节导出。普通图片记录可能只标记了一个版本。
- **查文件正文。** 可以问「在刚才列出的 TXT、CSV 里找‘交付日期’，给我文件名、首处摘录和来源消息」。工具区分有命中、已查无命中和无法读取。图片预览、原件和文本都使用本地已授权的资源。

文件格式、准备资源的方法和各项限制见[图片与文件使用指南](docs/media.md)。实测条件和结果见[附件查询基准](docs/media-bench.md)。

## 2.0.1 的热加载

- **换一批聊天记录，接着查。** 把新准备的 SQLite 副本加入原清单，再次查找会话或读取消息即可使用新数据，当前客户端保持连接。也可以要求客户端「立即刷新数据源」，查看清单增删和变更的条目数，以及各个源当前是否可读。
- **更新群名，按新名称搜索。** 修改 QQ 的本地名称覆盖或提供新的群资料副本后，再次找群即可看到新名称。消息库保持原样时，服务会复用已有的消息统计。
- **翻页和导出有版本边界。** 清单仅调整条目顺序时可以继续翻页。更新了所读数据时，旧游标会提示重新查询。连续导出遇到中途变化会保留完成状态，便于辨认完整和部分导出。
- **修好配置，原连接恢复。** 清单丢失或格式损坏时，服务暂停源库读取。独立的本地笔记、标签和已导出的副本仍可用。修复原清单后再次查询即可。

## 启动

Windows x64 和 Linux x64（glibc）可构建内含 Node 和图像组件的便携包。解压到本机，按下文准备清单。安装、从旧版迁移、回退和打包命令见[便携发行说明](docs/portable.md)。

从本分支源码启动需要 Node.js 24.16 或更新的 24.x 版本。构建机使用 npm。以下命令中的路径为示例。

```sh
npm ci
npm run build:mcp
node build/mcp/server.cjs --manifest /path/to/prepared/sources.json --check
node build/mcp/server.cjs --manifest /path/to/prepared/sources.json --print-config
```

把最后一条命令输出的 `wechat-mcp` 注册项加入本机 MCP 客户端，然后重连。运行服务时省略 `--check` 和 `--print-config`。Windows 源码入口为 `wechat-mcp.cmd`，便携包里的同名入口会调用随包提供的 Node。直接启动空清单也可以握手、列工具和使用本地笔记；聊天工具需要相应数据源。`--check` 和 `--ensure` 启动短时 stdio 客户端，核对工具及所列平台的可读性；`--qq-check` 只检查 QQ。

## 授权清单

在本机创建 `sources.json`，每一项指定一个已经完整导出的、单文件可读的 SQLite。下列文件名和别名都是示例。相对路径从清单所在目录解析。需要用一致性导出产生独立副本，保留待处理 WAL 或 journal 的源需要重新准备。

```json
{
  "version": 1,
  "sources": [
    {"id":"contacts","platform":"wechat","account":"demo-owner","path":"contacts.sqlite"},
    {"id":"sessions","platform":"wechat","account":"demo-owner","path":"sessions.sqlite"},
    {"id":"messages-0","platform":"wechat","account":"demo-owner","path":"messages-0.sqlite"},
    {"id":"qq-messages","platform":"qq","account":"10001","path":"qq-messages.sqlite"}
  ]
}
```

- `--manifest FILE` 或 `WECHAT_MCP_MANIFEST` 选择清单。客户端在下次工具调用时检查这个清单。先将完整清单写入同目录的临时文件，再原子替换，可避免保存到一半就被读取。已列文件的版本变化会使相关缓存和旧游标失效。在 Windows 上，如果旧 SQLite 文件正在使用，可以给新副本换一个文件名，再把原清单指向新文件。每个源使用独立快照，跨文件的采集时间由操作者确认。
- `--account ID` 选择微信账号。含多个账号的清单应给每个微信条目都填 `account`。精确判断“本人”时，填写与本地表中发送者相符的账号标识。单账号省略时使用通用标识 `prepared`。QQ 支持一个消息源及其可选群、资料源；数字账号标识可保留既有 QQ 工具 ID。
- `--state-dir DIR` 或 `WECHAT_MCP_STATE_DIR` 选择独立的产品目录。默认 Windows 使用 `%LOCALAPPDATA%\wechat-mcp`，Unix 使用 `$XDG_STATE_HOME/wechat-mcp` 或 `~/.local/state/wechat-mcp`。
- `--export-dir DIR` 指定文本导出根目录，默认是产品目录的 `exports` 子目录。`output_dir` 可选该根目录或其子目录。短引用可用此根目录下实际导出的 `references.jsonl` 在重启后恢复。
- `--timezone IANA` 选择显示时区。输出时间范围为左闭右开；查询时先核对时区、覆盖范围、未解析内容和分页状态。

清单、数据库、媒体、密钥和导出正文应留在本机。运行时不需要微信、QQ、WeFlow、Python、登录态或密钥。诊断仅输出源别名、结构与状态。聊天和导出工具会按明确请求向当前 MCP 客户端提供原文。

## 工具

| 场景 | 工具和用法 |
| --- | --- |
| 版本和结构盘点 | `refresh_sources` 立即复核清单；`list_sources` 逐文件报告结构与可用性，可选 `verify_integrity: true` 检查数据页。`inspect_schema` 枚举表、列、索引和关系。`read_table_rows` 按指定列及精确匹配条件分页读取普通 rowid 表，返回十进制行号，BLOB 和大文本仅提供大小。参见 [SQLite 结构与证据](docs/sqlite-schema.md)。 |
| 微信阅读 | 从 `get_status`、`find_chats` 开始，再用 `get_group_members`、`get_chat_overview`、`read_messages`、`search_messages`、`get_message_context`。群的 `first_seen_at` 表示最早观察到的本地消息。 |
| 微信统计 | `get_chat_statistics` 在显式会话、时区和日期范围内统计收发、类型、发送者、文本字符、首末时间及年/月/日/小时/星期分布。一次最多 5 个会话和 100,000 条消息。 |
| 长文和导出 | `read_conversation` 生成短引用，`get_conversation_context` 回查。使用 `export_messages` 或 `export_conversation` 连续写入 JSONL、文本和带完成状态的 manifest。 |
| 图片和文件 | `list_attachments` 按会话、日期、发送人、类别、名称及后缀找资料。`get_media` 查看资源状态、图片预览或 UTF-8 正文；`get_attachment` 导出文件；`search_attachment_text` 在选定的文本附件中找关键词。 |
| QQ NT | `qq_get_status`、`qq_find_chats`、`qq_read_messages`、`qq_search_messages` 支持群和私聊、本地文本、范围/发送者/类型筛选及分页。混合 protobuf 元素会报告解析状态和遗漏。 |
| 笔记与隔离副本 | `write_note_set`、`write_note_list` 保存和查询标签、笔记。选定数据库、表、列和 rowid 后，用 `write_copy_export` 生成独立 SQLite，依次使用 `write_copy_read / preview / apply / rollback` 核对、预演、提交和撤销。见[参数与回滚示例](docs/local-writes.md)。 |

## 开发与验证

```sh
npm test
npm run bench
npm run bench:reload
npm run package:portable -- --out release/portable
node scripts/smoke-portable.mjs release/portable
```

测试只生成合成数据。基准报告含同轮旧版对照、首次调用、预热后的中位数/p90，以及复现命令。Windows 原生 CI 工作流可在 PR 或手动调度时运行。[热加载实测](docs/hot-reload-bench.md) · [扫描与查询基准](docs/benchmarks.md) · [能力迁移矩阵](docs/compatibility.md) · [Windows/Linux CI](.github/workflows/portable.yml)

## 来源与许可

本项目的 MCP 查询层、消息模型及解码逻辑源自 hicccc77/WeFlow 和本仓库既有实现。保留原作者署名、项目许可证及历史 SQLCipher 许可说明。2.0 的发布分支与历史版本保存在同一仓库。[WeFlow](https://github.com/hicccc77/WeFlow) · [项目许可证](LICENSE) · [SQLCipher 历史许可](docs/licenses/sqlcipher3.txt)
