<p align="center">
  <img src="assets/cover.png" alt="Agent Todos for Orca" width="100%" />
</p>

<h1 align="center">Agent Todos · Orca 全局工作待办插件</h1>

<p align="center">
  <strong>与任意 Markdown <code>TODO.md</code> 实时双向同步的 Orca 侧栏与状态栏待办板——可视化编辑、留备注、按紧急度归类，并一键通知或委派给你的 Orca Bot。</strong>
</p>

<p align="center">
  <a href="README.md">English</a> · <a href="README.zh-CN.md">简体中文</a>
</p>

---

## 为什么做这个插件？

Orca Bot 定时巡视或 `Look around` 产出的待办，很容易淹没在单个 Bot 对话窗的折叠消息里，切去其他代码仓工作时完全感知不到。**Agent Todos** 给「你」和「你的 Bot 团队」提供了一块共享活待办板：

- **全工作区全局感知**：底部状态栏实时显示角标（例如 `紧急 2 · 进行中 1 · 普通 4`），自动与面板语言保持一致；已委派进入「进行中」的项不再占用红色紧急角标，点击即可拉起右侧待办面板。
- **纸面呼吸感、原位浮起与专注清零**：无多余边框的紧凑行默认首屏可扫读 6–8 条，完整支持 `**粗体**`、`` `代码` `` 与附件去重；点击任意条目**原位浮起展开**全文并支持**原位多行写备注**（`Enter` 保存、`Shift+Enter` 换行）；按 `F` 或点 **`✦ 专注清零`** 进入单卡决策模式（自动跳过已在「进行中」等待结果的条目）。
- **极速键盘流与自然语法速记**：顶部常驻按台账隔离的速记框（支持 `!紧急 @bot` 实时解析）；搜索时顶栏 5 个 Tab（`未完成 / 紧急 / 进行中 / 普通 / 已结项`）实时显示命中数并支持一键跳往已结项；支持全键盘 `J/K`、`Enter`、`A`、`I`、`X`、`P`、`C`、`/`、`F`、`Esc` 与底部 1 行上下文动作坞。
- **与 `TODO.md` 双向实时同步（日常编辑 0 Token）**：勾选完成、新建待办、移入进行中（自动按需维护标准 `## 🔵 进行中 / 跟进中` 分区）、升降优先级、填写 `📝 老板备注`，都会经过全字段往返校验 + 串行写锁 + 原子重命名即时落盘；当 Bot 在后台更新 `TODO.md` 时，`fs.watch` 毫秒级刷新面板与角标。
- **让 Agent 真正感知你的操作（被动 + 显式意图主动双通道）**：
  - **被动零成本**：Bot 下一轮巡视自动读取你勾选的 `[x]`、`## 🔵 进行中` 与 `📝 老板备注`。
  - **通知默认 Bot** 会合并同一待办的连续编辑，按状态发送增量摘要。仅在 25 条队列发生截断时允许按需重读文件，不派发任务、不改文件。每个 Bot 按本地自然日复用同一个同步会话，本地跨日或单会话发满 30 次后自动轮换新会话。
- **直接派发与续办（v0.6.0）**：`TODO.md` 记录个人承诺，Bot Inbox 跟踪执行和验收。「交给 Agent」优先选已验证的建议 Bot，其次选已验证的历史接收人，最后选默认 Bot。首次直派建议 Bot 默认「跟进处理」，已有任务或活跃会话默认只读「核查进展」。
  - 抽屉按需查询当前 Bot 最近 100 条未关闭任务，只按已保存的关联或唯一的消息、话题、MR、PR、Issue 链接匹配。可继续指定任务、续用上次会话或派发新子项。Home 仅供查看，状态未知或结果不全时可手动刷新。
  - 点击卡片上的「已交」标签可返回会话。派发记录只保存在插件本地，自动移入「进行中」会保留老板备注，也不会触发二次同步。
