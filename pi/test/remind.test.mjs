// 预约想起：到时再想起、遇到某事再想起。当场调出仍然保留。
// 跑法：cd pi && node --experimental-strip-types --no-warnings test/remind.test.mjs

import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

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

const intent = await import('../src/intent.ts')
const { render } = await import('../src/inject.ts')
const { Store } = await import('../src/store.ts')
const { default: authenticSelf } = await import('../src/index.ts')

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail === '' ? '' : `  — ${detail}`}`)
}

function createHarness() {
  const handlers = new Map()
  const tools = new Map()
  const pi = {
    on(event, fn) {
      if (!handlers.has(event)) handlers.set(event, [])
      handlers.get(event).push(fn)
    },
    registerCommand() {},
    registerTool(spec) {
      tools.set(spec.name, spec)
    },
  }
  async function emit(event, payload = {}, ctx = {}) {
    let last
    for (const fn of handlers.get(event) ?? []) last = await fn(payload, ctx)
    return last
  }
  return { pi, tools, emit }
}

function makeCtx(sessionFile) {
  return {
    getContextUsage: () => ({ tokens: 100, contextWindow: 100000, percent: 0.01 }),
    model: { contextWindow: 100000 },
    sessionManager: { getSessionFile: () => sessionFile },
    ui: { notify() {} },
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

const NOW = new Date(2026, 11, 25, 10, 0, 0, 0).getTime()

// ── 1. 解析：当场想起与两种预约 ──────────────────────────────────────────
{
  check('1a 当场想起仍是 REMIND', intent.parseIntent('REMIND 2').kind === 'remind')
  const at = intent.parseIntent('REMIND_AT #1 | 明天')
  check('1b 到时再想起', at.kind === 'remind_at' && at.index === 1 && at.when === '明天')
  const when = intent.parseIntent('REMIND_WHEN 3 | Redis')
  check('1c 遇到某事再想起', when.kind === 'remind_when' && when.index === 3 && when.cue === 'Redis')
  check('1d 提示词写了两种预约',
    intent.INTENT_RULES.includes('REMIND_AT') && intent.INTENT_RULES.includes('REMIND_WHEN'))
}

// ── 2. 时间说法收成绝对时刻；认不出不猜 ────────────────────────────────
{
  const tomorrow = intent.resolveRemindAt('明天', NOW)
  const tomorrowStart = new Date(2026, 11, 26, 0, 0, 0, 0).getTime()
  check('2a 明天 → 第二天开始', tomorrow?.dueAt === tomorrowStart && tomorrow.label === '明天',
    String(tomorrow?.dueAt))
  const dated = intent.resolveRemindAt('2026-12-28', NOW)
  check('2b 具体日期', dated?.label === '2026-12-28')
  const later = intent.resolveRemindAt('3天后', NOW)
  check('2c 三天后', later?.dueAt === new Date(2026, 11, 28, 0, 0, 0, 0).getTime())
  check('2d 认不出的说法不猜', intent.resolveRemindAt('有空的时候', NOW) === undefined)
  check('2e 线索命中不看空白和大小写', intent.cueHits('Redis', '我们再谈 redis 缓存') === true)
  check('2f 线索太短不命中', intent.cueHits('的', '说的是这件事') === false)
}

// ── 3. 存储：记下、到期、命中、兑现 ──────────────────────────────────────
{
  const s = new Store(':memory:', { strict: false })
  const entry = s.add('缓存选型用 Redis', { origin: 'user', salience: 0.8 })
  const atId = s.addRemind({ entryId: entry.id, kind: 'at', dueAt: NOW + 1000, say: '明天再想起缓存' })
  const whenId = s.addRemind({ entryId: entry.id, kind: 'when', cue: 'Redis', say: '再谈到 Redis 时想起' })
  check('3a 两条预约都能记下', typeof atId === 'string' && typeof whenId === 'string')
  check('3b 未到期且无线索 → 不浮现', s.dueReminds(NOW, '今天先谈部署').length === 0)
  check('3c 到期后浮现到时那条',
    s.dueReminds(NOW + 2000, '今天先谈部署').some(item => item.id === atId))
  check('3d 线索命中后浮现遇到那条',
    s.dueReminds(NOW, '刚才说到 Redis').some(item => item.id === whenId))
  check('3e 兑现后不再浮现', s.fulfillRemind(atId) === true
    && s.dueReminds(NOW + 2000, '刚才说到 Redis').every(item => item.id !== atId))
  s.suppress(entry.id)
  check('3f 条目被淡化后，预约不再浮现', s.dueReminds(NOW + 2000, '刚才说到 Redis').length === 0)
  check('3g 淡化后的预约算过期', s.staleReminds().includes(whenId))
  s.close()
}

// ── 4. 注入行标明这是预约浮现 ────────────────────────────────────────────
{
  const text = render([{
    text: '缓存选型用 Redis', origin: 'user', confidence: 0.9, tStart: NOW, scheduled: true,
  }], 1)
  check('4a 预约行带「记忆·预约」', text.includes('记忆·预约'), text.split('\n').pop())
  const plain = render([{ text: '缓存选型用 Redis', origin: 'user', confidence: 0.9, tStart: NOW }], 1)
  check('4b 普通召回行不带预约标记', plain.includes('记忆·预约') === false)
}

// ── 5. 工具记下预约；到期或线索命中后由系统注入 ─────────────────────────
{
  const dir = mkdtempSync(join(tmpdir(), 'as-remind-'))
  const db = join(dir, 'remind.db')
  const sessionFile = join(dir, 'session.jsonl')
  const seed = new Store(db, { strict: false })
  let entryId = ''
  try {
    entryId = seed.add('缓存选型用 Redis，并且要求能在断网时继续跑', { origin: 'user', salience: 0.9 }).id
  } finally {
    seed.close()
  }

  const savedFetch = globalThis.fetch
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? '{}'))
    const sys = body.messages?.[0]?.content ?? ''
    let reply = '（无输出）'
    if (sys.includes('是否立计划由你判断') || sys.includes('该想起什么')) {
      const user = String(body.messages?.[1]?.content ?? '')
      const thought = user.split('【上一次的回答')[0] ?? user
      if (thought.includes('我想明天')) reply = 'REMIND_AT #1 | 明天'
      else if (thought.includes('我想再谈到')) reply = 'REMIND_WHEN #1 | Redis'
      else if (thought.includes('我现在想起')) reply = 'REMIND #1'
      else reply = ''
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
      AS_BYPASS_API_KEY: 'sk-mock-key-for-remind-test-123456',
      AS_BYPASS_BASE_URL: 'https://mock.invalid/v1',
    }, async () => {
      const h = createHarness()
      authenticSelf(h.pi)
      const ctx = makeCtx(sessionFile)
      await h.emit('session_start', {}, ctx)
      await h.emit('agent_start', {}, ctx)

      const memory = h.tools.get('AS-Memory')
      check('5a 注册了 AS-Memory 触发器', memory !== undefined)
      check('5b 触发器不再要求说明忘掉或修正',
        String(memory.description).includes('刚才想到') && !String(memory.description).includes('忘记、修正'))

      await memory.execute('t1', {})
      await h.emit('message_end', {
        message: { role: 'assistant', content: [{ type: 'text', text: '我想明天再想起缓存选型那件事，这段思考足够二十个字' }] },
      }, ctx)
      const settleAt = await h.emit('agent_before_settle', {
        outcome: 'done',
        context: { contextMessages: [{ role: 'user', content: '明天再想起缓存选型那件事' }] },
      }, ctx)
      check('5c 到时预约当场不调出，只记下',
        settleAt?.entries?.some(e => e.customType === 'as/intent' && e.data?.kind === 'remind_at'),
        JSON.stringify(settleAt?.entries?.map(e => e.customType)))

      await h.emit('agent_start', {}, ctx)
      await memory.execute('t2', {})
      await h.emit('message_end', {
        message: { role: 'assistant', content: [{ type: 'text', text: '我想再谈到 Redis 时想起缓存选型，这段思考足够二十个字' }] },
      }, ctx)
      const settleWhen = await h.emit('agent_before_settle', {
        outcome: 'done',
        context: { contextMessages: [{ role: 'user', content: '再谈到 Redis 时想起缓存选型' }] },
      }, ctx)
      check('5d 线索预约当场不调出，只记下',
        settleWhen?.entries?.some(e => e.customType === 'as/intent' && e.data?.kind === 'remind_when'),
        JSON.stringify(settleWhen?.entries?.map(e => e.customType)))

      await h.emit('agent_start', {}, ctx)
      await memory.execute('t3', {})
      await h.emit('message_end', {
        message: { role: 'assistant', content: [{ type: 'text', text: '我现在想起缓存选型，这段思考足够二十个字' }] },
      }, ctx)
      const settleNow = await h.emit('agent_before_settle', {
        outcome: 'done',
        context: { contextMessages: [{ role: 'user', content: '现在想起缓存选型' }] },
      }, ctx)
      const nowInject = settleNow?.entries?.find(e => e.customType === 'as/memory')
      check('5e 当场想起仍然可用',
        settleNow?.entries?.some(e => e.customType === 'as/intent' && e.data?.kind === 'remind')
        || (typeof nowInject?.content === 'string' && nowInject.content.includes('缓存选型用 Redis')),
        JSON.stringify(settleNow?.entries?.map(e => e.customType)))

      const verifyPending = new Store(db, { strict: false })
      let pending = []
      try {
        pending = verifyPending.listReminds('pending')
      } finally {
        verifyPending.close()
      }
      check('5f 两条预约都还在等待', pending.length === 2, `pending=${pending.length}`)

      // 把到时预约改成已经到期，再走一轮 settle，应注入并标明预约
      const prep = new Store(db, { strict: false })
      try {
        const at = prep.listReminds('pending').find(item => item.kind === 'at')
        prep.db.prepare('UPDATE scheduled_remind SET due_at = ? WHERE id = ?').run(Date.now() - 1000, at.id)
      } finally {
        prep.close()
      }

      await h.emit('message_end', { message: { role: 'user', content: '今天先把部署做完' } }, ctx)
      await h.emit('agent_start', {}, ctx)
      await h.emit('message_end', {
        message: { role: 'assistant', content: [{ type: 'text', text: '我先把眼前这件事情想清楚，这段思考足够二十个字' }] },
      }, ctx)
      const settleDue = await h.emit('agent_before_settle', {
        outcome: 'done',
        context: { contextMessages: [{ role: 'user', content: '今天先把部署做完' }] },
      }, ctx)
      const dueInject = settleDue?.entries?.find(e => e.customType === 'as/memory')
      check('5g 到期后系统注入预约内容',
        typeof dueInject?.content === 'string' && dueInject.content.includes('缓存选型用 Redis'),
        String(dueInject?.content ?? '').slice(0, 80))
      check('5h 注入行标明这是预约浮现',
        typeof dueInject?.content === 'string' && dueInject.content.includes('记忆·预约'))
      check('5i 到期浮现留下审计',
        settleDue?.entries?.some(e => e.customType === 'as/remind' && e.data?.mode === 'due'))

      await h.emit('agent_end', {
        messages: [
          { role: 'user', content: '今天先把部署做完' },
          { role: 'assistant', content: [{ type: 'text', text: '好的，先做部署。' }] },
        ],
      }, ctx)

      await h.emit('agent_start', {}, ctx)
      await h.emit('message_end', {
        message: { role: 'user', content: '我们再谈到 Redis 的时候把上次的结论找回来' },
      }, ctx)
      await h.emit('message_end', {
        message: { role: 'assistant', content: [{ type: 'text', text: '我在想上次关于缓存和断网运行的约定，这段思考足够二十个字' }] },
      }, ctx)
      const settleCue = await h.emit('agent_before_settle', {
        outcome: 'done',
        context: { contextMessages: [{ role: 'user', content: '我们再谈到 Redis 的时候把上次的结论找回来' }] },
      }, ctx)
      const cueInject = settleCue?.entries?.find(e => e.customType === 'as/memory')
      check('5j 线索命中后系统注入预约内容',
        typeof cueInject?.content === 'string' && cueInject.content.includes('记忆·预约')
        && cueInject.content.includes('缓存选型用 Redis'),
        String(cueInject?.content ?? '').slice(0, 80))

      await h.emit('session_shutdown', {}, ctx)

      const verify = new Store(db, { strict: false })
      try {
        check('5k 两条预约都已兑现', verify.listReminds('pending').length === 0
          && verify.listReminds('done').length === 2,
          `pending=${verify.listReminds('pending').length} done=${verify.listReminds('done').length}`)
        check('5l 审计链仍完整', verify.verifyAudit().ok === true)
        check('5m 主 AI 回执里没有内部编号',
          !String(settleAt?.entries?.find(e => e.customType === 'as/memory')?.content ?? '').includes(entryId))
      } finally {
        verify.close()
      }
    })
  } finally {
    globalThis.fetch = savedFetch
    rmSync(dir, { recursive: true, force: true })
  }
}

const failed = results.filter(item => !item.ok)
console.log(`\n==== ${results.length - failed.length}/${results.length} 通过 ====`)
if (failed.length > 0) {
  for (const item of failed) console.log(`FAIL: ${item.name}  ${item.detail}`)
  process.exitCode = 1
}
