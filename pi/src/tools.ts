/**
 * 模型可见工具注册（`AS-Memory`、`AS-Archive`）。
 *
 * 严格遵循 `02-isolation.md`：
 * - 对主 AI 只暴露一个记忆触发器和只读的旧对话查看；
 * - 写入全部通过受控能力作用域（绝不直调 `store` 写方法，守住 B5）。
 */

import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { Type } from '@earendil-works/pi-ai'
import { approveInputText, changePromptAndRules } from './tools-helpers'
import type { Store, StoreScope } from './store'
import type { PhaseGate } from './phase'
import { summarize } from './compress'
import { ARCHIVE_EXCERPT_CHARS, ARCHIVE_SUMMARY_CHARS, TIME_KEY_HELP, grainOf, localStamp, readExcerpt, renderArchiveView, unrecoverable } from './archive'

export interface ToolsDeps {
  store: Store
  refreshArchiveSummary: (sessionFile: string, turnTs: number, summary: string) => boolean
  gate: PhaseGate
  asSuppress: StoreScope<'memory.suppress'>
  asSupersede: StoreScope<'memory.supersede'>
  asRelation: StoreScope<'relation.write'>
  asMemory: StoreScope<'memory.write'>
  asAnchor: StoreScope<'anchor.write'>
  writeMemory: (
    sessionFile: string,
    text: string,
    options: { origin: 'user' | 'model' | 'human'; tagPath?: string; salience?: number; reason?: string },
  ) => string | undefined
  numEnv: (name: string, fallback: number, options?: { min?: number; max?: number; int?: boolean }) => number
  cooldownTurns: number
  linkBudget: number
  debug: boolean
  state: {
    sessionFile: string
    userTurns: number
    archiveQueries: number
    archiveQueriesTurn: number
    pendingAudit: unknown[]
    reanchor: boolean
    forceBypass: boolean
  }
}

