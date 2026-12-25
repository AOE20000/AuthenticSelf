/**
 * 人侧 `/as` 命令注册（可观测、归档备注、大改审批、信任与积压、profile、世界树、索引 facet）。
 *
 * 所有写操作严格经由传入的 `StoreScope`（守住 `02` B5）。
 */

import { existsSync } from 'node:fs'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { TIME_KEY_HELP, grainOf, localStamp, readExcerpt, renderArchiveView, renderNoteSearch } from './archive'
import { countByOrigin, filterByOrigin, formatOriginBreakdown, formatPendingLine } from './pending'
import { defaultDbPath, listProfiles, normalizeProfileName, profileDbPath } from './profile'
import { scrubSecrets } from './redact'
import type { Store, StoreScope } from './store'

export interface CommandsDeps {
  store: Store
  asTrust: StoreScope<'trust.write'>
  asAnchor: StoreScope<'anchor.write'>
  asAudit: StoreScope<'audit.write'>
  asTree: StoreScope<'tree.write'>
  asRelation: StoreScope<'relation.write'>
  pendingMax: number
  sessionFileOf: (ctx: unknown) => string
  sessionKey: (file: string) => string
  notify: (ctx: unknown, message: string, level?: 'info' | 'warn' | 'error') => void
  state: {
    lastView: string[]
    lastViewAt: number
  }
  /** 直接问记忆旁路（阻塞）。只取回原文，不执行裁决。 */
  askBypass: (text: string) => Promise<{ ok: boolean; reply?: string; ms: number; reason?: string }>
  /** 立刻跑一次维护旁路，并执行它的裁决。 */
  runMaintenance: (ctx: unknown) => Promise<{
    ok: boolean
    ms: number
    reason?: string
    marked?: number
    remembered?: number
    tagged?: number
    related?: number
    placed?: number
    faceted?: number
  }>
}

const HELP = [
  'AuthenticSelf',
  '',
  '【查看】',
  '上下文视图：/as 视图 — 查看上次压缩后主 AI 实际接收的上下文',
  '记忆列表：/as 记忆 [全部] — 列出当前有效记忆全文；加「全部」才含已取代、已合并的条目',
  '归档检索：/as 归档 [时间或备注] — 按时间或备注检索旧对话',
  '会话备注：/as 备注 [文字] — 添加或列出当前会话备注',
  '审计链：/as 审计 — 查看操作记录并校验完整性',
  '旁路探测：/as 旁路 [文字] — 测试记忆旁路（阻塞）可用性，不执行裁决',
  '维护整理：/as 维护 — 强制跑一次维护旁路，整理记忆和世界树',
  '',
  '【身份变更】',
  '身份变更：/as 变更 — 列出待审批的身份修改',
  '批准变更：/as 变更 批准 <id> — 批准身份修改',
  '拒绝变更：/as 变更 拒绝 <id> — 拒绝身份修改',
  '撤销变更：/as 变更 撤销 <id> — 撤销已批准的身份修改',
  '',
  '【写入】',
  '待审写入：/as 写入 [来源] — 列出待确认写入',
  '采纳写入：/as 写入 采纳 <id> — 采纳一条待确认写入',
  '丢弃写入：/as 写入 丢弃 <id> — 丢弃一条待确认写入',
  '全部采纳：/as 写入 全部采纳 [来源] — 批量采纳待确认写入',
  '全部丢弃：/as 写入 全部丢弃 [来源] — 批量丢弃待确认写入',
  '取消信任：/as 不信任 — 将当前会话设为不直接写入记忆',
  '恢复信任：/as 信任 — 将当前会话恢复为直接写入记忆',
  '',
  '【位置】',
  '世界树：/as 世界树 [新建 名] — 查看主题树，或新建主题树',
  '树挂载：/as 挂载 — 列出当前挂载',
  '接入挂载：/as 挂载 接入 <父路径> <树> [只读] — 将主题树挂到指定位置',
  '卸下挂载：/as 挂载 卸下 <树> — 卸载主题树',
  '位置别名：/as 别名 — 列出位置别名',
  '添加别名：/as 别名 添加 <别名> <路径> — 添加位置别名',
  '删除别名：/as 别名 删除 <别名> — 删除位置别名',
  '索引标签：/as 索引 — 列出索引标签',
  '待审索引：/as 索引 待审 — 列出待审实体提案',
  '添加索引：/as 索引 添加 <条目> <线索|实体> <值> — 添加索引标签',
  '批准索引：/as 索引 批准 <id> — 批准实体提案',
  '驳回索引：/as 索引 驳回 <id> — 驳回实体提案',
  '',
  '【其他】',
  '记忆套件：/as 套件 [名] — 列出记忆套件，或核对指定套件',
  '凭据体检：/as 体检 — 只读检查记忆库是否残留明文凭据',
].join('\n')

