# autowonder-opencode-executor

使用 OpenCode v2 CLI 运行 AutoWonder Community Edition 派发的任务。

运行需要 Node.js 22+、`python3` 和已配置模型提供方的 OpenCode v2。可通过 `npm install -g @opencode/cli` 安装引擎。已验证 OpenCode 2.5.1。

```bash
export AWCE_WS_URL=ws://127.0.0.1:7001/ws/executor
export AWCE_EXECUTOR_ID=10004
export AWCE_EXECUTOR_TOKEN="$AUTOWONDER_EXECUTOR_TOKEN"
# 可选。省略时使用 OpenCode 的默认模型
export AWCE_AGENT_MODEL=provider/model
autowonder-opencode-executor
```

可用 `AWCE_AGENT_BIN` 指定 OpenCode 的可执行文件路径。其他可选变量包括 `AWCE_WORKSPACE_ROOT`、`AWCE_MAX_CONCURRENT`、`AWCE_AGENT_TIMEOUT_MS` 和 `AWCE_LOG_LEVEL`。

执行器为每次调用启动独立的 OpenCode 服务，用派发 token 访问 AutoWonder MCP。同一工单步骤共用本机会话目录，恢复时从已有会话创建分支。

调度协议基于 [autowonder-claude-executor](https://github.com/kittimzhe/autowonder-claude-executor)，沿用 MIT 许可。