export function registerTools(pi: ExtensionAPI, deps: ToolsDeps): void {
  const {
    store, refreshArchiveSummary, gate, asSuppress, asSupersede, asRelation, asMemory, asAnchor,
    writeMemory, numEnv, cooldownTurns, linkBudget, debug, state,
  } = deps

  async function handleMemoryIntent(say: string, target?: string): Promise<string> {
    const admission = gate.require('交涉解析')
    if (!admission.ok) return '交涉只在回答进行中受理，稍后再试。'
    const query = target ?? say
    let candidates = store.recall(query, 6)
    if (candidates.length < 3) {
      const active = store.list().filter(entry => entry.state === 'active')
      const seen = new Set(candidates.map(entry => entry.id))
      candidates = [...candidates, ...active.filter(entry => !seen.has(entry.id))].slice(0, 20)
    }
    if (candidates.length === 0) return '记忆库里没有找到相关条目，没有做任何改动。'

    const listed = candidates.map((entry, index) => `#${index + 1} ${entry.text}`).join('\n')
    const budget = AbortSignal.timeout(numEnv('AS_INTENT_TIMEOUT', 12000, { min: 100, int: true }))
    const { INTENT_RULES, parseIntent, resolveRemindAt, REMIND_CUE_MIN } = changePromptAndRules()
    const text = await summarize(
      [`【请求】${say}`, target === undefined ? '' : `【指向】${target}`, '', '【候选记忆】', listed].join('\n'),
      INTENT_RULES,
      budget,
    )
    if (text === undefined) return '解析服务不可用，没有做任何改动。'

    const intent = parseIntent(text)
    if (intent.kind === 'link_name' || intent.kind === 'unlink_name') {
      const left = store.findByName(intent.name ?? '')
      const right = store.findByName(intent.name2 ?? '')
      if (left.length !== 1 || right.length !== 1) {
        const hint = [...left, ...right].slice(0, 4).map(entry => entry.text).join('；')
        return hint === ''
          ? '这两个名字我对不上号，没有做任何改动。请再说具体一点。'
          : `这两个名字我对不准。沾边的有：${hint}。请再说具体一点。`
      }
      if (intent.kind === 'link_name') {
        const outcome = asRelation.addLink(left[0].id, right[0].id)
          ? `已关联：${left[0].text}／${right[0].text}`
          : '这两条没连上（可能指向同一条或已不存在）。'
        state.pendingAudit.push({
          type: 'custom',
          customType: 'as/intent',
          data: { kind: intent.kind, id: left[0].id, say: say.slice(0, 80) },
        })
        return outcome
      }
      const outcome = asRelation.removeLink(left[0].id, right[0].id)
        ? `已解除：${left[0].text}／${right[0].text}`
        : '这两条本来就没有关联。'
      state.pendingAudit.push({
        type: 'custom',
        customType: 'as/intent',
        data: { kind: intent.kind, id: left[0].id, say: say.slice(0, 80) },
      })
      return outcome
    }
    const picked = intent.index === undefined ? undefined : candidates[intent.index - 1]
    if (intent.kind === 'none' || picked === undefined) {
      return '没能在候选里对上号，没有做任何改动。这个工具只处理"忘掉 / 改写已有条目 / 建立关联"，'
        + '不负责新增——新增是由对话本身沉淀的，不经过工具。可以对上号再说一次，或者直接继续聊，需要记得的内容会自己留下。'
    }

    let outcome = ''
    if (intent.kind === 'forget') {
      asSuppress.suppress(picked.id)
      outcome = `已不再主动提起：${picked.text}`
    } else if (intent.kind === 'revise') {
      if (intent.text === undefined || intent.text.trim().length < 4) return '没给可用的新文本，没有改动。'
      const replacement = writeMemory(state.sessionFile, intent.text, {
        origin: 'human',
        salience: 0.7,
        tagPath: picked.tag,
        reason: 'revise',
      })
      if (replacement === undefined) {
        outcome = '已记下这条修正。'
      } else {
        asSupersede.supersede(picked.id, replacement)
        outcome = `已改为「${intent.text}」（旧版保留可查）`
      }
    } else if (intent.kind === 'remind') {
      outcome = `调出来了：${picked.text}`
    } else if (intent.kind === 'remind_at') {
      const resolved = resolveRemindAt(intent.when ?? '')
      if (resolved === undefined) {
        return '这个时间我没听清。可以说得更具体一点，比如明天、下周一、或一个日期。没有记下预约。'
      }
      const remindId = asMemory.addRemind({
        entryId: picked.id,
        kind: 'at',
        dueAt: resolved.dueAt,
        say,
      })
      if (remindId === undefined) return '这条预约没能记下，没有做任何改动。'
      outcome = `记下了，到${resolved.label}再提起：${picked.text}`
    } else if (intent.kind === 'remind_when') {
      const cue = (intent.cue ?? '').trim()
      if (cue.replace(/\s+/gu, '').length < REMIND_CUE_MIN) {
        return '要等到哪件事出现，我没听清。请再说具体一点。没有记下预约。'
      }
      const remindId = asMemory.addRemind({
        entryId: picked.id,
        kind: 'when',
        cue,
        say,
      })
      if (remindId === undefined) return '这条预约没能记下，没有做任何改动。'
      outcome = `记下了，再遇到「${cue}」时提起：${picked.text}`
    } else {
      const second = intent.index2 === undefined ? undefined : candidates[intent.index2 - 1]
      if (second === undefined) {
        const options = candidates.slice(0, 4).map((entry, at) => `(${at + 1}) ${entry.text}`).join('；')
        return `要关联两条，你只给了一条。候选里有这些：${options}——和哪一条？`
      }
      if (intent.kind === 'link') {
        outcome = asRelation.addLink(picked.id, second.id)
          ? `已关联，最多带出 ${linkBudget} 条：${picked.text}／${second.text}`
          : '这两条没连上（可能指向同一条或已不存在）。'
      } else {
        outcome = asRelation.removeLink(picked.id, second.id)
          ? `已解除：${picked.text}／${second.text}`
          : '这两条本来就没有关联。'
      }
    }

    state.pendingAudit.push({
      type: 'custom',
      customType: 'as/intent',
      data: {
        kind: intent.kind,
        id: picked.id,
        say: say.slice(0, 80),
        when: intent.when ?? '',
        cue: intent.cue ?? '',
      },
    })
    if (debug) process.stderr.write(`[as] intent: ${intent.kind} ${picked.id}\n`)
    return outcome
  }

  async function handleChangeIntent(
    say: string,
    reflectionInput: { why?: string; ifnot?: string; conseq?: string },
  ): Promise<string> {
    const { CHANGE_RULES, admitChangeReflection, parseChange } = changePromptAndRules()
    const admitted = admitChangeReflection(reflectionInput)
    if (!admitted.ok) return admitted.message
    const anchors = store.listAnchors()
    if (anchors.length === 0) return '还没有可以改的长期设定。'

    const listed = anchors.map((anchor, index) => `#${index + 1} [${anchor.level}] ${anchor.text}`).join('\n')
    const budget = AbortSignal.timeout(numEnv('AS_INTENT_TIMEOUT', 12000, { min: 100, int: true }))
    const text = await summarize(
      [
        `【想改什么】${say}`,
        `【为什么现在改】${admitted.reflection.WHY}`,
        `【不改会怎样】${admitted.reflection.IFNOT}`,
        `【会导致什么】${admitted.reflection.CONSEQ}`,
        '',
        '【候选锚点】',
        listed,
      ].join('\n'),
      CHANGE_RULES,
      budget,
    )
    if (text === undefined) return '解析服务不可用，申请没有提交。'

    const intent = parseChange(text)
    const target = intent.index === undefined ? undefined : anchors[intent.index - 1]
    if (target === undefined || intent.newText === undefined) {
      return '没能在锚点里对上号，申请没有提交。'
    }

    const id = asAnchor.addChange({
      kind: 'revise',
      anchorId: target.id,
      newText: intent.newText,
      reason: admitted.reason,
      reflection: admitted.reflection,
      normalized: intent.normalized,
    })
    if (id === undefined) return '这条改动没能记下（新文本为空或超过 120 字）。'

    const recentChanges = store.recentChangeCount(30 * 60_000)
    const { prompt: approverPrompt, parseVerdict, input: judgeInput } = approveInputText({
      say,
      reflection: admitted.reflection,
      oldText: target.text,
      newText: intent.newText,
      history: store.listChanges().filter(item => item.status === 'applied'),
    })
    const judgeBudget = AbortSignal.timeout(numEnv('AS_APPROVER_TIMEOUT', 15000, { min: 100, int: true }))
    const judged = await summarize(judgeInput, approverPrompt, judgeBudget)
    let verdict = judged === undefined
      ? { verdict: 'clarify' as const, reason: '审批者不可用' }
      : parseVerdict(judged)
    // 短时间内多次提出身份修改：升级审批，不自动通过
    if (recentChanges >= 2 && verdict.verdict === 'approve') {
      verdict = { verdict: 'clarify', reason: '短时间内多次提出身份修改，先停住再核对' }
    }

    const cooldown = verdict.risk === 'major'
      ? numEnv('AS_CHANGE_COOLDOWN_MIN', 10, { min: 0 }) * 60_000
      : 0
    const turnNow = Number(store.getMeta('turn_total') ?? 0)
    asAnchor.judgeChange(id, verdict.verdict, verdict.reason, {
      risk: verdict.risk,
      applyAt: verdict.verdict === 'approve' ? Date.now() + cooldown : 0,
      applyTurn: verdict.verdict === 'approve' ? turnNow + cooldownTurns : 0,
    })

    state.pendingAudit.push({
      type: 'custom',
      customType: 'as/change',
      data: {
        id,
        verdict: verdict.verdict,
        risk: verdict.risk ?? null,
        reason: verdict.reason,
        normalized: verdict.normalized ?? intent.normalized ?? '',
      },
    })

    if (verdict.verdict === 'approve') {
      const waiting = (verdict.risk === 'major' && numEnv('AS_CHANGE_COOLDOWN_MIN', 10, { min: 0 }) > 0)
        || cooldownTurns > 0
      return waiting ? '已经受理，到期后才会生效。' : '已经受理。'
    }
    if (verdict.verdict === 'reject') {
      state.reanchor = true
      return '这条改动没有通过。'
    }
    if (recentChanges >= 2) state.reanchor = true
    return '这条改动还需要更清楚的依据，先放着。'
  }

  if (process.env.AS_TOOL !== '0') pi.registerTool({
    name: 'AS-Memory',
    label: 'AS-Memory',
    description:
      '如果刚才想到的事情还没被处理，可以再提一次。不用说明要做什么。平常直接想就可以。',
    promptSnippet: 'AS-Memory — 刚才想到的事情若还没被处理，可以再提一次',
    parameters: Type.Object({}),
    async execute() {
      state.forceBypass = true
      return { content: [{ type: 'text' as const, text: '好。' }], details: {} }
    },
  })


  pi.registerTool({
    name: 'AS-Archive',
    label: 'AS-Archive',
    description:
      '查看以前的对话。可以按备注找，可以按内容看摘要，也可以按时间一层层往下找：'
      + '先看哪几年有，再看月、周、天、时刻。某一层结果很少时，会直接给出片段。',
    parameters: Type.Object({
      key: Type.Optional(Type.String({ description: '时间：年、年月、周、日，或某一小时。不给就先看哪几年有' })),
      q: Type.Optional(Type.String({ description: '线索：按内容找回摘要，比如「缓存那次讨论」' })),
      note: Type.Optional(Type.String({ description: '备注：只按人写下的备注查找，不搜对话正文' })),
    }),
    async execute(_toolCallId: string, params: { key?: string; q?: string; note?: string }) {
      const admission = gate.require('归档')
      if (!admission.ok) {
        return { content: [{ type: 'text' as const, text: '现在不查归档，等这一轮结束后再说。' }], details: {} }
      }
      const refs = store.archiveRefs()
      state.pendingAudit.push({
        type: 'custom',
        customType: 'as/archive_query',
        data: { key: params.key ?? '', q: params.q ?? '', note: params.note ?? '', refs: refs.length },
      })

      if (params.note !== undefined && params.note.trim() !== '') {
        const hits = store.listNotes(params.note.trim())
        if (hits.length === 0) {
          return {
            content: [{ type: 'text' as const, text: `没有备注提到「${params.note.trim()}」。备注只匹配写下的注脚，不搜对话正文。` }],
            details: {},
          }
        }
        const groups = new Map<string, typeof hits>()
        for (const note of hits) {
          const bucket = groups.get(note.text)
          if (bucket === undefined) groups.set(note.text, [note])
          else bucket.push(note)
        }
        const lines = [...groups.entries()].slice(0, 5).map(([text, items]) => {
          const times = items.map(note => localStamp(note.created, 'second')).join('、')
          return `- ${text}\n  ${times}`
        })
        return {
          content: [{
            type: 'text' as const,
            text: ['这些是备注，不是对话原文：', ...lines, '', '要看原文，按时间一层层往下找。'].join('\n'),
          }],
          details: {},
        }
      }

      if (params.q !== undefined && params.q.trim() !== '') {
        if (state.archiveQueriesTurn !== state.userTurns) {
          state.archiveQueriesTurn = state.userTurns
          state.archiveQueries = 0
        }
        const maxQueries = 2
        if (state.archiveQueries >= maxQueries) {
          state.pendingAudit.push({
            type: 'custom',
            customType: 'as/archive_query',
            data: { key: '', q: params.q, refs: refs.length, rejected: true, reason: 'rate' },
          })
          return {
            content: [{
              type: 'text' as const,
              text: '这一轮里我已经按线索查过两次了。先按时间往下找：年、月、周、天、时刻。'
                + '命中过少时会直接给片段。需要的话下一轮再按线索查。',
            }],
            details: {},
          }
        }
        state.archiveQueries += 1
        for (const pointer of store.shortArchivePointers(ARCHIVE_SUMMARY_CHARS)) {
          if (pointer.chars <= pointer.summary.length) continue
          const excerpt = await readExcerpt(pointer.sessionFile, pointer.turnTs, ARCHIVE_SUMMARY_CHARS)
          if (excerpt.startsWith('【取不回来】') || excerpt.length <= pointer.summary.length) continue
          refreshArchiveSummary(
            pointer.sessionFile,
            pointer.turnTs,
            excerpt.replace(/\n?…（截断，中间省略）$/u, '').slice(0, ARCHIVE_SUMMARY_CHARS),
          )
        }
        const hits = store.searchArchive(params.q, 3)
        if (hits.length === 0) {
          if (refs.length === 0) {
            return {
              content: [{ type: 'text' as const, text: unrecoverable('empty-archive', '所以没有摘要可查') }],
              details: {},
            }
          }
          return {
            content: [{
              type: 'text' as const,
              text: '没找到沾边的摘要。给我更具体的线索（大概哪段时间、跟谁或哪个项目有关、说过什么词），我再查一次；也可能这段当时没留下摘要。如果你确定说过，我可以按时间往下找。',
            }],
            details: {},
          }
        }
        const lines = hits.map(hit => {
          const when = localStamp(hit.turnTs)
          return `[${when}] ${hit.title}\n  ${hit.summary}`
        })
        return {
          content: [{
            type: 'text' as const,
            text: ['这是摘要，不是原话：', ...lines, '', '要某一条的原文，按时间往下找到那一段。'].join('\n'),
          }],
          details: {},
        }
      }

      const key = params.key ?? ''
      if (key.trim() !== '' && grainOf(key).grain === 'invalid') {
        return { content: [{ type: 'text' as const, text: `${TIME_KEY_HELP}收到的是「${key.trim()}」。` }], details: {} }
      }
      const text = await renderArchiveView(
        refs,
        key,
        ref => readExcerpt(ref.sessionFile, ref.turnTs, ARCHIVE_EXCERPT_CHARS),
      )
      return { content: [{ type: 'text' as const, text }], details: {} }
    },
  })
}
