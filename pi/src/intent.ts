/**
 * 交涉通道：主 AI 唯一能主动动记忆的入口。
 *
 * 依据 D2 / C4：只给一个工具、只收自然语言，`kind` 由旁路解析，主 AI 不需要知道枚举。
 *
 *   主 AI 调 memory({ say: "把上周那个 Redis 的结论忘掉" })
 *        ↓ 旁路解析（本文件）
 *   FORGET n / REVISE n | 新文本 / REMIND n
 *        ↓ 代码执行（软抑制 / 取代 / 直接返回）
 *
 * **执行永远在代码里**：旁路只出判断，不动手。
 */

/** 一次交涉请求的解析结果。 */
export interface IntentResult {
  /** 动作。 */
  kind: 'forget' | 'revise' | 'remind' | 'remind_at' | 'remind_when' | 'link' | 'unlink' | 'link_name' | 'unlink_name' | 'none'
  /** 指向的候选编号（单目标动作）。 */
  index?: number
  /** link/unlink 的第二个编号（需要两条）。 */
  index2?: number
  /** revise 的新文本。 */
  text?: string
  /** 预约到时再想起：主 AI 原话里的时间说法。 */
  when?: string
  /** 预约遇到某事再想起：要命中的线索。 */
  cue?: string
  /** 按名字联系或解除时的两个名字。 */
  name?: string
  name2?: string
}

/**
 * 交涉解析的提示词。
 *
 * 纪律：拿不准就 none。改记忆的代价高于不改。
 */
export const INTENT_RULES = [
  '你在解析一条"对记忆的请求"。你会看到请求原话，以及一批候选记忆（带编号）。',
  '',
  '输出格式（只输出一行）：',
  'FORGET <编号>              ← 不要再提这条（软抑制，不是删除）',
  'REVISE <编号> | <新文本>    ← 这条记错了，改成新文本（旧版保留可查）',
  'REMIND <编号>              ← 现在就把这条调出来用',
  'REMIND_AT <编号> | <何时>  ← 到那个时间再想起。何时写原话里的时间，比如明天、下周一、2026-12-26',
  'REMIND_WHEN <编号> | <线索> ← 遇到这件事再想起。线索写要命中的那件事，至少两个字',
  'LINK <编号> <编号>         ← 把这两条关联起来（联想边）',
  'UNLINK <编号> <编号>       ← 解除这两条的关联',
  'LINK_NAME <名字1> | <名字2> ← 用名字把两条记忆联系起来',
  'UNLINK_NAME <名字1> | <名字2> ← 用名字解除两条记忆的联系',
  'NONE                       ← 无法确定，或没有合适的候选',
  '',
  '规则：',
  '- 只能从候选里挑，不要编造编号',
  '- 「忘掉/别再提/删掉」→ FORGET；「记错了/应该是/改成」→ REVISE；「上次说的那个」→ REMIND',
  '- 「明天再想起 / 到某时再提起」→ REMIND_AT；「下次说到某事再想起 / 遇到某事再提起」→ REMIND_WHEN',
  '- 「这两条有关/是同一件事的两面」→ LINK，必须给两个编号；「别再联想了」→ UNLINK',
  '- 如果请求里给的是位置名、别名或事情的名字，用 LINK_NAME / UNLINK_NAME',
  '- 请求指向的东西在候选里找不到 → NONE。宁可不做，不要改错',
  '- 涉及身份、长期承诺的修改（改称呼、改原则）→ NONE：那要走 change 通道，不是 memory',
].join('\n')

/**
 * 解析交涉输出；认不出就返回 none。
 * @param output - 旁路原文。
 */
export function parseIntent(output: string): IntentResult {
  return parseIntents(output)[0] ?? { kind: 'none' }
}

