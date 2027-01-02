# rivetmem-mcp

[English](./README.md) | **简体中文**

[![npm version](https://img.shields.io/npm/v/rivetmem-mcp.svg)](https://www.npmjs.com/package/rivetmem-mcp)
[![Node.js](https://img.shields.io/badge/node-%3E%3D24.19.0-brightgreen.svg)](https://nodejs.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

**面向 AI 编程 Agent 的轻量级本地双轨记忆 MCP Server 与 CLI 工具。**  
把项目规范、红线、架构决策、踩坑记录和任务交接检查点稳定沉淀在本地，跨长会话与全新窗口无损续接——支持**零静默覆盖**、**纯离线 SQLite FTS5 平滑降级**，以及**任意 OpenAI 兼容模型自选配置**。

---

## 核心特性

- **双轨 Markdown 源存储（`.memory/`）**：
  - `pinned/`：人工维护的硬约束规范（`spec.md`）、不可逾越红线（`redlines.md`）与交接检查点（`active-checkpoint.md`），防后台整理器篡改。
  - `entries/`：动态决策、踩坑、进度与约定，以带 YAML Frontmatter 的纯 Markdown 保存，可读、可 diff、可纳入 Git 管理。
- **混合召回（FTS5 + 向量 RRF + 可选 Rerank）**：
  - 基于 Node 内置 `node:sqlite` FTS5（BM25），精准命中代码符号、报错码与中文 2-gram。
  - 结合 `Float32Array` BLOB 余弦相似度与加权 RRF（倒数排名融合），兼顾词面精确与语义改写召回。
  - 可选候选精排（默认关闭，支持兼容 `/reranks` 端点）。
- **自选厂商、地址与模型**：
  - 支持**阿里云百炼 DashScope**、**OpenAI**、**Ollama 本地模型**，以及任意 **OpenAI 兼容网关**（`DeepSeek`、`SiliconFlow`、`OpenRouter`、私有部署等）。
  - 首次使用运行 `rivetmem setup`，可一键选择推荐模型搭配，也可自由填写 API 地址、Key 与自定义模型/维度（`64–4096`）。
- **离线优先与高可用熔断**：
  - 未配置 API Key 时自动降级为纯本地免费 FTS5 检索，不阻塞开发。
  - 持久化三态熔断器（`CLOSED` / `OPEN` / `HALF_OPEN`）在上游抖动或超时时自动短路降级。
  - 向量模型与维度硬锁（`EMBEDDING_CONFIG_MISMATCH`）防止不同维度向量混写污染索引。
- **安全与用量透明**：
  - 写入前自动运行密钥守卫，拦截 API Key、私钥头、JWT 与明文凭证赋值。
  - `logs/usage-YYYY-MM.jsonl` 按月记录 Token 与参考费用估算，**绝不写入 API Key 或查询原文**。

---

## 运行环境要求

- **Node.js `>= 24.19.0`**（内置 `node:sqlite`，需满足 `SQLite >= 3.53.2` 且启用 `FTS5`）

---

## 3 分钟快速上手

### 1. 运行首次交互式配置向导

选择推荐模型搭配、自定义你的 API 地址与模型，或选择纯本地离线零费用模式：

```bash
npx -p rivetmem-mcp rivetmem setup --lang zh
```

*（无交互快速启用纯本地离线模式：`npx -p rivetmem-mcp rivetmem setup --offline --lang zh`）*

向导默认**只**将非敏感配置写入 `~/.rivetmem/config.json`，不将 API Key 落盘；你可以按提示配置环境变量，或在向导中主动选择保存到本机用户目录 `~/.rivetmem/credentials.json`（绝不会写入项目 `.memory/` 或 Git）。

### 2. 安装到 Antigravity

先确保 Node.js `>= 24.19.0` 且 `rivetmem` 命令可用（如 `npm install -g rivetmem-mcp`），然后一条命令安装 Antigravity 插件（安装命令会校验当前 Node 版本，不满足时明确报错退出）：

```bash
rivetmem install --ide antigravity
```

该命令会检测并创建 `~/.gemini/config`，将插件复制到 `~/.gemini/config/plugins/rivetmem/`（含 `.antigravity-plugin/plugin.json`、`mcp_config.json`、`hooks.json`、`rules/AGENTS.md` 与 `skills/rivetmem-recall/SKILL.md`），以检测到的 Node 绝对路径写入 MCP 配置与安装副本的 `hooks.json`（仓库模板仍保留相对 `node` 写法），并把 `rivetmem` 条目**合并**进 `~/.gemini/config/mcp_config.json`：

- 保留 `rea` 等既有 MCP 条目及其他顶层配置；读取已有配置兼容 UTF-8 BOM；修改已有配置前自动生成 `mcp_config.json.bak.<本地时间戳>` 备份。
- 重复执行幂等；旧的指向 npm 全局副本的 `rivetmem` 条目会被指向已安装插件（运行时加载当前包 `dist`）的新条目替换。
- 命令结束会打印校验命令：运行 `agy plugin list` 确认 `rivetmem` 在列；重启或新开会话后应能列出 `mcp__rivetmem__*` 工具。

> 通过 `npx -p rivetmem-mcp` 临时运行安装命令也可用，但插件运行时会引用该次包缓存路径；缓存被清理或包位置变化后请重新执行 `rivetmem install --ide antigravity`。

> Stop 轻量捕获默认关闭。需要时在项目 `.memory/config.json` 或 `~/.rivetmem/config.json` 中设置 `{"hooks":{"stopCapture":true}}` 开启；捕获候选写入 `.memory/raw-inbox/pending-*.jsonl`，随后运行 `rivetmem organize --workspace <项目绝对路径>` 归并。

其他 MCP 客户端（**Claude Desktop**、**Cursor**、**Windsurf** 等）仍可手动粘贴：

```json
{
  "mcpServers": {
    "rivetmem": {
      "command": "npx",
      "args": ["-y", "rivetmem-mcp"]
    }
  }
}
```

### 3. 初始化项目记忆目录

```bash
npx -p rivetmem-mcp rivetmem init --workspace <项目绝对路径>
```

在项目 `.gitignore` 中添加运行时文件忽略规则：

```gitignore
.env
.memory/index/
.memory/logs/
.memory/raw-inbox/
*.sqlite
*.sqlite-wal
*.sqlite-shm
```

*（可选）* 将安装包内 `templates/AGENTS.md` 复制到项目根目录，让 Agent 在新窗口开工或上下文压缩后自动调用 `memory_bootstrap`。

---

## 推荐模型搭配与自定义模型指南

运行 `rivetmem setup` 时，你可以直接选择以下预设，或自由填写任意 OpenAI 兼容服务地址、API Key 环境变量、模型名与向量维度：

| 预设 | 适用场景 | Base URL | 后台整理（Organizer） | 向量召回（Embedding / 维度） | 候选精排（Rerank） |
| --- | --- | --- | --- | --- | --- |
| **推荐搭配 A（DashScope 百炼）** | 中文 + 代码性价比首选 | `https://dashscope.aliyuncs.com/compatible-mode/v1` | `deepseek-v4.1-flash-1214`（备选 `qwen3.8-flash`） | `qwen3.7-text-embedding-flash`（`1024`） | `qwen3.7-text-rerank`（默认关） |
| **推荐搭配 B（OpenAI）** | 海外通用开箱即用 | `https://api.openai.com/v1` | `gpt-4o-mini` | `text-embedding-3-small`（`1536`） | 默认关 |
| **推荐搭配 C（Ollama 本地）** | 纯内网 / 隐私本地部署 | `http://127.0.0.1:11434/v1` | `qwen2.5:7b` | `nomic-embed-text`（`768`） | 默认关 |
| **完全自定义（Custom）** | DeepSeek、SiliconFlow、OpenRouter、私有网关 | 任意 OpenAI 兼容 URL | 任意 Chat 模型 | 任意 Embedding 模型（`64–4096`） | 可选开启 |
| **纯本地离线（Offline FTS5）** | 零 API Key、零费用 | 无需 | 关闭 | 关闭 | 关闭 |

### 配置覆盖优先级

从高到低依次覆盖：

1. 环境变量（`RIVETMEM_API_KEY`、`RIVETMEM_BASE_URL`、`RIVETMEM_RERANK_URL`；同时向后兼容 `DASHSCOPE_*`）
2. 项目级覆盖：`<workspace>/.memory/config.json`
3. 显式配置文件：`RIVETMEM_CONFIG_PATH`（兼容 `MEMORY_CONFIG_PATH`）
4. 全局向导配置：`~/.rivetmem/config.json`（环境变量未设时可选读取 `~/.rivetmem/credentials.json`）
5. 内置默认配置：`config.default.json`

> **非百炼端点说明**：对于 OpenAI、Ollama 与自定义预设，`provider.sendEnableThinking` 默认为 `false`，不会向请求体发送 DashScope 专有字段 `enable_thinking`，避免触发 `400 Unknown parameter`。

---

## 7 个 MCP 工具速查

所有工具的 `workspace`（项目根目录绝对路径）均为必填参数。

| 工具名 | 作用 |
| --- | --- |
| `memory_bootstrap` | 开工 / 上下文压缩后恢复：加载 `pinned/` 文件、近期活跃条目，并在末尾附带 `tailReminders` |
| `memory_search` | 混合检索（`FTS5` + 可选向量 `RRF` + 可选 `Rerank`），支持 Token 预算截断 |
| `memory_get` | 按 ID 展开最多 10 条记忆的 Markdown 全文与溯源元数据 |
| `memory_record` | Fast-Ack 写入动态记忆（`decision` / `gotcha` / `progress` / `convention`），经密钥守卫后立即建索引并在在线时异步整理 |
| `memory_checkpoint` | 更新交接检查点 `.memory/pinned/active-checkpoint.md`，方便新窗口无缝续接 |
| `memory_supersede` | 显式建立新旧决策替代链，保留旧决策历史正文并标记 `superseded` |
| `memory_status` | 健康诊断：Node/SQLite 版本、条目计数、向量模型/维度锁、熔断器状态与日/月用量汇总 |

---

## CLI 子命令

```text
rivetmem setup [--lang zh|en] [--offline] [--config-path <file>]
rivetmem init --workspace <dir>
rivetmem rebuild --workspace <dir>
rivetmem reindex --workspace <dir> (--dry-run | --force)
rivetmem organize --workspace <dir> [--limit N]
rivetmem reconcile --workspace <dir> [--dry-run]
rivetmem usage --workspace <dir>
rivetmem doctor --workspace <dir>
rivetmem search <query> --workspace <dir> [--include-superseded]
rivetmem hook-session-start
rivetmem hook antigravity <session-start|pre-invocation|stop>
rivetmem install --ide antigravity
```

---

## 架构总览

```mermaid
flowchart TD
  Client["AI 编程 Agent (MCP Client)"] --> MCP["rivetmem-mcp (Stdio Server)"]
  MCP --> Guard["密钥守卫与路径边界检查"]
  Guard --> Pinned["pinned/ (规范、红线、检查点)"]
  Guard --> Entries["entries/ (Markdown + Frontmatter)"]
  Entries --> SQLite["SQLite FTS5 + Float32Array 向量"]
  MCP --> Hybrid["加权 RRF 混合检索 + 预算截断"]
  SQLite --> Hybrid
  MCP --> CB["三态持久化熔断器"]
  CB --> Provider["OpenAI 兼容服务商 (可选)"]
  Provider --> Ledger["logs/usage-YYYY-MM.jsonl (无密钥/无查询正文)"]
```

---

## 安全与隐私设计

- **项目仓库零明文密钥**：`secret-guard` 在落盘前拦截 `sk-...`、私钥头、JWT 及敏感字段赋值。
- **零查询正文日志**：`usage-YYYY-MM.jsonl` 仅记录时间、服务/操作名、模型 ID、耗时、Token 数与估算费用。
- **硬约束文件写保护**：自动整理（`organizer` / `reconcile`）永不覆盖 `spec.md` 与 `redlines.md`。
- **断网 / 未配 Key 平滑降级**：自动回退纯本地 SQLite FTS5，并在返回 `meta.degraded: true` 中如实告知 Agent。

---

## 本地开发

```bash
git clone https://github.com/27painter/rivetmem-mcp.git
cd rivetmem-mcp
npm install
npm test
npm run check:secrets
```

## 开源协议

[MIT](./LICENSE) © 2027 27painter
