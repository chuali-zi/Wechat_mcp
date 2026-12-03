# 微信与 QQ MCP 便携发行

便携目录包含 WeChat MCP 2.0.2、Node.js 24.23.0 x64、SQLite、HEIC 和 sharp 依赖，支持 Windows x64 和使用 glibc 的 Linux x64。将整个目录解压至本机，可直接启动内置运行时。图片预览和文件读取都在本机完成。发行包中的 `LICENSE`、`runtime/LICENSE`、`licenses/`、`docs/licenses/` 和 `node_modules` 中的第三方许可应随包保留。项目源自 [hicccc77/WeFlow](https://github.com/hicccc77/WeFlow)。

## 启动

先按仓库 README 创建授权快照清单，再从便携包目录生成该机器的客户端配置。Windows PowerShell 使用第一条命令，Linux 使用第二条。移动便携目录后重新生成配置。

```powershell
.\wechat-mcp.cmd --manifest C:\Prepared\manifest.json --print-config
```

```sh
./wechat-mcp --manifest /path/to/prepared/manifest.json --print-config
```

按输出配置并重连客户端。使用同一路径加 `--check` 可以检查本地 stdio 连接。Linux 归档请使用 tar 保留执行权限。

## 从旧客户端配置迁移

迁移工具读取显式指定的单个客户端注册项，以给定的新清单生成独立注册片段，并沿用旧启动参数中的有效 IANA 时区。可用 `--timezone` 覆盖时区、`--state-dir` 指定新的产品数据目录。Claude JSON 使用 `mcpServers`，Codex TOML 使用 `mcp_servers`。旧账号配置、密钥文件和旧 SQLite 数据库各自保留在原位置。用户自行选择已准备的 SQLite 文件加入新清单。

```powershell
.\runtime\node.exe .\scripts\migrate-config.mjs --source C:\Local\old-client.toml --server weflow --manifest C:\Prepared\manifest.json --bundle . --out C:\Local\v2-registration
```

Linux 使用 `./runtime/node ./scripts/migrate-config.mjs`，并替换命令中的路径。默认预演只报告拟生成的文件名。检查后追加 `--apply`，在全新目录中生成 `client.toml` 或 `client.json` 以及校验回执。已有的输出目录会使操作失败。生成的片段只有 `wechat-mcp` 一个注册项，不含旧的环境变量、密钥或其他服务的设置。将该项添加到客户端，保留旧注册项。旧数据配置中的账号和根目录不能替代 2.0 清单中的单文件授权。

回退时在客户端移除添加的 `wechat-mcp` 注册项，切回原配置。以下命令校验并删除未编辑的生成片段及其回执；如目录有其他文件或片段已编辑，请自行保留或处理。

```powershell
.\runtime\node.exe .\scripts\migrate-config.mjs --rollback C:\Local\v2-registration
```

## 构建、验证与分发

在仓库根目录运行，构建机需要 npm、Node 24.16+（24.x）、curl 和 tar。Linux 上交叉组装 Windows 包另需 unzip。可用 `--target win32-x64` 或 `--target linux-x64` 显式指定目标；目标机的原生执行由对应 CI 作业验证。

```sh
npm ci
npm run build:mcp
npm run package:portable -- --out release/portable
node scripts/smoke-portable.mjs release/portable
```

打包器按 SHA-256 核对固定版本的官方 Node 归档，从中提取运行时与完整许可证，并按 lockfile 和目标平台安装生产依赖。已下载的同版本归档可以通过 `--node-archive FILE` 指定；npm 仍需要可用的包缓存或注册表。校验值对应 [Node.js 24.23.0 官方 SHA-256 清单](https://nodejs.org/dist/v24.23.0/SHASUMS256.txt)。输出目录须为新路径。发布时将整个目录打包。公开 v2 分支的运行时代码、测试或发行配置更新后，Portable MCP 工作流会在 Windows x64 和 Linux x64 分别构建、测试、打包。也支持针对 main 的 PR 和手动触发。登录 GitHub 后，在成功运行页面的 Artifacts 区选择 Windows 或 Linux 的包，下载后解开 ZIP 外层，再解开其中的便携包。构建产物保留 14 天。[v2 分支发行记录](https://github.com/chuali-zi/Wechat_mcp/actions/workflows/portable.yml?query=branch%3Acodex%2Fwechat-mcp-v2)

烟测在临时目录生成合成库，将子进程的 PATH 指向空目录，从便携入口生成客户端注册配置并通过真实 MCP stdio 查询表结构。在同一连接内更新清单，验证新增源可读以及移除后的权限撤销。随后通过分发的 MCP 查找会话、列出图片和文件、读取 JPEG 预览，并逐字节校验导出文件。烟测也验证包内 HEIC 和 sharp 组件可以加载。Windows 与 Linux 的 CI 作业分别执行同一烟测。
