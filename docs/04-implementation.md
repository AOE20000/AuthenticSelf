# 实现指南

本文给改代码的人看：各项能力落在哪里、怎么配置、怎么调用。能力本身怎么表现，见 [`01-architecture.md`](01-architecture.md)。

形态是 Pi 扩展。宿主直接加载 TypeScript，没有单独的构建步骤。

---

## 1. 怎样才算做成了

关掉扩展，对话质量应与原来一致。打开扩展后，模型应能在后续步骤里用上它第一步没有主动想起的事，并且说得出依据。

只证明「记忆被送进去了」不够。要看的是：本来会答错或答得很泛的问题，补上记忆之后答得具体，并且标明来源。

---

## 2. 钩子

| 钩子 | 作用 |
|---|---|
| `session_start` | 打开记忆库，做旧库迁移，校验审计链，必要时提醒 profile 名可能拼错，并按需启动只读查看页 |
| `context` | 唯一改「模型看见什么」的地方。计算占用、放入计划和锚点、套用剔除清单、压缩或折叠旧轮。会话存档不动 |
| `agent_before_settle` | 记忆旁路阻塞相：召回、裁决、注入，判断是否立计划，并在需要时请求续步 |
| `agent_start` / `agent_end` | 进入阻塞相；用户轮结束时切到非阻塞相，做沉淀和预取 |
| `message_end` | 记下下一轮召回要用的线索；用户发来新消息时重置本轮计数 |
| `turn_end` | 仅当 `AS_COMPACT=1` 时调用宿主压缩。默认关闭 |
| `session_shutdown` | 等待尚未完成的收尾，写出剩余审计，按需导出查看页快照，关闭数据库 |

Pi 的 `turn_start` / `turn_end` 按步骤触发，不是按用户轮触发。注入后续步会再开一圈循环，所以用户轮的边界是 `agent_start` / `agent_end`。

---

## 3. 模块

| 文件 | 职责 |
|---|---|
| [`store.ts`](../pi/src/store.ts) | SQLite 读写：记忆、世界树、索引、锚点、归档、审计、剔除、计划、信任、写权限 |
| [`index.ts`](../pi/src/index.ts) | 钩子接线、相位切换、组装命令和工具 |
| [`commands.ts`](../pi/src/commands.ts) | 人侧 `/as` 命令 |
| [`tools.ts`](../pi/src/tools.ts) | 主 AI 可见的 `AS-Memory` / `AS-Archive` |
| [`memory.ts`](../pi/src/memory.ts) | 阻塞相提示词与结果解析。召回、交涉、立计划、长记忆裁决都由这一相一次完成 |
| [`wrapup.ts`](../pi/src/wrapup.ts) | 非阻塞相：沉淀与预取 |
| [`maintain.ts`](../pi/src/maintain.ts) | 维护旁路 |
| [`phase.ts`](../pi/src/phase.ts) | 两相状态机 |
| [`inject.ts`](../pi/src/inject.ts) | 注入文本渲染、上下文去重、注入前脱敏 |
| [`turns.ts`](../pi/src/turns.ts) | 按轮切分、保护标记、折叠、按轮压缩 |
| [`compress.ts`](../pi/src/compress.ts) | 三档占用策略与摘要调用 |
| [`digest.ts`](../pi/src/digest.ts) / [`digest-view.ts`](../pi/src/digest-view.ts) | 写入时的转存判断；长记忆裁决已并进阻塞相。纪要视图仍在这里 |
| [`recover.ts`](../pi/src/recover.ts) | 「已移出、可找回」的统一提示和指针 |
| [`archive.ts`](../pi/src/archive.ts) | 时间下钻、备注检索、取回原文 |
| [`redact.ts`](../pi/src/redact.ts) | 发送视图遮蔽与密钥脱敏 |
| [`facet.ts`](../pi/src/facet.ts) | 事件时间解析 |
| [`salience.ts`](../pi/src/salience.ts) | 显著性评分 |
| [`intent.ts`](../pi/src/intent.ts) | 交涉解析；预约想起的时间与线索；大改申请的三项反思受理，以及口语标准化 |
| [`approve.ts`](../pi/src/approve.ts) | 审批者输入与裁定。只看主 AI 自己写下的反思，不看对话原文 |
| [`anchors.ts`](../pi/src/anchors.ts) | L0 常量与 L1/L2 渲染 |
| [`plan.ts`](../pi/src/plan.ts) | 计划解析与落库。是否立计划由记忆旁路（阻塞）判断，代码不再预筛 |
| [`profile.ts`](../pi/src/profile.ts) | profile 路径与只读列举 |
| [`pending.ts`](../pi/src/pending.ts) | 待审写入的统计与展示 |
| [`view.ts`](../pi/src/view.ts) | 只读的上下文组成查看页 |
| [`tools-helpers.ts`](../pi/src/tools-helpers.ts) | 工具与命令共用的少量文本 |

