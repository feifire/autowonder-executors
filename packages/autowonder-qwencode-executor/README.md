# autowonder-qwencode-executor

使用 Qwen Code CLI 运行 AutoWonder Community Edition 派发的任务。

需要 Node.js 22+、`python3` 和已完成模型认证的 `qwen` CLI。平台执行器 ID 和 token 通过环境变量传入。

```bash
export AWCE_WS_URL=ws://127.0.0.1:7001/ws/executor
export AWCE_EXECUTOR_ID=10001
export AWCE_EXECUTOR_TOKEN="$AUTOWONDER_EXECUTOR_TOKEN"
autowonder-qwencode-executor
```

可选环境变量包括 `AWCE_AGENT_BIN`、`AWCE_AGENT_MODEL`、`AWCE_WORKSPACE_ROOT`、`AWCE_MAX_CONCURRENT`、`AWCE_AGENT_TIMEOUT_MS` 和 `AWCE_LOG_LEVEL`。

调度协议基于 [autowonder-claude-executor](https://github.com/kittimzhe/autowonder-claude-executor)，沿用 MIT 许可。