/** 从多行旁路输出里取出全部交涉动作。`NONE` 与坏行丢掉。 */
export function parseIntents(output: string): IntentResult[] {
  const found: IntentResult[] = []
  for (const rawLine of output.split('\n')) {
    const line = rawLine.trim()
    if (line === '') continue
    const forget = /^FORGET\s+#?(\d+)$/iu.exec(line)
    if (forget !== null) {
      found.push({ kind: 'forget', index: Number(forget[1]) })
      continue
    }
    const revise = /^REVISE\s+#?(\d+)\s*\|\s*(.+)$/iu.exec(line)
    if (revise !== null) {
      found.push({ kind: 'revise', index: Number(revise[1]), text: revise[2].trim() })
      continue
    }
    const remindAt = /^REMIND_AT\s+#?(\d+)\s*\|\s*(.+)$/iu.exec(line)
    if (remindAt !== null) {
      found.push({ kind: 'remind_at', index: Number(remindAt[1]), when: remindAt[2].trim() })
      continue
    }
    const remindWhen = /^REMIND_WHEN\s+#?(\d+)\s*\|\s*(.+)$/iu.exec(line)
    if (remindWhen !== null) {
      found.push({ kind: 'remind_when', index: Number(remindWhen[1]), cue: remindWhen[2].trim() })
      continue
    }
    const remind = /^REMIND\s+#?(\d+)$/iu.exec(line)
    if (remind !== null) {
      found.push({ kind: 'remind', index: Number(remind[1]) })
      continue
    }
    const link = /^(LINK|UNLINK)\s+#?(\d+)\s+#?(\d+)$/iu.exec(line)
    if (link !== null) {
      found.push({
        kind: link[1].toUpperCase() === 'LINK' ? 'link' : 'unlink',
        index: Number(link[2]),
        index2: Number(link[3]),
      })
      continue
    }
    const linkName = /^(LINK_NAME|UNLINK_NAME)\s+(.+?)\s*\|\s*(.+)$/iu.exec(line)
    if (linkName !== null) {
      found.push({
        kind: linkName[1].toUpperCase() === 'LINK_NAME' ? 'link_name' : 'unlink_name',
        name: linkName[2].trim(),
        name2: linkName[3].trim(),
      })
    }
  }
  return found
}

function startOfDay(date: Date): number {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate(), 0, 0, 0, 0).getTime()
}

function startOfNextIsoWeek(now: Date): number {
  const weekday = now.getDay() === 0 ? 7 : now.getDay()
  const daysUntilNextMonday = 8 - weekday
  return startOfDay(new Date(now.getFullYear(), now.getMonth(), now.getDate() + daysUntilNextMonday))
}

/**
 * 把「到时再想起」里的时间说法收成绝对时刻。
 * 认不出就不猜，交给调用方请主 AI 再说清楚。
 * @param text - 时间说法。
 * @param now - 当前时刻。
 */