---

## 4. 主 AI 能用的工具

| 工具 | 类型 | 作用 |
|---|---|---|
| `AS-Memory()` | 触发 | 刚才想到的事情若还没被处理，可以再提一次。忘掉、修正、想起、关联由旁路根据思考处理。`AS_TOOL=0` 时不注册 |
| （思考里提出） | 写 | 声明要改身份或长期原则。主 AI 自己写清为什么现在改、不改会怎样、会导致什么。缺一项不受理。记忆旁路（阻塞）只标准化，不代写理由。批准并冷却后才生效 |
| `AS-Archive({ q?, key?, note? })` | 读 | `note` 按备注查找；`q` 查摘要；`key` 按时间下钻取原文。时间一律用本机时区。`key` 格式不对时直接说明，不退回列年份 |

---

## 5. 人侧命令

人侧只注册 `/as`。不带参数列出全部命令。英文旧名仍可作为子命令使用，例如 `/as memory`。

| 名称 | 命令 | 作用 |
|---|---|---|
| 上下文视图 | `/as 视图` | 查看上次压缩后主 AI 实际接收的上下文 |
| 旁路探测 | `/as 旁路 [文字]` | 测试记忆旁路（阻塞）可用性。只回报原文，不执行裁决 |
| 记忆列表 | `/as 记忆` | 列出记忆库前 20 条 |
| 审计链 | `/as 审计` | 查看最近审计，并校验整条链 |
| 凭据体检 | `/as 体检` | 只读检查库里是否还留有明文凭据 |
| 记忆套件 | `/as 套件 [名]` | 列出已有 profile，或核对某个名字对应的库 |
| 世界树 | `/as 世界树 [新建 <名>]` | 查看各棵树和挂载情况，或新建子树 |
| 树挂载 | `/as 挂载 ...` | 挂载或卸载子树 |
| 位置别名 | `/as 别名 ...` | 添加、列出或删除位置别名 |
| 索引标签 | `/as 索引 ...` | 管理线索 / 实体 / 时间索引，或审核维护旁路提交的实体提案 |
| 归档检索 | `/as 归档 [参数]` | 按时间下钻；非日期参数则按备注检索 |
| 会话备注 | `/as 备注 [文本]` | 给当前会话写备注，或不带参数列出备注 |
| 身份变更 | `/as 变更` | 列出待审的身份变更 |
|  | `/as 变更 批准 <id>` / `拒绝 <id>` / `撤销 <id>` | 批准、驳回或撤销 |
| 取消信任 | `/as 不信任` | 将当前会话设为不受信任 |
| 恢复信任 | `/as 信任` | 将当前会话恢复为受信任 |
| 待审写入 | `/as 写入 [来源]` | 列出待审写入 |
|  | `/as 写入 采纳 <id>` / `丢弃 <id>` | 采纳或丢弃一条 |
|  | `/as 写入 全部采纳 [来源]` / `全部丢弃 [来源]` | 按来源批量处理 |

---

## 6. 环境变量

