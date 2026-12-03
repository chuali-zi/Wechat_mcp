# 本地标签、笔记与隔离副本

命令行 `--state-dir` 优先于环境变量 `WECHAT_MCP_STATE_DIR`。两者均未设置时，Windows 默认使用 `%LOCALAPPDATA%\wechat-mcp`（变量为空时使用用户主目录下的 `wechat-mcp`），其他平台默认使用 `$XDG_STATE_HOME/wechat-mcp` 或 `~/.local/state/wechat-mcp`。当首次调用写工具时，服务在其中建立私有的 `writes-v2` 子目录。请选择支持 SQLite 文件锁和原子重命名的本机文件系统，Windows 可选用户专属的 NTFS 目录。服务会检查私有子目录与清单及清单内各源文件的位置，拒绝符号链接、已有文件的硬链接和其他应用的数据库。Unix 上子目录须由运行服务的用户所有，权限为 0700 或更严。SQLite 副本、备份与笔记保存明文；Windows 隐私边界取决于用户目录 ACL。

## 笔记和标签

`write_note_set` 接收 `record_id`、`note` 和 `tags`，在同一个事务内替换该记录的笔记和全部标签。将笔记设为空字符串、标签设为空数组可以删除这一条。记录引用由调用方保存，可以使用消息 ID。标签数量上限 32，每个标签上限 128 UTF-8 字节。笔记文本上限 64 KiB。数据保存在 `writes-v2/annotations/notes.sqlite`。

`write_note_list` 可按 `record_id` 和 `tag` 精确筛选，并支持 `offset` 和 `limit`。每页默认 25 条，最多 100 条，响应给出 `has_more`。

## 导出、预演、编辑和撤销

以下参数仅演示合成数据。先调用 `inspect_schema` 并传入 `{"source_id":"fixture"}` 核对表和列，再调用 `read_table_rows` 并传入 `{"source_id":"fixture","table":"messages","columns":["body"],"limit":2}`。选取响应中的 SQLite rowid（有符号 64 位整数的十进制字符串）。行号和本地消息业务 ID 的关系取决于源表定义。

1. 调用 `write_copy_export` 并传入 `{"source_id":"fixture","table":"messages","column":"body","rowids":["1","2"]}`。服务从明确配置的数据源读取选定的单元格，创建一份独立 SQLite 文件，返回 `copy_id` 和相对于状态目录的 `relative_file`。
2. 调用 `write_copy_read` 并传入 `copy_id` 核对内容，可加 `offset`、`limit`。每个副本使用固定的 `records(source_rowid INTEGER PRIMARY KEY, text TEXT)` 表，`copy_meta` 记录源别名、源表、源列和当前修订号。副本不包含原库中的其他列、触发器、索引或视图。
3. 调用 `write_copy_preview` 并传入 `{"copy_id":"<copy_id>","edits":[{"rowid":"1","text":"修订后的合成文本"}]}`。检查返回的 `previous` 和 `text`。服务只在内存中保存预演。每个预演 5 分钟有效，同一进程最多保留最近 16 个。重启后需重新预演。
4. 调用 `write_copy_apply` 并传入 `copy_id` 和 `plan_id`。服务先生成完整的编辑前 SQLite 备份，再在一个 `BEGIN IMMEDIATE` 事务中校验副本版本及每行旧值并执行修改。备份写入后先刷盘，再提交修订与校验和；POSIX 同步目录项，Windows 使用文件刷新。任一行发生冲突会回滚整批。成功响应包含 `backup_id` 和 `relative_backup`。
5. 调用 `write_copy_rollback` 并传入 `copy_id` 和 `backup_id`。服务校验备份 SHA-256、归属、当前修订和备份顺序，在事务内恢复所有导出的单元格。可以从最新应用的编辑开始逐批向前撤销。回滚后修订号继续递增。重启后仍可使用 `write_copy_read` 返回的 `latest_backup_id` 撤销。备份文件保留在本机。进程在提交前中断或 SQLite 报告 I/O 故障时，可能留下一份未被引用的备份；撤销工具仅接受当前副本记录的备份。

一次导出可选一张常规 rowid 表中的一个普通列，包含 1–1000 个去重的 rowid；所选值均须为 SQLite TEXT，每个不超过 64 KiB，导出总量不超过 8 MiB。视图、虚拟表、系统表、生成列、WITHOUT ROWID 表、NULL 和二进制字段不在此投影格式内。预演可替换 1–100 个已有单元格，所有新文本合计不超过 1 MiB。源 SQLite 始终由只读的清单连接打开。诊断错误仅提供固定的代码和说明。笔记读取、预演、读取副本属于显式的内容读取操作，响应本身包含相应文本。
