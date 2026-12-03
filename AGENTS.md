# 本地微信和 QQ MCP

使用 Node.js 24.x（24.16+）及内置 SQLite。公开 stdio 入口在 mcp/server.ts，构建产物为 build/mcp/server.cjs。改动后运行 npm test。测试与基准只使用合成夹具，诊断与 stderr 不记录正文、姓名、密钥和账号路径。

源数据库由本地操作者显式列入清单，以只读、不可变快照方式打开。写操作仅限产品目录、显式导出和隔离副本。保留 MCP 工具名、消息定位符、分页及输出覆盖语义。first_seen_at 是最早本地消息时间；群主和创建者分别处理。

独立发行、旧注册迁移和回退见 docs/portable.md。历史来源与许可必须保留。