- **紧急待办智能弹窗提醒**：外部 Bot 写入新的 🔴 紧急项时自动推送系统桌面通知（1–2 条逐条提醒，单批 ≥3 条自动聚合为 1 条总览，可开关）。
- **原生深浅主题 & 零硬编码全配置**：自动跟随 Orca 深色/浅色主题与语言；TODO 路径、默认 Bot、轮询间隔均可在面板右上角 ⚙️ 直接配置，且切换设置不丢草稿。

---

## 效果预览

| 深色主题 | 浅色主题 |
| --- | --- |
| ![深色主题](assets/screenshot-dark.png) | ![浅色主题](assets/screenshot-light.png) |

---

## 安装方式

```bash
orca plugin install suqihui1102-a11x/orca-agent-todos
```

执行后 Orca 会展示本插件的权限清单（`trusted-worker`、`storage:own`、`settings:own`、`notifications:show`）及 `--approve <fingerprint>` 确认命令，确认后即刻生效。

---

## 配置项（全配置化，零路径硬编码）

可在 **Orca 设置 → 插件 → Agent Todos** 或面板右上角 **⚙️ 配置按钮** 中随时修改：

| 配置项 | 默认值 | 说明 |
| --- | --- | --- |
| `todoFilePath` | `~/orca/TODO.md` | 与 Bot 共享的 Markdown 台账路径，支持 `~` 展开；文件不存在时首次写入自动创建。 |
| `defaultBot` | *（自动检测）* | 变更同步与单条派发的兜底 Bot 名；留空优先选 `secretary`，否则取首个本机 Bot。 |
| `language` | `auto` | `auto`（跟随 Orca 语言）、`en` 或 `zh-CN`。 |
| `agentAccess` | `read-write` | 本机 MCP 工具权限，可选读写 `read-write`、只读 `read`、关闭 `off`。关闭后停止本机 HTTP 监听，健康检查也随之停用。 |
| `notifyOnUrgent` | `true` | 外部 Bot 新增 🔴 紧急待办时推送桌面通知。 |
| `pollIntervalSec` | `5` | 配合 `fs.watch` 的兜底轮询间隔（2–120 秒）。 |

---

## 在对话里管理待办（v0.7.0）

Orca 1.4.276 及以上版本可向本机启动的 Agent 提供内置的 `agent-todos` Streamable HTTP MCP 服务，无需额外安装。例如：“帮我的 agent-todos 记两个待办，把发布检查移到进行中。”

六个工具均以 `agent_todos_` 开头：`list`、`search`、`get`、`add`、`update`、`set_status`，只操作当前配置的台账。先列出或搜索获取 `ledgerId`，修改时带上最新的 `expectedRev`。同一次写入重试需沿用相同参数和 `requestId`（保留最近 50 次回执）。每次最多新增 20 条，自动与全文件及同批待办查重，已完成项不会自动重开。老板备注只读，Agent 写入不会进入手动同步队列。

`list` 和 `search` 都支持翻页。将返回的 `nextCursor` 作为下次调用的 `cursor`，保留原有筛选条件（如 `query`、`urls`、`sections`）和 `limit`（1–50，默认 20）。没有 `nextCursor` 时已到末页。

服务只监听 `http://127.0.0.1:47921/mcp`，校验 Host 并拒绝带 Origin 的请求。本机其他进程也可免令牌调用，可通过 `agentAccess` 限制访问。端口占用时面板提示警告，其他功能照常可用。

## 与你的 Orca Bot 协作（推荐写入 `SOUL.md`）

在你的巡视/小秘书 Bot 的 `SOUL.md` 或定时任务 Prompt 中加入：

```markdown
- 每次巡视后将可执行待办按来源链接去重，增量合并写入你配置的 `TODO.md`（例如 `~/orca/TODO.md`）。
- 绝不覆盖老板手工勾选的 `- [x]` 项，并尊重每条任务下的 `📝 老板备注：`。
- 需立即回复/拍板项放 `## 🔴 需立即回复 / 拍板`，其余待办放 `## 🟡 待办与建议委派`。
```

---

## 本地校验与压测

```bash
orca plugin types .
orca plugin validate .
orca plugin test .
orca plugin check .
```

## 开源协议

[MIT](LICENSE)
