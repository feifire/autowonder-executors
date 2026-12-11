# AutoWonder executors

四个包各有自己的 npm manifest、可执行命令和发布包。它们共用 AutoWonder Community Edition 的 WebSocket 调度和 HTTP 中转实现。

| npm 包和可执行命令 | 本机引擎 | 本次联调版本 |
| --- | --- | --- |
| [autowonder-codex-executor](packages/autowonder-codex-executor) | `codex` | 0.174.0 |
| [autowonder-pi-executor](packages/autowonder-pi-executor) | `pi` | 1.9.1 |
| [autowonder-qwencode-executor](packages/autowonder-qwencode-executor) | `qwen` | 0.29.9 |
| [autowonder-opencode-executor](packages/autowonder-opencode-executor) | `opencode` v2 | 2.5.1 |

## 构建与启动

执行器使用 Node.js 22+ 和 `python3`。安装并配置所用引擎的模型认证，让执行器进程能在 `PATH` 中找到对应的 CLI。

```bash
npm ci
npm run build
```

## 独立打包

```bash
mkdir -p dist
npm pack --workspaces --pack-destination dist

# 例如，只在目标机器安装 Codex executor
npm install -g ./dist/autowonder-codex-executor-0.1.0.tgz
autowonder-codex-executor
```

打出的每个包都包含运行所需的调度代码。安装后可以在任意目录运行同名命令，并使用相同的环境变量。

## 用本地包启动

在 AutoWonder 为每个进程创建执行器记录，取出对应的 ID 和 token。社区版可选 `QODER_CLI` 或 `QODER_CN_CLI`，实际引擎由本机启动的包决定。把下列命令里的平台地址、ID 和 token 替换为自己的值。四条命令都在前台运行，同时启动时请分别使用四个终端。

`npx` 从本地 `.tgz` 读取执行器包。首次运行时，如果缓存里没有运行依赖 `ws`，npm 会从已配置的 registry 下载它。

**Codex**

```bash
AWCE_WS_URL='<AUTOWONDER_WS_URL>' \
AWCE_EXECUTOR_ID='<EXECUTOR_ID>' AWCE_EXECUTOR_TOKEN='<EXECUTOR_TOKEN>' \
npx --yes --package=./dist/autowonder-codex-executor-0.1.0.tgz -- autowonder-codex-executor
```

**Pi**

```bash
AWCE_WS_URL='<AUTOWONDER_WS_URL>' \
AWCE_EXECUTOR_ID='<EXECUTOR_ID>' AWCE_EXECUTOR_TOKEN='<EXECUTOR_TOKEN>' \
npx --yes --package=./dist/autowonder-pi-executor-0.1.0.tgz -- autowonder-pi-executor
```

**Qwen Code**

```bash
AWCE_WS_URL='<AUTOWONDER_WS_URL>' \
AWCE_EXECUTOR_ID='<EXECUTOR_ID>' AWCE_EXECUTOR_TOKEN='<EXECUTOR_TOKEN>' \
npx --yes --package=./dist/autowonder-qwencode-executor-0.1.0.tgz -- autowonder-qwencode-executor
```

**OpenCode**

```bash
AWCE_WS_URL='<AUTOWONDER_WS_URL>' \
AWCE_EXECUTOR_ID='<EXECUTOR_ID>' AWCE_EXECUTOR_TOKEN='<EXECUTOR_TOKEN>' \
npx --yes --package=./dist/autowonder-opencode-executor-0.1.0.tgz -- autowonder-opencode-executor
```

WebSocket 地址以 `/ws/executor` 结尾，本机示例为 `ws://127.0.0.1:7001/ws/executor`。在各 CLI 的用户配置中设置模型提供方与认证。可以用 `AWCE_AGENT_MODEL` 选择模型，或用 `AWCE_AGENT_BIN` 指定 CLI 的绝对路径。

## 环境变量