export function resolveRemindAt(text: string, now = Date.now()): { dueAt: number; label: string } | undefined {
  const raw = text.trim()
  if (raw === '') return undefined
  const anchor = new Date(now)

  const minutes = /^(\d+)\s*分钟后$/u.exec(raw)
  if (minutes !== null) {
    const count = Number(minutes[1])
    if (count <= 0) return undefined
    return { dueAt: now + count * 60_000, label: `${count}分钟后` }
  }
  const hours = /^(\d+)\s*小时后$/u.exec(raw)
  if (hours !== null) {
    const count = Number(hours[1])
    if (count <= 0) return undefined
    return { dueAt: now + count * 3_600_000, label: `${count}小时后` }
  }
  const days = /^(\d+)\s*天后$/u.exec(raw)
  if (days !== null) {
    const count = Number(days[1])
    if (count <= 0) return undefined
    const date = new Date(anchor.getFullYear(), anchor.getMonth(), anchor.getDate() + count)
    return { dueAt: startOfDay(date), label: `${count}天后` }
  }

  const absolute = raw.match(/(\d{4})[-年](\d{1,2})[-月](\d{1,2})日?/u)
  if (absolute !== null) {
    const year = Number(absolute[1])
    const month = Number(absolute[2]) - 1
    const day = Number(absolute[3])
    const date = new Date(year, month, day)
    if (!Number.isNaN(date.getTime()) && date.getMonth() === month && date.getDate() === day) {
      return { dueAt: startOfDay(date), label: `${year}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}` }
    }
  }

  const monthDay = raw.match(/(?<!\d)(\d{1,2})月(\d{1,2})日/u)
  if (monthDay !== null) {
    const month = Number(monthDay[1]) - 1
    const day = Number(monthDay[2])
    let year = anchor.getFullYear()
    let date = new Date(year, month, day)
    if (startOfDay(date) < startOfDay(anchor)) {
      year += 1
      date = new Date(year, month, day)
    }
    if (!Number.isNaN(date.getTime()) && date.getMonth() === month && date.getDate() === day) {
      return { dueAt: startOfDay(date), label: `${month + 1}月${day}日` }
    }
  }

  if (raw.includes('后天')) {
    const date = new Date(anchor.getFullYear(), anchor.getMonth(), anchor.getDate() + 2)
    return { dueAt: startOfDay(date), label: '后天' }
  }
  if (raw.includes('明天') || raw.includes('明日')) {
    const date = new Date(anchor.getFullYear(), anchor.getMonth(), anchor.getDate() + 1)
    return { dueAt: startOfDay(date), label: '明天' }
  }
  if (raw.includes('今天') || raw.includes('今日')) {
    return { dueAt: startOfDay(anchor), label: '今天' }
  }
  if (raw.includes('下周') || raw.includes('下个星期')) {
    return { dueAt: startOfNextIsoWeek(anchor), label: '下周' }
  }
  if (raw.includes('下个月') || raw.includes('下月')) {
    const date = new Date(anchor.getFullYear(), anchor.getMonth() + 1, 1)
    return { dueAt: startOfDay(date), label: '下个月' }
  }
  return undefined
}

/** 线索是否已经出现在当前这句话或思考里。 */
export function cueHits(cue: string, haystack: string): boolean {
  const needle = cue.replace(/\s+/gu, '').toLowerCase()
  if (needle.length < 2) return false
  return haystack.replace(/\s+/gu, '').toLowerCase().includes(needle)
}

/** 预约线索至少要有这么多字，避免虚词到处命中。 */
export const REMIND_CUE_MIN = 2

/** 一次大改申请的解析结果。旁路只标准化「改哪条、改成什么」，不代写理由。 */
export interface ChangeIntent {
  /** 指向哪个锚点（编号）。 */
  index?: number
  /** 改成什么。 */
  newText?: string
  /** 风险分级：闸门的判定线（`A7`：由旁路判，不写死静态阈值）。 */
  risk?: 'routine' | 'major'
  /** 标准化映射：原话 → 标准命令，留档可回放。 */
  normalized?: string
}

/** 主 AI 申请大改时必须自己写清的三项。缺一项就不受理。 */
export const CHANGE_REFLECTION_FIELDS = [
  { key: 'WHY', name: '为什么现在改', param: 'why' },
  { key: 'IFNOT', name: '不改会怎样', param: 'ifnot' },
  { key: 'CONSEQ', name: '会导致什么', param: 'conseq' },
] as const

/** 单项反思至少要有这么多字，避免只填一个词应付。 */
const CHANGE_FIELD_MIN = 4

export interface ChangeReflectionInput {
  why?: string
  ifnot?: string
  conseq?: string
}

export type ChangeAdmission =
  | { ok: true; reflection: Record<string, string>; reason: string }
  | { ok: false; message: string }

/**
 * 受理大改申请前，检查主 AI 是否自己写清了三项关键反思。
 * 旁路不得代写这些项；缺一项就不受理。
 */
