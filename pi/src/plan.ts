/**
 * 计划区（`03` §1 / source §5）。
 *
 * 复杂请求**必须先形成计划再执行**（source §5.3）。是否立计划由记忆旁路（阻塞）判断，
 * 代码不再用阈值预筛。普通提问、配置和单步改动不要立计划。
 *
 * 为什么单独一次调用、不并进注入决策的那次：实测注入旁路在没有候选记忆时会直接
 * 返回"（无输出）"，计划就丢了。计划与"有没有记忆可注入"无关，塞在一起会互相牵连。
 */

/**
 * 旧的代码预筛。产品路径已不再用它触发立计划；保留给对照和旧测试。
 * 是否立计划改由记忆旁路（阻塞）判断。
 */
export function looksComplex(text: string): boolean {
  const trimmed = text.trim()
  if (trimmed.length < 16) return false

  const markers = [
    '分几步', '步骤', '流程', '方案', '计划', '迁移', '重构',
    '约束', '验证', '排查', '对比', '取舍', '风险', '兼容',
  ]
  let hits = 0
  for (const marker of markers) if (trimmed.includes(marker)) hits += 1

  const questions = (trimmed.match(/[？?]/gu) ?? []).length
  const numbered = (trimmed.match(/(?:^|\n)\s*(?:\d+[\.、]|[-*•])/gu) ?? []).length
  const clauses = (trimmed.match(/[，,；;、]/gu) ?? []).length

  if (numbered >= 3) return true
  if (questions >= 3 && hits >= 1) return true
  if (hits >= 3) return true
  if (trimmed.length >= 160 && hits >= 2) return true
  if (trimmed.length >= 240 && (hits >= 1 || clauses >= 6)) return true
  return false
}

/** 立计划的任务书。 */
export const PLAN_RULES = [
  '你在判断一次请求是否需要**先立计划再执行**（复杂请求必须先有计划）。',
  '',
  '算复杂（需要计划）：多目标/多约束/多阶段、可能超出单次上下文、需要外部信息、',
  '要改长期策略或人设。简单请求（一句话能答完、或只是闲聊）不要立计划。',
  '',
  '输出（需要计划时两行，否则只输出 NONE）：',
  'PLAN <一句话目标> || <步骤1>；<步骤2>；<步骤3>',
  'OPEN <开放问题，没有就省略这一行>',
  '',
  '规则：',
  '- 步骤 2–5 条，每条一句话、**可验证**（别写"继续优化"这种判断不了完成的话）',
  '- 步骤要覆盖：先弄清现状 → 改动 → 验证；预算紧张时优先能验证的步骤',
  '- 目标写"做成什么"，不写"怎么做"',
].join('\n')

/**
 * 解析计划输出。
 * @param output - 旁路原文。
 */
export function parsePlan(output: string): { goal: string; steps: string[]; openQuestions: string } | undefined {
  let goal = ''
  let steps: string[] = []
  let openQuestions = ''
  for (const rawLine of output.split('\n')) {
    const line = rawLine.trim()
    if (line === '') continue
    const plan = /^PLAN\s+(.+?)\s*\|\|\s*(.+)$/iu.exec(line)
    if (plan !== null) {
      goal = plan[1].trim()
      steps = plan[2].split(/[;；]/u).map(step => step.trim()).filter(step => step !== '')
      continue
    }
    const open = /^OPEN\s+(.+)$/iu.exec(line)
    if (open !== null) openQuestions = open[1].trim()
  }
  if (goal === '' || steps.length === 0) return undefined
  return { goal, steps, openQuestions }
}

/** 复杂请求还没有计划时，先要求立计划。 */
export const PLAN_FIRST_PROMPT = [
  '这件事比较复杂。先写下目标和可验证的步骤，再继续作答。',
  '步骤写成 2 到 5 条，每条一句话。写完计划后再处理眼前的问题。',
].join('\n')
