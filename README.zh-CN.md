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
  - **主动一键触发**：面板顶部出现编辑提示条时点 **`通知 <默认Bot>`** 即可把变更摘要即时同步给 Bot；每条卡片自带 **`⚡ 交给 Agent`** 抽屉，明确区分 **核查进展（只读） / 转交或跟进 / 起草回复 / 自定义** 权限边界，默认选配置的默认 Bot 并提供一键 **`直发 <建议Bot>`**；选「转交/跟进」时默认勾选 **发送后自动移入「进行中」并记时间戳备注**（`HH:MM 已派 <bot> 跟进`）。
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
| `defaultBot` | *（自动检测）* | 变更同步与快捷委派的默认 Bot 名；留空优先选 `secretary`，否则取首个本机 Bot。 |
| `language` | `auto` | `auto`（跟随 Orca 语言）、`en` 或 `zh-CN`。 |
| `notifyOnUrgent` | `true` | 外部 Bot 新增 🔴 紧急待办时推送桌面通知。 |
| `pollIntervalSec` | `5` | 配合 `fs.watch` 的兜底轮询间隔（2–120 秒）。 |

---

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
