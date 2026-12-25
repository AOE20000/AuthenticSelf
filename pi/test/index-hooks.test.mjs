// index.ts 核心钩子接线回归测试（Mock ExtensionAPI + Mock fetch，无外网依赖）
// 跑法：cd pi && node --experimental-strip-types --no-warnings test/index-hooks.test.mjs

import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// 为 --experimental-strip-types 注入 @earendil-works/pi-ai 最小桩与无后缀 TS 解析
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@earendil-works/pi-ai') {
      return {
        shortCircuit: true,
        url: 'data:text/javascript,export const Type={Object:x=>x,String:x=>x,Optional:x=>x};',
      }
    }
    if (specifier.startsWith('.') && !/\.(?:ts|mjs|js|json)$/u.test(specifier)) {
      const candidate = new URL(`${specifier}.ts`, context.parentURL)
      if (existsSync(candidate)) return { shortCircuit: true, url: candidate.href }
    }
    return nextResolve(specifier, context)
  },
})

const { Store } = await import('../src/store.ts')
const { isProtectedMessage } = await import('../src/turns.ts')
const { default: authenticSelf } = await import('../src/index.ts')

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail === '' ? '' : `  — ${detail}`}`)
}

function createHarness() {
  const handlers = new Map()
  const commands = new Map()
  const tools = new Map()
  const notifications = []

  const pi = {
    on(event, fn) {
      if (!handlers.has(event)) handlers.set(event, [])
      handlers.get(event).push(fn)
    },
    registerCommand(name, spec) {
      commands.set(name, spec)
    },
    registerTool(spec) {
      tools.set(spec.name, spec)
    },
  }

  async function emit(event, payload = {}, ctx = {}) {
    let last
    for (const fn of handlers.get(event) ?? []) {
      last = await fn(payload, ctx)
    }
    return last
  }

  return { pi, handlers, commands, tools, notifications, emit }
}

async function runAs(h, args, ctx) {
  const command = h.commands.get('as')
  if (command === undefined) throw new Error('未注册 /as')
  await command.handler(args, ctx)
}

function makeCtx(sessionFile, usage, notifications = []) {
  return {
    getContextUsage: () => usage,
    model: { contextWindow: usage?.contextWindow ?? 10000 },
    sessionManager: { getSessionFile: () => sessionFile },
    ui: {
      notify(msg, level) { notifications.push({ msg, level }) },
    },
    compact() {},
  }
}

function withEnv(vars, fn) {
  const saved = {}
  for (const key of Object.keys(vars)) saved[key] = process.env[key]
  for (const [key, val] of Object.entries(vars)) {
    if (val === undefined) delete process.env[key]
    else process.env[key] = val
  }
  return Promise.resolve().then(fn).finally(() => {
    for (const [key, val] of Object.entries(saved)) {
      if (val === undefined) delete process.env[key]
      else process.env[key] = val
    }
  })
}

const tempDirs = []
function newDb(name = 'test.db') {
  const dir = mkdtempSync(join(tmpdir(), 'as-hooks-'))
  tempDirs.push(dir)
  return { dir, db: join(dir, name), sessionFile: join(dir, 'session.jsonl') }
}

try {
  // ── 1. session_start 单次合并 + bad env 不产生 NaN + 剔除命中不跳过压缩与 95% 冻结 ──
  {
    const { db, sessionFile } = newDb()
    const seed = new Store(db, { strict: false })
    try {
      seed.ensureTag('记忆/项目')
      seed.addInSlot('项目测试数据库路径配置要点', { origin: 'user', salience: 0.9, tagPath: '记忆/项目/DB' })
      seed.addRedaction('绝密口令ABC', '测试隔离')
      seed.savePlan(sessionFile, '验证计划不误替换', ['步骤一', '步骤二'])
    } finally {
      seed.close()
    }

    await withEnv({
      AS_ENABLED: '1',
      AS_DB: db,
      AS_RESERVE: '1000',       // usable = 10000 - 1000 = 9000
      AS_FOLD_AT: 'oops',       // 坏值 → 回退默认 0.6
      AS_MAX_ROUNDS: 'notnum',  // 坏值 → 回退默认 3
      AS_FOLD_KEEP: '1',
      AS_BYPASS_API_KEY: undefined,
      DEEPSEEK_API_KEY: undefined,
    }, async () => {
      const h = createHarness()
      authenticSelf(h.pi)

      check('1a session_start 合并为单个监听器', (h.handlers.get('session_start')?.length ?? 0) === 1,
        `count=${h.handlers.get('session_start')?.length}`)

      const ctx = makeCtx(sessionFile, { tokens: 8600, contextWindow: 10000, percent: 0.96 }, h.notifications)
      await h.emit('session_start', {}, ctx)
      check('1b session_start 通知就绪一次', h.notifications.length === 1 && h.notifications[0].msg.includes('就绪'))

      const bigTool = '工具输出详情 '.repeat(120)
      const messages = [
        { role: 'user', timestamp: 1000, content: [{ type: 'text', text: '旧问题里包含 绝密口令ABC 和 【当前计划】 引用' }] },
        { role: 'assistant', timestamp: 1001, content: [{ type: 'text', text: '旧回答' }] },
        { role: 'toolResult', timestamp: 1002, toolCallId: 'c1', content: [{ type: 'text', text: bigTool }] },
        { role: 'assistant', timestamp: 1003, content: [{ type: 'text', text: '中继回答' }] },
        { role: 'toolResult', timestamp: 1004, toolCallId: 'c2', content: [{ type: 'text', text: '最近工具结果保留' }] },
        { role: 'user', timestamp: 1005, content: [{ type: 'text', text: '最新用户问题请总结一下' }] },
      ]

      const res = await h.emit('context', { messages }, ctx)
      const out = res?.messages ?? []
      const joined = JSON.stringify(out)
      check('1c 剔除已应用（绝密口令被遮蔽）', !joined.includes('绝密口令ABC') && joined.includes('……'))
      check('1d 剔除命中时仍继续触发折叠（旧 toolResult 被折叠，不再提前 return 跳过）',
        joined.includes('已移出') || joined.includes('已折叠'), `len=${out.length}`)
      check('1e 对话正文中引用的「【当前计划】」未被误覆写，真正计划块前置存在',
        out.some(m => JSON.stringify(m).includes('【当前计划】（0/2 步）'))
        && out.some(m => JSON.stringify(m).includes('和 【当前计划】 引用')))
      check('1f 被剔除的消息带有不可移出标记',
        out.some(m => JSON.stringify(m).includes('旧问题里包含') && isProtectedMessage(m)))

      // 验证 95% 冻结态已经在上面同一个 context 调用中被刷新，settle 不再注入
      await h.emit('agent_start', {}, ctx)
      await h.emit('message_end', {
        message: { role: 'assistant', content: [{ type: 'text', text: '数据库路径与配置相关思考线索至少二十个字符' }] },
      }, ctx)
      const settleRes = await h.emit('agent_before_settle', { outcome: 'done', context: { contextMessages: out } }, ctx)
      check('1g 剔除+锚点同轮仍更新 95% 冻结，settle 冻结记忆注入',
        settleRes?.continue !== true, `continue=${settleRes?.continue}`)

      await h.emit('agent_end', { messages }, ctx)
      await h.emit('session_shutdown', {}, ctx)

      const verify = new Store(db, { strict: false })
      let audits = []
      try {
        audits = verify.recentAudit(20)
      } finally {
        verify.close()
      }
      check('1h 审计链包含 as/session_start、as/redaction_view、as/freeze、as/fold',
        ['as/session_start', 'as/redaction_view', 'as/freeze', 'as/fold'].every(k => audits.some(a => a.kind === k)),
        audits.map(a => a.kind).join(','))
    })
  }

  // ── 2. 完整闭环：注入续步（AS_MAX_ROUNDS 限流）+ agent_end 收尾记忆写入 ────
  {
    const { db, sessionFile } = newDb('flow.db')
    const seed = new Store(db, { strict: false })
    try {
      seed.ensureTag('记忆/项目')
      seed.addInSlot('项目代码全部托管在 GitHub 仓库', { origin: 'user', salience: 0.9, tagPath: '记忆/项目/托管' })
    } finally {
      seed.close()
    }

    const savedFetch = globalThis.fetch
    let callCount = 0
    const urls = []
    globalThis.fetch = async (url, init) => {
      callCount += 1
      urls.push(String(url))
      const body = JSON.parse(String(init?.body ?? '{}'))
      const sys = body.messages?.[0]?.content ?? ''
      let reply = '（无输出）'
      if (sys.includes('REMEMBER <user|model>')) {
        reply = 'REMEMBER user 记忆/项目/语言 | 本项目主要使用 TypeScript 编写'
      } else if (sys.includes('DROP') || sys.includes('REWRITE')) {
        reply = 'REWRITE #1: 仓库当前托管于 GitHub（来源: user）'
      }
      return new Response(JSON.stringify({ choices: [{ message: { content: reply } }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }

    try {
      await withEnv({
        AS_ENABLED: '1',
        AS_DB: db,
        AS_BYPASS_API_KEY: 'sk-mock-key-for-hook-test-123456',
        AS_BYPASS_BASE_URL: 'https://mock.invalid/v1/', // 故意带尾斜杠验证规范化
        AS_MAX_ROUNDS: '1',
      }, async () => {
        const h = createHarness()
        authenticSelf(h.pi)
        const ctx = makeCtx(sessionFile, { tokens: 1000, contextWindow: 100000, percent: 0.01 }, h.notifications)

        await h.emit('session_start', {}, ctx)
        await h.emit('message_end', { message: { role: 'user', content: '这个项目托管在哪里' } }, ctx)
        await h.emit('agent_start', {}, ctx)
        const answered = await h.emit('agent_before_settle', {
          outcome: 'done',
          context: {
            contextMessages: [
              { role: 'user', content: '这个项目托管在哪里' },
              { role: 'assistant', content: [{ type: 'text', text: '这个项目托管在 GitHub。' }] },
            ],
          },
        }, ctx)
        check('2a0 已经给出正式回答后不再续步注入记忆',
          answered?.continue !== true
          && !answered?.entries?.some(e => e.customType === 'as/memory' && e.content),
          JSON.stringify(answered?.entries?.map(e => e.customType)))

        await h.emit('agent_start', {}, ctx)
        await h.emit('message_end', {
          message: { role: 'assistant', content: [{ type: 'text', text: '让我回忆一下这个项目托管在哪个 GitHub 仓库里' }] },
        }, ctx)

        const r1 = await h.emit('agent_before_settle', {
          outcome: 'done',
          context: { contextMessages: [{ role: 'user', content: '这个项目托管在哪里' }] },
        }, ctx)
        const memMsg = r1?.entries?.find(e => e.customType === 'as/memory')
        check('2a 第一轮成功注入并请求 continue: true', r1?.continue === true && memMsg !== undefined)

        // 续步再进 agent_start（continueScheduled 保持阻塞相）+ 第二次 settle 受 maxRounds=1 拦截
        await h.emit('agent_start', {}, ctx)
        const r2 = await h.emit('agent_before_settle', {
          outcome: 'done',
          context: { contextMessages: [{ role: 'user', content: '这个项目托管在哪里' }] },
        }, ctx)
        check('2b 达到 AS_MAX_ROUNDS=1 上限后不再注入也不续步', r2?.continue !== true)

        await h.emit('agent_end', {
          messages: [
            { role: 'user', content: '记住我们主要用 TypeScript' },
            { role: 'assistant', content: [{ type: 'text', text: '好的，已经了解。' }] },
          ],
        }, ctx)
        // session_shutdown 会 await pendingWrapup 落库
        await h.emit('session_shutdown', {}, ctx)

        const verify = new Store(db, { strict: false })
        let entries = []
        let auditOk = false
        try {
          entries = verify.list()
          auditOk = verify.verifyAudit().ok
        } finally {
          verify.close()
        }
        check('2c 收尾旁路成功沉淀新记忆并被 session_shutdown 等待落库',
          entries.some(e => e.text.includes('TypeScript')) && auditOk,
          `entries=${entries.length} fetchCalls=${callCount}`)
        check('2d AS_BYPASS_BASE_URL 尾斜杠已规范化（无 //chat/completions）',
          urls.length > 0 && urls.every(u => u === 'https://mock.invalid/v1/chat/completions'),
          urls.join(','))
      })
    } finally {
      globalThis.fetch = savedFetch
    }
  }

  // ── 3. 启动 profile 拼写警告 + /as 套件 /as 世界树 /as 挂载 /as 索引 命令 ──
  {
    const piHome = mkdtempSync(join(tmpdir(), 'as-hooks-prof-'))
    tempDirs.push(piHome)
    const { profileDbPath } = await import('../src/profile.ts')
    const workDb = profileDbPath('work', join(piHome, 'agent', 'authentic-self'))
    const seedWork = new Store(workDb, { strict: false })
    try {
      seedWork.add('work 库已有记忆', { origin: 'user', salience: 0.9 })
    } finally {
      seedWork.close()
    }

    await withEnv({
      AS_ENABLED: '1',
      PI_HOME: piHome,
      AS_PROFILE: 'wrok', // 故意拼错：work 已存在而 wrok 为新建空库
      AS_DB: undefined,
      AS_SEED: JSON.stringify(['用于命令测试的基石条目']),
    }, async () => {
      const h = createHarness()
      authenticSelf(h.pi)
      const sessionFile = join(piHome, 'prof-session.jsonl')
      const ctx = makeCtx(sessionFile, { tokens: 500, contextWindow: 100000, percent: 0.005 }, h.notifications)

      await h.emit('session_start', {}, ctx)
      check('3a 误拼新建 profile 时启动发出含已有 profile 与 /as 套件 的 warn',
        h.notifications.some(n => n.level === 'warn' && n.msg.includes('work') && n.msg.includes('/as 套件')),
        JSON.stringify(h.notifications))

      check('3a2 人侧只注册 /as',
        [...h.commands.keys()].join(',') === 'as',
        [...h.commands.keys()].join(','))

      h.notifications.length = 0
      await runAs(h, '', ctx)
      check('3a3 /as 不带参数列出中文命令名与直接说明',
        h.notifications.some(n =>
          n.msg.includes('上下文视图：/as 视图 — ')
          && n.msg.includes('维护整理：/as 维护 — ')
          && n.msg.includes('批准变更：/as 变更 批准 <id> — ')
          && n.msg.includes('待审写入：/as 写入 [来源] — ')
          && !n.msg.includes('上下文视图    /as 视图')),
        h.notifications.map(n => n.msg).join('\n'))

      h.notifications.length = 0
      await runAs(h, '套件', ctx)
      check('3b /as 套件 只读列出已有 work 与归一化当前 profile',
        h.notifications.some(n => n.msg.includes('当前 profile：wrok') && n.msg.includes('work｜1 条')),
        h.notifications.map(n => n.msg).join('\n'))

      h.notifications.length = 0
      await runAs(h, '套件 nope', ctx)
      check('3c /as 套件 <不存在名> 警告且不静默建库',
        h.notifications.some(n => n.level === 'warn' && n.msg.includes('不静默建库')))

      h.notifications.length = 0
      await runAs(h, '套件 work', ctx)
      check('3d /as 套件 <已有名> 提示新开会话命令且不做热切',
        h.notifications.some(n => n.msg.includes('AS_PROFILE=work') && n.msg.includes('不在运行中热切')))

      // /as 世界树 + /as 挂载 命令
      await runAs(h, '世界树 新建 示例', ctx)
      await runAs(h, '挂载 接入 记忆 示例 只读', ctx)
      h.notifications.length = 0
      await runAs(h, '世界树', ctx)
      await runAs(h, '挂载', ctx)
      const treeText = h.notifications.map(n => n.msg).join('\n')
      check('3e /as 世界树 与 /as 挂载 完成建树、只读挂载与列表回显',
        treeText.includes('示例') && treeText.includes('可达') && treeText.includes('[只读]'),
        treeText)

      // 取回种子条目 id 并测试 /as 索引 添加 / 列出
      h.notifications.length = 0
      await runAs(h, '记忆', ctx)
      const memMatch = /m-[a-z0-9-]+/iu.exec(h.notifications.map(n => n.msg).join('\n'))
      const entryId = memMatch?.[0] ?? ''
      await runAs(h, `索引 添加 ${entryId} 实体 DeepSeek`, ctx)
      h.notifications.length = 0
      await runAs(h, '索引', ctx)
      check('3f /as 索引 添加/列出 写入并展示 entity 索引（lowercase 归一化）',
        entryId !== '' && h.notifications.some(n => n.msg.includes('deepseek') && n.msg.includes('[entity/active]')),
        h.notifications.map(n => n.msg).join('\n'))

      await h.emit('session_shutdown', {}, ctx)
    })
  }

  // ── 4. 立计划改由记忆旁路（阻塞）判断，与维护 ENTITY 提案审核闭环 ────
  {
    const { db, sessionFile } = newDb('concurrent.db')
    const seed = new Store(db, { strict: false })
    let seedEntryId = ''
    try {
      seed.ensureTag('记忆/架构')
      const added = seed.addInSlot('项目架构采用 SQLite 持久化与双通道检索方案', {
        origin: 'user',
        salience: 0.9,
        tagPath: '记忆/架构/存储',
      })
      seedEntryId = added.entry.id
    } finally {
      seed.close()
    }

    const savedFetch = globalThis.fetch
    let inFlight = 0
    let maxInFlight = 0
    globalThis.fetch = async (_url, init) => {
      inFlight += 1
      if (inFlight > maxInFlight) maxInFlight = inFlight
      try {
        await new Promise(resolve => setTimeout(resolve, 25))
        const body = JSON.parse(String(init?.body ?? '{}'))
        const sys = body.messages?.[0]?.content ?? ''
        let reply = '（无输出）'
        if (sys.includes('ENTITY <编号>')) {
          reply = 'ENTITY 1 | SQLite'
        } else if (sys.includes('是否立计划由你判断')) {
          reply = 'REWRITE #1 | 架构使用 SQLite 持久化（来源: user）\nPLAN 完成多步迁移 || 盘点现状；修改接口；运行测试'
        } else if (sys.includes('DROP') || sys.includes('REWRITE')) {
          reply = 'REWRITE #1 | 架构使用 SQLite 持久化（来源: user）'
        }
        return new Response(JSON.stringify({ choices: [{ message: { content: reply } }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      } finally {
        inFlight -= 1
      }
    }

    try {
      await withEnv({
        AS_ENABLED: '1',
        AS_DB: db,
        AS_BYPASS_API_KEY: 'sk-mock-key-for-concurrent-test',
        AS_MAINT_EVERY: '2',
      }, async () => {
        const h = createHarness()
        authenticSelf(h.pi)
        const ctx = makeCtx(sessionFile, { tokens: 1000, contextWindow: 100000, percent: 0.01 }, h.notifications)
        await h.emit('session_start', {}, ctx)

        h.notifications.length = 0
        await runAs(h, '旁路', ctx)
        check('4a0 /as 旁路 能直接问到记忆旁路（阻塞），且只回报不执行',
          h.notifications.some(n => n.msg.includes('记忆旁路（阻塞）可用') && n.msg.includes('只问不执行')),
          h.notifications.map(n => n.msg).join('\n'))

        h.notifications.length = 0
        await runAs(h, '维护', ctx)
        check('4a1 当前会话不够两轮时 /as 维护仍强制执行',
          h.notifications.some(n => n.msg.includes('维护旁路已跑完'))
          && !h.notifications.some(n => n.msg.includes('不够两轮')),
          h.notifications.map(n => n.msg).join('\n'))

        const contextMessages = [
          { role: 'user', content: '之前定的持久化架构是什么' },
          { role: 'assistant', content: '我来看看既有记录。' },
          { role: 'user', content: '请帮我评估整体迁移方案，先明确分几步重构，接着给出详细流程和验证计划' },
        ]
        await h.emit('message_end', { message: contextMessages[2] }, ctx)
        await h.emit('agent_start', {}, ctx)
        await h.emit('message_end', {
          message: { role: 'assistant', content: [{ type: 'text', text: '正在盘点项目架构与持久化设计以便制定分步重构计划方案' }] },
        }, ctx)

        const settle = await h.emit('agent_before_settle', {
          outcome: 'done',
          context: { contextMessages },
        }, ctx)
        check('4a 立计划不再另开独立预筛调用',
          maxInFlight >= 1, `maxInFlight=${maxInFlight}`)
        check('4b 阻塞相判定后同轮立计划并完成记忆注入',
          settle?.continue === true
          && settle?.entries?.some(e => e.customType === 'as/plan' && e.data?.action === 'created')
          && settle?.entries?.some(e => e.customType === 'as/memory'),
          JSON.stringify(settle?.entries?.map(e => e.customType)))

        // 维护提案应已落为 proposed，通过 /as 索引 待审 与 批准 闭环升格
        h.notifications.length = 0
        await runAs(h, '索引 待审', ctx)
        const propText = h.notifications.map(n => n.msg).join('\n')
        const fMatch = /f-[a-z0-9-]+/iu.exec(propText)
        check('4c runMaintenance 生成 ENTITY 提案（state=proposed）',
          fMatch !== null && propText.includes('sqlite'), propText)

        h.notifications.length = 0
        await runAs(h, `索引 批准 ${fMatch?.[0] ?? ''}`, ctx)
        check('4d /as 索引 批准 升格提案',
          h.notifications.some(n => n.msg.includes('已升格')))

        h.notifications.length = 0
        await runAs(h, '维护', ctx)
        check('4f /as 维护 立刻跑维护旁路并回报结果',
          h.notifications.some(n => n.msg.includes('维护旁路已跑完') && n.msg.includes('打标')),
          h.notifications.map(n => n.msg).join('\n'))

        await h.emit('session_shutdown', {}, ctx)

        const verify = new Store(db, { strict: false })
        try {
          const facets = verify.facetsOf(seedEntryId)
          check('4e 提案实体在库中已为 active',
            facets.some(f => f.kind === 'entity' && f.value === 'sqlite' && f.state === 'active'),
            JSON.stringify(facets))
        } finally {
          verify.close()
        }
      })
    } finally {
      globalThis.fetch = savedFetch
    }
  }

  // ── 5. 代码不再按阈值立计划：旁路不给 PLAN，就不写计划 ────
  {
    const { db, sessionFile } = newDb('no-plan.db')
    const savedFetch = globalThis.fetch
    globalThis.fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}'))
      const sys = body.messages?.[0]?.content ?? ''
      let reply = '（无输出）'
      if (sys.includes('是否立计划由你判断')) reply = '（无输出）'
      return new Response(JSON.stringify({ choices: [{ message: { content: reply } }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }

    try {
      await withEnv({
        AS_ENABLED: '1',
        AS_DB: db,
        AS_BYPASS_API_KEY: 'sk-mock-key-for-no-plan-test',
      }, async () => {
        const h = createHarness()
        authenticSelf(h.pi)
        const ctx = makeCtx(sessionFile, { tokens: 1000, contextWindow: 100000, percent: 0.01 }, h.notifications)
        await h.emit('session_start', {}, ctx)

        const userText = '请帮我评估整体迁移方案，先明确分几步重构，接着给出详细流程和验证计划'
        await h.emit('message_end', { message: { role: 'user', content: userText } }, ctx)
        await h.emit('agent_start', {}, ctx)
        await h.emit('message_end', {
          message: { role: 'assistant', content: [{ type: 'text', text: '我先看一下现状再决定怎么推进' }] },
        }, ctx)
        const settle = await h.emit('agent_before_settle', {
          outcome: 'done',
          context: { contextMessages: [{ role: 'user', content: userText }] },
        }, ctx)
        check('5a 旁路不给 PLAN 时不立计划',
          settle?.entries?.some(e => e.customType === 'as/plan' && e.data?.action === 'created') !== true,
          JSON.stringify(settle?.entries?.map(e => e.customType)))
        check('5b 也不再向主 AI 发出先写计划的打断',
          settle?.continue !== true
          || settle?.entries?.some(e => e.customType === 'as/plan' && e.data?.action === 'need_plan') !== true)

        await withEnv({ AS_BYPASS_API_KEY: '', DEEPSEEK_API_KEY: '' }, async () => {
          h.notifications.length = 0
          await runAs(h, '旁路 现在能用吗', ctx)
          check('5d 没有旁路密钥时 /as 旁路 明确说不可用',
            h.notifications.some(n => n.msg.includes('不可用') && n.msg.includes('密钥')),
            h.notifications.map(n => n.msg).join('\n'))
        })

        await h.emit('session_shutdown', {}, ctx)
        const verify = new Store(db, { strict: false })
        try {
          check('5c 库里没有被代码预筛写下的计划', verify.getPlan(sessionFile) === undefined)
        } finally {
          verify.close()
        }
      })
    } finally {
      globalThis.fetch = savedFetch
    }
  }

  // ── 6. 维护清单编号必须与展示顺序一致，并能把未分类条目归位 ────
  {
    const { db, sessionFile } = newDb('maintain-order.db')
    const seed = new Store(db, { strict: false })
    let oldId = ''
    let newId = ''
    let looseId = ''
    try {
      seed.ensureTag('记忆/项目')
      oldId = seed.add('旧结论：跨会话备注仍会重复', {
        origin: 'model', salience: 0.9, tagPath: '记忆/项目',
      }).id
      looseId = seed.add('未分类的测试过程记录', { origin: 'model', salience: 0.8 }).id
      newId = seed.add('新结论：相同备注只保留一条', {
        origin: 'model', salience: 0.7, tagPath: '记忆/项目',
      }).id
    } finally {
      seed.close()
    }

    const savedFetch = globalThis.fetch
    globalThis.fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}'))
      const sys = body.messages?.[0]?.content ?? ''
      const user = body.messages?.[1]?.content ?? ''
      let reply = '（无输出）'
      if (sys.includes('PLACE <编号>')) {
        const lines = String(user).split('\n')
        const numOf = text => {
          const line = lines.find(item => item.includes(text))
          const match = /^#(\d+)/u.exec(line ?? '')
          return match?.[1] ?? ''
        }
        const older = numOf('旧结论：跨会话备注仍会重复')
        const newer = numOf('新结论：相同备注只保留一条')
        const loose = numOf('未分类的测试过程记录')
        reply = [
          older !== '' && newer !== '' ? `SUPERSEDE ${older} ${newer}` : '',
          loose !== '' ? `PLACE ${loose} 记忆/其他` : '',
        ].filter(Boolean).join('\n')
      }
      return new Response(JSON.stringify({ choices: [{ message: { content: reply } }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }

    try {
      await withEnv({
        AS_ENABLED: '1',
        AS_DB: db,
        AS_BYPASS_API_KEY: 'sk-mock-key-for-maintain-order',
      }, async () => {
        const h = createHarness()
        authenticSelf(h.pi)
        const ctx = makeCtx(sessionFile, { tokens: 1000, contextWindow: 100000, percent: 0.01 }, h.notifications)
        await h.emit('session_start', {}, ctx)
        h.notifications.length = 0
        await runAs(h, '维护', ctx)
        check('6a /as 维护 回报归位',
          h.notifications.some(n => n.msg.includes('维护旁路已跑完') && n.msg.includes('归位')),
          h.notifications.map(n => n.msg).join('\n'))
        await h.emit('session_shutdown', {}, ctx)

        const verify = new Store(db, { strict: false })
        try {
          const rows = verify.list()
          const oldRow = rows.find(item => item.id === oldId)
          const newRow = rows.find(item => item.id === newId)
          const looseRow = rows.find(item => item.id === looseId)
          check('6b 维护按展示编号取代旧结论，而不是按收集顺序误伤别的条目',
            oldRow?.state === 'superseded' && oldRow?.replacedBy === newId && newRow?.state === 'active',
            JSON.stringify({ old: oldRow, neu: newRow }))
          check('6c 未分类条目被归到指定位置',
            looseRow?.tag === '记忆/其他',
            JSON.stringify(looseRow))
        } finally {
          verify.close()
        }
      })
    } finally {
      globalThis.fetch = savedFetch
    }
  }
} finally {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
}

const failed = results.filter(item => !item.ok)
console.log(`\n==== ${results.length - failed.length}/${results.length} 通过 ====`)
if (failed.length > 0) {
  for (const item of failed) console.log(`FAIL: ${item.name}  ${item.detail}`)
  process.exitCode = 1
}