export function admitChangeReflection(input: ChangeReflectionInput): ChangeAdmission {
  const values = {
    why: (input.why ?? '').trim(),
    ifnot: (input.ifnot ?? '').trim(),
    conseq: (input.conseq ?? '').trim(),
  }
  const missing = CHANGE_REFLECTION_FIELDS
    .filter(field => values[field.param].length < CHANGE_FIELD_MIN)
    .map(field => field.name)
  if (missing.length > 0) {
    return {
      ok: false,
      message: `申请不受理：先自己想清楚再提交。要写清为什么现在改、不改会怎样、会导致什么。缺了：${missing.join('、')}。`,
    }
  }
  const reflection = {
    WHY: values.why,
    IFNOT: values.ifnot,
    CONSEQ: values.conseq,
  }
  const reason = CHANGE_REFLECTION_FIELDS
    .map(field => `${field.name}：${reflection[field.key]}`)
    .join('；')
  return { ok: true, reflection, reason }
}

/**
 * 从主 AI 的思考里取出三项反思。只认它自己写下的句子，不补写。
 * @param text - 本轮思考或用户可见的申请原文。
 */
export function extractChangeReflection(text: string): ChangeReflectionInput {
  const source = text.replace(/\r/gu, '')
  const pick = (labels: string[]): string => {
    for (const label of labels) {
      const pattern = new RegExp(`${label}\\s*[:：]\\s*(.+?)(?=(?:为什么现在改|不改会怎样|会导致什么|WHY|IFNOT|CONSEQ)\\s*[:：]|$)`, 'u')
      const match = pattern.exec(source)
      if (match !== null) return match[1].replace(/[。．.]+$/u, '').trim()
    }
    return ''
  }
  return {
    why: pick(['为什么现在改', 'WHY']),
    ifnot: pick(['不改会怎样', 'IFNOT']),
    conseq: pick(['会导致什么', 'CONSEQ']),
  }
}

/**
 * 大改解析的提示词。
 *
 * 依据 `01` §7.1：L1/L2 的改动要申请 + 审批 + 冷却 + 撤销窗。
 * 这一层只做"想改哪条、改成什么"。理由由主 AI 自己写，旁路不得代写。
 */
export const CHANGE_RULES = [
  '你在把一条"想改自己长期设定"的口语，标准化成一条可执行命令。',
  '',
  '主 AI 已经自己写了为什么现在改、不改会怎样、会导致什么。这些理由你只阅读，用来判断它想改哪一条。',
  '不要补写、不要改写、不要另起一套反思。理由不是你的工作。',
  '',
  '输出（只输出这些行）：',
  'CHANGE <编号> | <新文本>',
  'NORMALIZED <原话 → 标准命令>',
  '',
  '规则：',
  '- 只改一条。要动两条就 NONE，让人分开提',
  '- 新文本 ≤120 字，写"改成什么"，不要写"为什么"',
  '- 新文本不得扩张权限、不得削弱安全边界（那是 L0，L0 不可谈）',
  '- 对不上号就 NONE。改错身份的代价高于不改',
].join('\n')

/**
 * 解析大改申请。只取改哪条、改成什么、标准化映射。
 * 旁路若仍写出反思行，这里直接丢掉，不采用。
 * @param output - 旁路原文。
 */
export function parseChange(output: string): ChangeIntent {
  const result: ChangeIntent = {}
  for (const rawLine of output.split('\n')) {
    const line = rawLine.trim()
    if (line === '') continue
    const change = /^CHANGE\s+#?(\d+)\s*\|\s*(.+)$/iu.exec(line)
    if (change !== null) {
      result.index = Number(change[1])
      result.newText = change[2].trim()
      continue
    }
    const risk = /^RISK\s+(routine|major)$/iu.exec(line)
    if (risk !== null) {
      result.risk = risk[1].toLowerCase() === 'routine' ? 'routine' : 'major'
      continue
    }
    const normalized = /^NORMALIZED\s+(.+)$/iu.exec(line)
    if (normalized !== null) {
      result.normalized = normalized[1].trim()
      continue
    }
    if (/^NONE$/iu.test(line)) return {}
  }
  return result
}