| 变量 | 默认 | 作用 |
|---|---|---|
| `AS_ENABLED` | 关 | 设为 `1` 才启用 |
| `AS_DB` | `$PI_HOME/agent/authentic-self/memory.db` | 记忆库路径，设置后覆盖 profile 路径 |
| `AS_PROFILE` | 空 | 使用 `profiles/<名>/memory.db` |
| `AS_SEED` | 空 | 仅测试：库为空时写入种子数据 |
| `AS_TOOL` | 开 | `0` 时不注册 `AS-Memory` |
| `AS_BYPASS_API_KEY` | 沿用 `DEEPSEEK_API_KEY` | 旁路模型密钥 |
| `AS_BYPASS_BASE_URL` | `https://api.deepseek.com` | 旁路接口地址 |
| `AS_BYPASS_MODEL` | `deepseek-chat` | 旁路模型名 |
| `AS_REALTIME` | 开 | `0` 关闭阻塞相，本轮不注入 |
| `AS_MAX_ROUNDS` | `3` | 同一句回答里最多注入几轮 |
| `AS_PER_RECALL` | `2` | 每轮最多注入几条 |
| `AS_LINK_BUDGET` | `2` | 联想边一次最多带出几条 |
| `AS_LONG_BUDGET` | `1200` | 长条目按全文注入时的字符上限 |
| `AS_SLOT` | `supersede` | `keep` 时同一主标签允许多条共存 |
| `AS_SALIENCE` | 开 | `0` 时退回旧的批量降权 |
| `AS_COMPACT` | 关 | `1` 时才调用宿主压缩 |
| `AS_RESERVE` | `8192` | 输出预留 token |
| `AS_COMPACT_AT` / `AS_COMPACT_MIN` | `0.85` / `25000` | 开始压缩的占用比例和绝对下限 |
| `AS_FOLD_AT` / `AS_FOLD_KEEP` | `0.6` / `2` | 开始折叠的占用比例，以及保留最近几条工具结果 |
| `AS_TURN_BATCH` / `AS_KEEP_RECENT` | `10` / `2` | 按轮压缩的批大小，以及工作区保留轮数 |
| `AS_DUP` | `placeholder` | 重复轮换成占位，或直接拿掉 |
| `AS_MAINT_EVERY` / `_WINDOW` / `_MEMORY` | `10` / `10` / `20` | 维护间隔、回看轮数、回看记忆条数 |
| `AS_CHANGE_COOLDOWN_MIN` / `_TURNS` | `10` / `2` | 大改冷却的分钟数和轮次，两者都要满足 |
| `AS_PENDING_MAX` | `50` | 单会话待审写入上限 |
| `AS_CAPABILITY` | 开 | `0` 时临时关闭严格写权限检查 |
| `AS_SCRUB_BASE64` | 开 | `0` 时关闭 base64 / hex 脱敏 |
| `AS_VIEW` / `AS_VIEW_PORT` / `AS_VIEW_SNAPSHOT` | 关 / `4787` / 空 | 只读查看页 |
| `AS_DEBUG` / `AS_TRACE` | 关 | 调试输出 |

旁路超时默认在 12 到 20 秒之间，可用对应的 `AS_*_TIMEOUT` 调整。

常用常量：近似去重阈值 0.82，召回时显著性下限 0.15、信任下限 0.25，节选长度 240 字。

---

## 7. 数据放在哪

记忆、位置、主题、挂载、身份、计划、旧对话线索、信任状态和操作记录，都保存在本地数据库里。主要几类是：

- 记忆正文及其来源、时间、位置、是否仍有效
- 记忆之间的联系，以及一条记忆的多个相关主题
- 主题树、挂载关系和位置别名
- 线索、名称、时间这些查找标记
- 身份与待批准的修改
- 被收起轮次的位置、会话备注、当前计划
- 每轮留下的旧对话索引，以及尚未兑现的预约想起
- 会话是否允许直接写入，以及待确认的写入
- 操作记录

字段级结构以 [`store.ts`](../pi/src/store.ts) 为准。

---

## 8. 自测

```sh
cd pi
npm test
npm run typecheck
```

单测覆盖纯函数、存储层和钩子接线。真实模型对话仍需用 `pi --extension` 或用户扩展目录加载后验证。