| 环境变量 | 用途 |
| --- | --- |
| `AWCE_WS_URL` | 必填。以 `/ws/executor` 结尾的 `ws://` 或 `wss://` 地址 |
| `AWCE_EXECUTOR_ID`、`AWCE_EXECUTOR_TOKEN` | 必填。对应平台执行器记录的 ID 与 token |
| `AWCE_AGENT_BIN` | CLI 命令名或可执行文件路径，默认为各包对应的 CLI |
| `AWCE_AGENT_MODEL` | 模型 ID。省略时使用 CLI 的默认模型 |
| `AWCE_WORKSPACE_ROOT` | 任务与会话目录。默认 `~/.autowonder-executors/<引擎>/<执行器 ID>` |
| `AWCE_MAX_CONCURRENT` | 并发上限，默认 `1`，范围 `1–50` |
| `AWCE_AGENT_TIMEOUT_MS` | 单次引擎运行的超时，默认 `1800000` 毫秒 |
| `AWCE_LOG_LEVEL` | 日志级别，默认 `info`，也可用 `debug`、`warn`、`error` |

## 工单绑定技能

执行器读取任务包的 `skills.json`，优先使用包内技能文件。每次派发单独准备完整技能目录，保留 `SKILL.md` 和相邻的脚本、参考文件。技能未随包到达时，如果清单提供技能 ID 和 SHA-256，执行器使用该派发的 MCP 凭据下载并校验 ZIP 或 TAR.GZ。必需技能无法准备时，派发会返回失败。可选技能会记录进度并跳过。

| 引擎 | 技能发现入口 |
| --- | --- |
| Codex | 任务目录的 `.agents/skills` |
| Pi | 每个技能的 `--skill <SKILL.md>` |
| Qwen Code | 原生项目目录 `.qwen/skills`，进程结束后移除本次挂载 |
| OpenCode | 本次运行配置的 `skills` 目录 |

## 派发与恢复

执行器校验任务包大小、摘要和提供的 Ed25519 签名，通过每次派发专用的 MCP token 连接 AutoWonder。它上传交付物与检查点，并发送 V2 结果及交接提案。收到暂停指令后，它停止引擎并回传暂停检查点。

- Codex 用 `codex exec --json`，通过 `codex exec resume` 继续本地会话。
- Pi 用 `pi --print --mode json` 和内置 MCP，按需加载工具定义，并从本地会话创建分支来继续任务。
- Qwen Code 用 `qwen --output-format stream-json` 和 `--resume`，同一工单步骤共用项目会话目录并串行运行。MCP 配置仅在进程运行期间保存在权限为 `0600` 的临时文件中。
- OpenCode 用 `opencode run --standalone --format json`。恢复时用 `--session` 和 `--fork` 读取本地会话。同一工单步骤在稳定目录中串行执行，模型通过 `AWCE_AGENT_MODEL=provider/model` 或 OpenCode 的默认配置选择。

恢复时会读取平台检查点中可用的上下文。原生会话保存在本机，引擎找不到会话时会用该上下文开启新会话。检查点保存执行状态与摘要，完整 CLI 会话和工作目录文件仍保存在执行机。

Codex 使用 `workspace-write` 沙箱。平台关闭网络许可时，Pi 会禁用 Bash，Qwen Code 和 OpenCode 会禁用 shell 和网页工具。Pi 的文件工具继承执行器进程的系统权限。

`npm test` 使用本地 HTTP 和 WebSocket 模拟调度器，无需平台或模型凭据。协议代码基于 [autowonder-claude-executor](https://github.com/kittimzhe/autowonder-claude-executor) 的 `327fdb2`，沿用 MIT 许可。

引擎文档见 [Codex CLI](https://developers.openai.com/codex/cli/reference)、[Pi CLI](https://docs.pi.dev/latest/cli)、[Qwen Code Headless](https://qwenlm.github.io/qwen-code-docs/en/users/features/headless/) 和 [OpenCode CLI](https://opencode.ai/docs/cli/commands/)。
