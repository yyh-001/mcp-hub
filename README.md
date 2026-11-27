# DeskPort

把本机的 **bash 与文件系统** 做成标准 MCP 服务，并给它们配上 OAuth 2.1 授权、一个本地网页控制台，以及可选的公网隧道。

一个 `hub.js` 进程托管多个 MCP 服务，用网页面板启停、看日志和用量。所有服务只监听 `127.0.0.1`，要公网访问靠面板里的隧道转发。

## 包含什么

| 服务 | 端口 | 说明 |
|---|---|---|
| `simple-bash-fs` | 3334 | 本机 MCP：列目录、搜文件、读写编辑、删除、执行 bash。OAuth 2.1 + 配对码授权 |
| `dsh-superagent` | 3333 | Router–Worker 异步派单：把工单交给本地 `dsh --profile headless` 隔离执行，支持断点续跑 |

## 环境要求

- Node.js **≥ 22.5**（用到内置 `node:sqlite`，22.x 首次运行会打一次实验性警告）
- 可选：`cloudflared` 或 `ngrok`，只在开公网隧道时需要

## 快速开始

```bash
git clone https://github.com/yyh-001/DeskPort.git
cd DeskPort
npm install
```

复制示例配置，把 `path` 改成你自己的目录——服务只能在这些目录里读写：

```bash
cp servers/simple-bash-fs/config.example.json servers/simple-bash-fs/config.json
cp servers/dsh-superagent/workspaces.example.json servers/dsh-superagent/workspaces.json
```

启动：

```bash
npm start              # 面板 + 全部服务
npm run start:simple   # 只带 simple-bash-fs
```

Windows 下也可以双击 `start-deskport.bat`。

面板地址：<http://127.0.0.1:3300>

## 接入 MCP 客户端

每个服务的 MCP 地址是 `http://127.0.0.1:<端口>/mcp`，Streamable HTTP：

```json
{
  "mcpServers": {
    "local-pc": { "type": "http", "url": "http://127.0.0.1:3334/mcp" }
  }
}
```

`simple-bash-fs` 走 OAuth 2.1：客户端会自动发现 `/.well-known/oauth-protected-resource/mcp` 并跳到授权页，在面板里生成配对码填进去即可。

`simple-bash-fs` 的工具：`list_workspaces`、`list_files`、`search_files`、`read_file`、`read_files`、`write_file`、`write_files`、`edit_file`、`edit_files`、`delete_file`、`bash`。

## 公网访问

面板的隧道页可以拉 Cloudflare 命名隧道或 ngrok，把 `127.0.0.1:<端口>` 映射到公网。凭据只从 `data/tunnel-config.json` 读取，这个文件在 `.gitignore` 里，不会入库。

## 安全

- `data/` 里是 OAuth 令牌、配对记录、隧道凭据和运行日志，**已在 `.gitignore` 中排除**，不要提交
- `bash` 工具的权限等于你的用户权限；只想在工作区内操作就把 `restrictToWorkspaces` 设为 `true`
- 开公网隧道前先确认 OAuth 是开着的，否则等于把本机 shell 挂到公网

## 目录结构

```
hub.js                     面板 + 进程托管 + 隧道
ui/index.html              单页面板
servers/simple-bash-fs/    本机 bash + 文件 MCP
servers/dsh-superagent/    Router–Worker 派单 MCP
data/                      运行时数据（不入库）
```

## 许可

MIT