function splitHead(args: string): { head: string; rest: string } {
  const trimmed = args.trim()
  if (trimmed === '') return { head: '', rest: '' }
  const space = trimmed.search(/\s/u)
  if (space < 0) return { head: trimmed.toLowerCase(), rest: '' }
  return { head: trimmed.slice(0, space).toLowerCase(), rest: trimmed.slice(space).trim() }
}

function aliasOf(head: string): string {
  const aliases: Record<string, string> = {
    视图: 'view',
    上下文视图: 'view',
    view: 'view',
    'as-view': 'view',
    记忆: 'memory',
    记忆列表: 'memory',
    memory: 'memory',
    'as-memory': 'memory',
    归档: 'archive',
    归档检索: 'archive',
    archive: 'archive',
    'as-archive': 'archive',
    备注: 'note',
    会话备注: 'note',
    note: 'note',
    'as-note': 'note',
    审计: 'audit',
    审计链: 'audit',
    audit: 'audit',
    'as-audit': 'audit',
    旁路: 'bypass',
    旁路探测: 'bypass',
    bypass: 'bypass',
    'as-bypass': 'bypass',
    变更: 'change',
    身份变更: 'change',
    身份修改: 'change',
    change: 'change',
    pending: 'change',
    'as-pending': 'change',
    批准: 'approve',
    approve: 'approve',
    'as-approve': 'approve',
    拒绝: 'reject',
    驳回: 'reject',
    reject: 'reject',
    'as-reject': 'reject',
    撤销: 'revoke',
    revoke: 'revoke',
    'as-revoke': 'revoke',
    写入: 'writes',
    待审写入: 'writes',
    writes: 'writes',
    'as-writes': 'writes',
    采纳: 'adopt',
    adopt: 'adopt',
    'as-adopt': 'adopt',
    丢弃: 'dismiss',
    dismiss: 'dismiss',
    'as-dismiss': 'dismiss',
    全部采纳: 'adopt-all',
    'adopt-all': 'adopt-all',
    'as-adopt-all': 'adopt-all',
    全部丢弃: 'dismiss-all',
    'dismiss-all': 'dismiss-all',
    'as-dismiss-all': 'dismiss-all',
    不信任: 'untrust',
    取消信任: 'untrust',
    untrust: 'untrust',
    'as-untrust': 'untrust',
    信任: 'trust',
    恢复信任: 'trust',
    trust: 'trust',
    'as-trust': 'trust',
    世界树: 'tree',
    树: 'tree',
    tree: 'tree',
    'as-tree': 'tree',
    挂载: 'mount',
    树挂载: 'mount',
    mount: 'mount',
    'as-mount': 'mount',
    别名: 'alias',
    位置别名: 'alias',
    alias: 'alias',
    'as-alias': 'alias',
    索引: 'facet',
    索引标签: 'facet',
    facet: 'facet',
    'as-facet': 'facet',
    套件: 'profile',
    记忆套件: 'profile',
    profile: 'profile',
    'as-profile': 'profile',
    体检: 'scrub',
    凭据体检: 'scrub',
    scrub: 'scrub',
    'scrub-scan': 'scrub',
    'as-scrub-scan': 'scrub',
    'as-scrub': 'scrub',
    维护: 'maintain',
    维护整理: 'maintain',
    maintain: 'maintain',
    'as-maintain': 'maintain',
    帮助: 'help',
    help: 'help',
    列表: 'list',
    list: 'list',
  }
  return aliases[head] ?? head
}

function verbOf(raw: string): string {
  const verbs: Record<string, string> = {
    新建: 'create',
    create: 'create',
    添加: 'add',
    add: 'add',
    删除: 'remove',
    去掉: 'remove',
    remove: 'remove',
    接入: 'attach',
    挂上: 'attach',
    attach: 'attach',
    卸下: 'detach',
    卸载: 'detach',
    detach: 'detach',
    待审: 'proposed',
    proposed: 'proposed',
    批准: 'approve',
    approve: 'approve',
    驳回: 'dismiss',
    丢弃: 'dismiss',
    dismiss: 'dismiss',
    列表: 'list',
    list: 'list',
    只读: 'readonly',
    readonly: 'readonly',
    线索: 'cue',
    cue: 'cue',
    实体: 'entity',
    entity: 'entity',
  }
  return verbs[raw.toLowerCase()] ?? raw
}

