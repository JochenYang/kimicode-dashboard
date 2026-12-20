---
name: verify
description: 真实运行 kimicode-dashboard 验证一次改动：用临时 KIMI_CODE_HOME 夹具启动服务，走 API 与页面主路径，记录可重复的证据。改动涉及用户可见行为、/api 或扫描/聚合逻辑时使用。
---

按下面的步骤在全新 clone 里验证本次改动。只用临时夹具，不读取真实 `~/.kimi-code`。

## 1. 准备与启动

```bash
npm ci
export VERIFY_HOME="$(mktemp -d)"
mkdir -p "$VERIFY_HOME/sessions/wd_verify/session_01234567-89ab-cdef-0123-456789abcdef/agents/main"
```

往 `$VERIFY_HOME/sessions/wd_verify/session_01234567-89ab-cdef-0123-456789abcdef/agents/main/wire.jsonl` 写入夹具（每行一条 JSON）：

- 一条 `{"type":"usage.record","usageScope":"turn","time":<ms>,"model":"kimi-k2.6","usage":{"inputOther":100,"output":20,"inputCacheRead":50,"inputCacheCreation":10}}`；
- 一条 `usageScope":"session"` 的同格式记录（必须不计数）；
- 一条 `{"type":"context.append_message","message":{"role":"user","content":[{"type":"text","text":"VERIFY_SECRET_PROMPT"}]}}`（不得出现在任何响应）。

```bash
node src/server.js --no-open --home "$VERIFY_HOME" --port 3899 &
SERVER_PID=$!
trap 'kill $SERVER_PID 2>/dev/null' EXIT
```

轮询 `http://127.0.0.1:3899/api/health` 直到返回 `{"ok":true}`。

## 2. 走改动的真实路径

- 基础 smoke：`node .kimi-code/skills/verify/smoke.mjs`（验证 summary 只计 1 条 turn 记录、180 tokens、prompt 不泄露、无效 home 返回 400、delete 缺 `confirm:true` 返回 400）。
- 改动相关 API：`curl -s 'http://127.0.0.1:3899/api/summary?range=all'`、`/api/sessions`、`/api/config` 等，用 node 断言返回字段符合预期；涉及会话操作时在夹具里跑 archive/unarchive/delete 并检查文件移动与 `session_index.jsonl`。
- 改动相关 UI：浏览器打开 `http://127.0.0.1:3899/`，检查改动涉及的页面元素与中英文文案；优先写可重复脚本（Playwright），截图只作补充。

## 3. 至少一个应失败的用例

例如：无效 home 返回 400 `invalid_home`；缺少 `confirm: true` 的删除被拒；`usageScope: "session"` 不计数；非法 session/workspace id 返回 400。记录实际输出。

## 4. 报告

列出：执行命令与退出码、实际输出摘要、页面观察结果、未覆盖范围。检查本身不通过时停下来写清哪里失败，不要修改检查来通过。
