# 实测与落地记录

这里保存「当时怎么验、看到了什么」。它用来核对某项能力当初是怎么确认的，不描述现在对外怎么讲这些能力。

- 现在已经做成什么：看 [`../../README.md`](../../README.md)
- 当前完成情况：只看 [`../08-completeness.md`](../08-completeness.md)

记录按主题分组。编号是写作顺序，不表示阅读顺序。

---

## 注入与召回

| 记录 | 内容 |
|---|---|
| [01](01-injection-loop.md) | 关掉扩展答得泛，打开后能引用先前约束 |
| [11](11-bypass-and-origin.md) | 记忆旁路与来源分层 |
| [18](18-long-entry-verdict.md) | 长条目注入前的全文 / 节选 / 摘要 / 跳过 |
| [27](27-plan-steps-and-context-dedup.md) | 计划步骤，以及注入前去掉已在上下文中的内容 |
| [37](37-injection-rescan.md) | 注入前再次扫描敏感信息 |
| [41](41-e2e-rescan-and-leak.md) | 二次扫描的真会话复验 |
| [50](50-inject-timeline-p-b.md) | 注入时标明旧值与时间区间 |

## 写入、状态与显著性

| 记录 | 内容 |
|---|---|
| [02](02-downstream-write.md) | 下行写入与跨会话保留 |
| [09](09-merge-supersede.md) | 合并与取代 |
| [19](19-doc-verdict-at-write.md) | 是否转存文档，改到写入时判断 |
| [20](20-phased-bypass.md) | 先读取判用，再开放沉淀 |
| [26](26-decay-and-link-filter.md) | 降权，以及抑制条目不参与联想 |
| [30](30-slot-supersede.md) | 同一主标签只保留现值 |
| [34](34-entry-fields.md) | 来源序号、结束时间、置信度、污点传播 |
| [46](46-salience-scoring.md) | 显著性绝对分模型 |

## 遗忘、压缩与归档

| 记录 | 内容 |
|---|---|
| [03](03-compaction-takeover.md) | 早期尝试接管宿主压缩 |
| [04](04-compaction-truth.md) | 宿主压缩对单步无效的原因，以及工具结果折叠 |
| [05](05-self-driven-digest.md) | 由旁路生成按轮纪要 |
| [06](06-turn-compression.md) | 按轮压缩与保护轮 |
| [07](07-human-vs-view.md) | 人看原文，主 AI 看发送视图 |
| [13](13-index-line-pointer.md) | 索引行与归档指针 |
| [14](14-note-and-r3.md) | 会话备注，以及按指针取回原文 |
| [22](22-r2-cue-summary.md) | 按线索取回情景摘要 |
| [25](25-plan-area.md) | 计划区初版 |
| [32](32-r5-wording-and-freeze.md) | 找不回时的措辞、待审上限、95% 冻结注入 |
| [35](35-three-thresholds.md) | 70% / 85% / 95% 三档策略 |
| [36](36-b10-a11-adjudication.md) | 归档线索检索的边界，以及宿主压缩默认关闭 |
| [39](39-protected-zone.md) | 不可移出区优先保留 |
| [43](43-recoverable-signal.md) | 移出后必须留下可找回的提示和指针 |
| [48](48-fold-toolcall-pairing.md) | 折叠时不得拆开工具调用配对 |

## 交涉、审批与隔离

| 记录 | 内容 |
|---|---|
| [12](12-memory-tool.md) | `memory` 工具 |
| [15](15-d2-revision.md) | 只读检索不算写入口 |
| [16](16-change-intent.md) | 身份变更声明与审批 |
| [17](17-link-unlink.md) | 关联与解除关联 |
| [21](21-phase-gate.md) | 阻塞相与非阻塞相的状态机 |
| [23](23-redaction.md) | 发送视图剔除 |
| [24](24-audit-chain.md) | HMAC 审计链 |
| [28](28-session-trust.md) | 会话信任与待审写入 |
| [31](31-memory-side-scrub.md) | 写入记忆库时脱敏 |
| [40](40-b5-capability-design.md) | 旁路写权限的设计 |
| [42](42-b5-capability-implementation.md) | 写权限落地 |
| [45](45-capability-multiturn-verify.md) | 写权限在多轮和工具调用中的复验 |
| [47](47-profile-orchestration.md) | 多 profile 的只读列举与误拼提醒 |

## 世界树与索引

| 记录 | 内容 |
|---|---|
| [10](10-tag-tree.md) | 早期标签树 |
| [38](38-indexing-design.md) | 线索 / 实体 / 时间索引的设计与落地 |
| [49](49-entry-tag-p-a.md) | 附加标签表 |
| [51](51-tree-mount-p-c.md) | 多树与挂载 |
| [note](note-auto-classification.md) | 自动归类与长短分流的出处差异 |

世界树后续几期如果只有代码和单测、没有单独成篇，以 [`../09-world-tree.md`](../09-world-tree.md) 和完成度页为准。

## 维护、查看与部署

| 记录 | 内容 |
|---|---|
| [08](08-maintenance-bypass.md) | 维护旁路第一版 |
| [29](29-e2e-2026-11-17.md) | 一次覆盖多条链路的真会话 |
| [33](33-context-viewer.md) | 上下文组成查看页 |
| [44](44-user-dir-deploy.md) | 部署到用户扩展目录 |