export function registerCommands(pi: ExtensionAPI, deps: CommandsDeps): void {
  const {
    store, asTrust, asAnchor, asAudit, asTree, asRelation,
    pendingMax, sessionFileOf, sessionKey, notify, state, askBypass, runMaintenance,
  } = deps

  async function showView(ctx: unknown): Promise<void> {
    if (state.lastView.length === 0) {
      notify(ctx, '还没有发生过压缩——主 AI 看到的就是原文。', 'info')
      return
    }
    const head = `上次压缩（占用 ${(state.lastViewAt * 100).toFixed(1)}%）：`
    notify(ctx, [head, ...state.lastView].join('\n'), 'info')
  }

  async function probeBypass(args: string, ctx: unknown): Promise<void> {
    const said = args.trim()
    const text = said === ''
      ? '这是一次可用性检查。请只回复：可用'
      : said
    const result = await askBypass(text)
    asAudit.appendAudit('as/bypass', {
      action: 'probe',
      ok: result.ok,
      ms: result.ms,
      chars: said.length,
    })
    if (!result.ok) {
      notify(ctx, `记忆旁路（阻塞）现在不可用。${result.reason ?? '没有拿到回复。'}（${result.ms} ms）`, 'warn')
      return
    }
    notify(ctx, [`记忆旁路（阻塞）可用（${result.ms} ms）。这次只问不执行。`, result.reply ?? ''].join('\n'), 'info')
  }

  async function triggerMaintenance(ctx: unknown): Promise<void> {
    const result = await runMaintenance(ctx)
    if (!result.ok) {
      notify(ctx, `维护旁路没有跑成。${result.reason ?? '没有拿到结果。'}（${result.ms} ms）`, 'warn')
      return
    }
    notify(ctx, [
      `维护旁路已跑完（${result.ms} ms）。`,
      `打标 ${result.marked ?? 0} 轮，补记 ${result.remembered ?? 0} 条，新建标签 ${result.tagged ?? 0} 个，归位 ${result.placed ?? 0} 条，整理关系 ${result.related ?? 0} 条，实体提案 ${result.faceted ?? 0} 条。`,
    ].join('\n'), 'info')
  }

  async function showMemory(ctx: unknown, rest = ''): Promise<void> {
    const all = store.list()
    if (all.length === 0) {
      notify(ctx, '记忆库是空的', 'info')
      return
    }
    const showAll = rest.trim() === '全部' || rest.trim().toLowerCase() === 'all'
    const entries = showAll ? all : all.filter(entry => entry.state === 'active')
    if (entries.length === 0) {
      notify(ctx, `当前没有仍有效的记忆。库里另有 ${all.length} 条已取代、已合并或已淡化的记录，可用 /as 记忆 全部 查看。`, 'info')
      return
    }
    const lines = entries.map(entry => {
      const tail = entry.replacedBy === undefined ? '' : ` → ${entry.replacedBy}`
      const doc = entry.docVerdict === 'doc' ? `  ※建议转存文档（${entry.docReason || '未给理由'}）` : ''
      return `${entry.id} ${entry.state.padEnd(10)} [${entry.tag ?? '未分类'}] ${entry.text}${tail}${doc}`
    })
    const hidden = showAll ? '' : `；另有 ${all.length - entries.length} 条非当前有效，可用 /as 记忆 全部 查看`
    notify(ctx, [`记忆库（${entries.length} 条${showAll ? '' : '当前有效'} / ${store.tagPaths().length} 个标签${hidden}）`, ...lines].join('\n'), 'info')
  }

  async function setUntrusted(ctx: unknown): Promise<void> {
    const sessionFile = sessionFileOf(ctx)
    if (sessionFile === '') {
      notify(ctx, '拿不到会话文件，信任等级没有改动。')
      return
    }
    asTrust.setTrust(sessionKey(sessionFile), 'untrusted')
    asAudit.appendAudit('as/trust', { session: sessionFile, state: 'untrusted' })
    notify(ctx, `本会话已设为不受信任：此后本会话的写入会积压，等你看。读记忆与对话不受影响。（积压上限 ${pendingMax} 条，到线后新写入不再入队）`)
  }

  async function setTrusted(ctx: unknown): Promise<void> {
    const sessionFile = sessionFileOf(ctx)
    if (sessionFile === '') {
      notify(ctx, '拿不到会话文件，信任等级没有改动。')
      return
    }
    asTrust.setTrust(sessionKey(sessionFile), 'trusted')
    asAudit.appendAudit('as/trust', { session: sessionFile, state: 'trusted' })
    notify(ctx, [
      '本会话已切回受信任：之后的写入直接入库。',
      '积压不会自动批准。用 /as 写入 列出，/as 写入 采纳 <id> 逐条采纳，/as 写入 丢弃 <id> 丢弃；整批用 /as 写入 全部采纳 或 /as 写入 全部丢弃。',
    ].join('\n'))
  }

  async function scanSecrets(ctx: unknown): Promise<void> {
    const entries = store.list()
    const hits = store.scanForSecrets(
      entries.map(entry => ({ id: entry.id, text: entry.text, summary: entry.summary })),
    )
    if (hits.length === 0) {
      notify(ctx, `体检：${entries.length} 条记忆，**没有**发现明文凭据。`, 'info')
      return
    }
    const byId = new Map(entries.map(entry => [entry.id, entry]))
    const lines = hits.map(hit => {
      const entry = byId.get(hit.id)
      const preview = scrubSecrets(entry?.text ?? '').text
      return `${hit.id}  [${hit.kinds.join(',')}]  ${preview}`
    })
    notify(ctx, [
      `体检：${entries.length} 条记忆，其中 **${hits.length} 条仍带明文凭据**（已脱敏的写入是干净的；这些是更早的存量）。`,
      ...lines,
      '',
      '处置要人来做：这个命令不改库（改历史 = 篡改"当时写下的事实"）。',
      '可选：就地抑制或整条处置。',
    ].join('\n'), 'warn')
  }

  async function showProfile(args: string, ctx: unknown): Promise<void> {
    const rawEnv = process.env.AS_PROFILE ?? ''
    let normalizedProfile = ''
    try {
      normalizedProfile = normalizeProfileName(rawEnv)
    } catch {
      normalizedProfile = rawEnv.trim()
    }
    const dbOverride = process.env.AS_DB?.trim() ?? ''
    const db = dbOverride !== '' ? dbOverride : defaultDbPath()
    const existing = listProfiles()

    const target = args.trim()
    if (target !== '') {
      let normTarget: string
      try {
        normTarget = normalizeProfileName(target)
      } catch (error) {
        notify(ctx, String((error as Error).message ?? error), 'warn')
        return
      }
      if (normTarget === '') {
        notify(ctx, '请给一个有效的 profile 名称。', 'warn')
        return
      }
      const targetDb = profileDbPath(normTarget)
      const names = existing.map(p => p.name).join('、') || '（无）'
      if (!existsSync(targetDb)) {
        notify(ctx, [
          `未找到 profile「${normTarget}」的记忆库（不存在：${targetDb}），不静默建库。`,
          `已有 profile：${names}`,
          `若确需新建，请在新终端以该环境变量启动：`,
          `AS_PROFILE=${normTarget} AS_ENABLED=1 pi --extension ./pi/src/index.ts`,
        ].join('\n'), 'warn')
        return
      }
      notify(ctx, [
        `已找到 profile「${normTarget}」（${targetDb}），请新起会话切换：`,
        `AS_PROFILE=${normTarget} AS_ENABLED=1 pi --extension ./pi/src/index.ts`,
        '（不在运行中热切：换库会把审计链切成两段。）',
      ].join('\n'), 'info')
      return
    }

    const lines = [
      `当前 profile：${normalizedProfile === '' ? '（默认单库）' : normalizedProfile}${dbOverride !== '' ? '（注意：已被 AS_DB 覆盖）' : ''}`,
      `实际库路径：${db}`,
      `当前条数：${store.count()} 条`,
      '',
      existing.length === 0
        ? '已有 profiles/：无'
        : `已有 profiles/（只读元数据，共 ${existing.length} 个）：`,
      ...existing.map(item => {
        const ts = item.lastWritten === null ? '无写入' : new Date(item.lastWritten).toISOString().slice(0, 10)
        const audit = item.auditOk ? `链完整(${item.auditCount})` : `⚠️ 断链#${item.brokenAt ?? '?'}`
        return `  - ${item.name}｜${item.activeCount} 条｜最近 ${ts}｜${audit}`
      }),
    ]
    notify(ctx, lines.join('\n'), 'info')
  }

  async function listWrites(args: string, ctx: unknown): Promise<void> {
    const all = store.listPendingWrites(sessionKey(sessionFileOf(ctx)))
    const quota = `${all.length}/${pendingMax}`
    if (all.length === 0) {
      notify(ctx, `无积压（当前 0/${pendingMax}）。`)
      return
    }
    const filter = args.trim().toLowerCase()
    const pending = filterByOrigin(all, filter)
    if (pending.length === 0) {
      notify(ctx, `本会话积压 ${all.length} 条（当前 ${quota}），其中来源为「${filter}」的 0 条。`)
      return
    }
    const full = all.length >= pendingMax ? '——已达上限，新写入被丢弃（先批准或无视一批）' : ''
    const breakdown = formatOriginBreakdown(countByOrigin(all))
    const lines = pending.map(item => formatPendingLine(item))
    notify(ctx, [
      `本会话积压 ${all.length} 条（当前 ${quota}${full}；批准后才入库）｜按来源：${breakdown}`,
      ...(pending.length === all.length ? [] : [`—— 下面是来源为「${filter}」的 ${pending.length} 条：`]),
      ...lines,
      '逐条：/as 写入 采纳 <id>、/as 写入 丢弃 <id>；整批：/as 写入 全部采纳、/as 写入 全部丢弃；按来源整批：/as 写入 全部采纳 user。',
    ].join('\n'))
  }

  async function adoptOne(args: string, ctx: unknown): Promise<void> {
    const id = args.trim()
    if (id === '') {
      notify(ctx, '要给积压 id（先用 /as 写入 看）。')
      return
    }
    const entry = asTrust.adoptWrite(id)
    if (entry === undefined) {
      notify(ctx, `没能采纳：${id}（不存在或已处置）`)
      return
    }
    asAudit.appendAudit('as/adopt', { id, entry })
    notify(ctx, `已采纳：${id} → ${entry}`)
  }

  async function dismissOne(args: string, ctx: unknown): Promise<void> {
    const id = args.trim()
    if (id === '') {
      notify(ctx, '要给积压 id（先用 /as 写入 看）。')
      return
    }
    if (!asTrust.dismissWrite(id)) {
      notify(ctx, `没能无视：${id}（不存在或已处置）`)
      return
    }
    asAudit.appendAudit('as/dismiss', { id })
    notify(ctx, `已无视：${id}（没有入库）`)
  }

  async function settleAll(ctx: unknown, adopt: boolean, originFilter = ''): Promise<void> {
    const all = store.listPendingWrites(sessionKey(sessionFileOf(ctx)))
    const pending = filterByOrigin(all, originFilter)
    let done = 0
    let skipped = 0
    for (const item of pending) {
      const entry = adopt ? asTrust.adoptWrite(item.id) : undefined
      const ok = adopt ? entry !== undefined : asTrust.dismissWrite(item.id)
      if (!ok) {
        skipped += 1
        continue
      }
      done += 1
    }
    asAudit.appendAudit(adopt ? 'as/adopt_all' : 'as/dismiss_all', {
      [adopt ? 'adopted' : 'dismissed']: done,
      skipped,
      origin: originFilter === '' ? 'all' : originFilter,
    })
    const verb = adopt ? '批准' : '丢弃'
    notify(ctx, [
      `${verb}了 ${done} 条${originFilter === '' || originFilter === 'all' ? '' : `（只处理来源「${originFilter}」）`}，跳过 ${skipped} 条（已处置或不合法）。`,
      ...(adopt ? [] : ['丢弃的条目没有入库，表里保留凭据。']),
      `当前积压 ${store.listPendingWrites(sessionKey(sessionFileOf(ctx))).length}/${pendingMax}。`,
    ].join('\n'))
  }

  async function showAudit(ctx: unknown): Promise<void> {
    const check = store.verifyAudit()
    const health = check.ok
      ? `链完整（${check.count} 条）`
      : `⚠️ 链断裂于第 ${check.brokenAt ?? '?'} 条：${check.reason ?? '未知原因'}`
    const rows = store.recentAudit(12).map(row => {
      const when = localStamp(row.at).slice(5)
      return `${String(row.seq).padStart(4)} ${when} ${row.kind.padEnd(20)} ${row.data}`
    })
    notify(ctx, [`审计链：${health}`, ...rows].join('\n'), check.ok ? 'info' : 'warn')
  }

  async function showArchive(args: string, ctx: unknown): Promise<void> {
    const key = args.trim()
    const refs = store.archiveRefs()
    const parsed = grainOf(key)
    if (parsed.grain === 'invalid') {
      if (/^\d/u.test(key)) {
        notify(ctx, `${TIME_KEY_HELP}收到的是「${key}」。`, 'warn')
        return
      }
      const counts = new Map<string, number>()
      for (const ref of refs) counts.set(ref.sessionFile, (counts.get(ref.sessionFile) ?? 0) + 1)
      notify(ctx, renderNoteSearch(store.listNotes(), key, counts), 'info')
      return
    }
    notify(ctx, await renderArchiveView(refs, key, ref => readExcerpt(ref.sessionFile, ref.turnTs, 0)), 'info')
  }

  async function handleNote(args: string, ctx: unknown): Promise<void> {
    const sessionFile = sessionFileOf(ctx)
    const text = args.trim()
    if (text === '') {
      const mine = store.listNotes().filter(note => note.sessionFile === sessionFile)
      notify(ctx, mine.length === 0 ? '本会话还没有备注。' : mine.map(note => `- ${note.text}`).join('\n'), 'info')
      return
    }
    const id = asTrust.addNote(sessionFile, text)
    notify(ctx, id === undefined ? '备注没写进去（文本为空或拿不到会话文件）。' : '备注已挂在当前会话上。', 'info')
  }

  async function listChanges(ctx: unknown): Promise<void> {
    const pending = store.listChanges('pending')
    if (pending.length === 0) {
      notify(ctx, '没有待批的申请。', 'info')
      return
    }
    const lines = pending.map(item => {
      const wait = item.applyAt > Date.now()
        ? `冷却中，还需 ${Math.ceil((item.applyAt - Date.now()) / 60_000)} 分钟`
        : '可裁决'
      const reflection = Object.entries(item.reflection)
        .map(([key, value]) => `    ${key}: ${value}`)
        .join('\n')
      return [
        `${item.id}｜${item.risk}｜${wait}`,
        `  锚点 ${item.anchorId}：「${item.oldText}」→「${item.newText}」`,
        `  理由：${item.reason}`,
        reflection === '' ? '' : `  结构化反思：\n${reflection}`,
        item.normalized === '' ? '' : `  标准化：${item.normalized}`,
      ].filter(line => line !== '').join('\n')
    })
    notify(ctx, [`待批 ${pending.length} 条：`, ...lines].join('\n'), 'info')
  }

  async function decideChange(
    decision: 'approve' | 'reject' | 'revoke',
    label: string,
    args: string,
    ctx: unknown,
  ): Promise<void> {
    const id = args.trim()
    if (id === '') {
      notify(ctx, '要给申请 id（先用 /as 变更 看）。', 'info')
      return
    }
    const ok = asAnchor.decideChange(id, decision)
    notify(ctx, ok ? `已${label}：${id}` : `没能${label}：${id}（不存在或状态不对）`, 'info')
  }

  async function handleTree(args: string, ctx: unknown): Promise<void> {
    const parts = args.trim().split(/\s+/u).filter(Boolean)
    if (verbOf(parts[0] ?? '') === 'create' && parts[1] !== undefined) {
      const id = asTree.ensureTree(parts[1])
      notify(ctx, id === undefined ? `建树失败（名重、名字太长或为空）：${parts[1]}` : `已建树：${parts[1]}（${id}）`, 'info')
      return
    }
    const reachable = store.reachableTrees()
    const mounts = new Map(store.mounts().map(m => [m.treeId, m]))
    const lines = store.trees().map(t => {
      const m = mounts.get(t.id)
      const mountText = m === undefined
        ? (t.id === 'main' ? '主根' : '未挂载（不参与召回）')
        : `挂于 ${store.globalPathOf(m.parentTagId) ?? m.parentTagId}${m.readonly ? ' [只读]' : ''}`
      return `  - ${t.name} (${t.id})｜${reachable.has(t.id) ? '可达' : '不可达'}｜${mountText}`
    })
    const twigs = store.onceTwigs()
    const twigLines = twigs.length === 0
      ? []
      : ['只出现过一次的细枝：', ...twigs.map(item => `  - ${item.path}`)]
    notify(ctx, [`世界树（共 ${lines.length} 棵）：`, ...lines, ...twigLines].join('\n'), 'info')
  }

  async function handleAlias(args: string, ctx: unknown): Promise<void> {
    const parts = args.trim().split(/\s+/u).filter(Boolean)
    if (verbOf(parts[0] ?? '') === 'add' && parts[1] !== undefined && parts[2] !== undefined) {
      const ok = asRelation.addAlias(parts[1], parts.slice(2).join('/'))
      notify(ctx, ok ? `已记下别名：${parts[1]}` : `别名没记下：${parts[1]}（路径要先存在，别名不能带斜杠）`, ok ? 'info' : 'warn')
      return
    }
    if (verbOf(parts[0] ?? '') === 'remove' && parts[1] !== undefined) {
      const ok = asRelation.removeAlias(parts[1])
      notify(ctx, ok ? `已去掉别名：${parts[1]}` : `没有这条别名：${parts[1]}`, 'info')
      return
    }
    const aliases = store.listAliases()
    notify(ctx, aliases.length === 0
      ? '还没有位置别名。用法：/as 别名 添加 <别名> <路径>'
      : aliases.map(item => `- ${item.alias} → ${item.path}`).join('\n'), 'info')
  }

  async function handleMount(args: string, ctx: unknown): Promise<void> {
    const parts = args.trim().split(/\s+/u).filter(Boolean)
    const findTreeId = (key: string): string | undefined =>
      store.trees().find(t => t.id === key || t.name === key)?.id

    if (verbOf(parts[0] ?? '') === 'attach' && parts.length >= 3) {
      const treeId = findTreeId(parts[2])
      if (treeId === undefined) {
        notify(ctx, `找不到树：${parts[2]}`, 'warn')
        return
      }
      const readonly = verbOf(parts[3] ?? '') === 'readonly'
      const res = asTree.attachTree(parts[1], treeId, { readonly })
      notify(ctx, res.ok ? `已挂载 ${parts[2]} → ${parts[1]}${readonly ? '（只读）' : ''}` : `挂载失败：${res.reason}`, res.ok ? 'info' : 'warn')
      return
    }
    if (verbOf(parts[0] ?? '') === 'detach' && parts.length >= 2) {
      const treeId = findTreeId(parts[1])
      if (treeId === undefined) {
        notify(ctx, `找不到树：${parts[1]}`, 'warn')
        return
      }
      const ok = asTree.detachTree(treeId)
      notify(ctx, ok ? `已卸载树 ${parts[1]}（记忆与枝全部保留）` : `未挂载：${parts[1]}`, 'info')
      return
    }
    const mounts = store.mounts()
    if (mounts.length === 0) {
      notify(ctx, '当前无挂载。用法：/as 挂载 接入 <全局父路径> <树名或id> [只读]', 'info')
      return
    }
    const lines = mounts.map(m =>
      `  - ${m.treeId} → ${store.globalPathOf(m.parentTagId) ?? m.parentTagId}${m.readonly ? ' [只读]' : ''}`,
    )
    notify(ctx, [`当前挂载（${mounts.length} 处）：`, ...lines].join('\n'), 'info')
  }

  async function handleFacet(args: string, ctx: unknown): Promise<void> {
    const parts = args.trim().split(/\s+/u).filter(Boolean)
    const sub = verbOf(parts[0] ?? 'list')
    const kind = verbOf(parts[2] ?? '')
    if (sub === 'add' && parts.length >= 4 && (kind === 'cue' || kind === 'entity')) {
      const value = parts.slice(3).join(' ')
      const id = asRelation.addFacet(parts[1], { kind, value, origin: 'human' })
      notify(ctx, id === undefined ? '添加失败（条目不存在、重复或超限）。' : `已添加 ${kind} 索引：${id}`, 'info')
      return
    }
    if ((sub === 'approve' || sub === 'dismiss') && parts[1] !== undefined) {
      const ok = asRelation.approveFacet(parts[1], sub === 'approve')
      notify(ctx, ok ? `已${sub === 'approve' ? '升格' : '驳回'}：${parts[1]}` : `未命中待审提案：${parts[1]}`, 'info')
      return
    }
    const stateFilter = sub === 'proposed' ? 'proposed' : undefined
    const facets = store.listFacets({ state: stateFilter, limit: 30 })
    if (facets.length === 0) {
      notify(ctx, stateFilter === 'proposed' ? '没有待审实体提案。' : '还没有索引 facet。', 'info')
      return
    }
    const lines = facets.map(f => `  ${f.id} [${f.kind}/${f.state}] ${f.entryId} → ${f.value}`)
    notify(ctx, [`索引 facets（${facets.length} 条）：`, ...lines].join('\n'), 'info')
  }

  async function handleChange(args: string, ctx: unknown): Promise<void> {
    const { head, rest } = splitHead(args)
    const action = aliasOf(head)
    if (action === '' || action === 'list' || action === 'pending') {
      await listChanges(ctx)
      return
    }
    if (action === 'approve') {
      await decideChange('approve', '批准', rest, ctx)
      return
    }
    if (action === 'reject') {
      await decideChange('reject', '驳回', rest, ctx)
      return
    }
    if (action === 'revoke') {
      await decideChange('revoke', '撤销', rest, ctx)
      return
    }
    notify(ctx, '身份变更用：/as 变更，或 /as 变更 批准|拒绝|撤销 <id>', 'info')
  }

  async function handleWrites(args: string, ctx: unknown): Promise<void> {
    const { head, rest } = splitHead(args)
    const action = aliasOf(head)
    if (action === 'adopt') {
      await adoptOne(rest, ctx)
      return
    }
    if (action === 'dismiss') {
      await dismissOne(rest, ctx)
      return
    }
    if (action === 'adopt-all') {
      await settleAll(ctx, true, rest.trim())
      return
    }
    if (action === 'dismiss-all') {
      await settleAll(ctx, false, rest.trim())
      return
    }
    await listWrites(args, ctx)
  }

  pi.registerCommand('as', {
    description: 'AuthenticSelf 人侧命令。不带参数列出全部命令',
    handler: async (args: string, ctx: unknown) => {
      const { head, rest } = splitHead(args ?? '')
      const action = aliasOf(head)

      if (action === '' || action === 'help') {
        notify(ctx, HELP, 'info')
        return
      }
      if (action === 'view') {
        await showView(ctx)
        return
      }
      if (action === 'bypass') {
        await probeBypass(rest, ctx)
        return
      }
      if (action === 'maintain') {
        await triggerMaintenance(ctx)
        return
      }
      if (action === 'memory') {
        await showMemory(ctx, rest)
        return
      }
      if (action === 'untrust') {
        await setUntrusted(ctx)
        return
      }
      if (action === 'trust') {
        await setTrusted(ctx)
        return
      }
      if (action === 'scrub') {
        await scanSecrets(ctx)
        return
      }
      if (action === 'profile') {
        await showProfile(rest, ctx)
        return
      }
      if (action === 'writes') {
        await handleWrites(rest, ctx)
        return
      }
      if (action === 'adopt') {
        await adoptOne(rest, ctx)
        return
      }
      if (action === 'dismiss') {
        await dismissOne(rest, ctx)
        return
      }
      if (action === 'adopt-all') {
        await settleAll(ctx, true, rest.trim())
        return
      }
      if (action === 'dismiss-all') {
        await settleAll(ctx, false, rest.trim())
        return
      }
      if (action === 'audit') {
        await showAudit(ctx)
        return
      }
      if (action === 'archive') {
        await showArchive(rest, ctx)
        return
      }
      if (action === 'note') {
        await handleNote(rest, ctx)
        return
      }
      if (action === 'change') {
        await handleChange(rest, ctx)
        return
      }
      if (action === 'approve') {
        await decideChange('approve', '批准', rest, ctx)
        return
      }
      if (action === 'reject') {
        await decideChange('reject', '驳回', rest, ctx)
        return
      }
      if (action === 'revoke') {
        await decideChange('revoke', '撤销', rest, ctx)
        return
      }
      if (action === 'tree') {
        await handleTree(rest, ctx)
        return
      }
      if (action === 'alias') {
        await handleAlias(rest, ctx)
        return
      }
      if (action === 'mount') {
        await handleMount(rest, ctx)
        return
      }
      if (action === 'facet') {
        await handleFacet(rest, ctx)
        return
      }

      notify(ctx, [`没有「${head}」这项。`, '', HELP].join('\n'), 'info')
    },
  })
}
