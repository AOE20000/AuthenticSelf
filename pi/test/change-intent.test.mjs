// 大改前主 AI 自己反思：缺关键项不受理，旁路不得代写理由。
// 跑法：cd pi && node --experimental-strip-types --no-warnings test/change-intent.test.mjs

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
const approve = await import('../src/approve.ts')
const { Store } = await import('../src/store.ts')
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
    for (const fn of handlers.get(event) ?? []) last = await fn(payload, ctx)
    return last
  }
  return { pi, handlers, commands, tools, emit }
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

const FULL = {
  why: '用户明确要求以后改用这个称呼',
  ifnot: '继续用旧称呼会和已经确认的约定冲突',
  conseq: '以后对话里的自称会跟着改，旧称呼不再作为当前身份',
}

// ── 1. 缺关键项不受理 ────────────────────────────────────────────────────
{
  const missingWhy = intent.admitChangeReflection({ ...FULL, why: '' })
  check('1a 缺「为什么现在改」不受理', missingWhy.ok === false && missingWhy.message.includes('为什么现在改'))

  const missingIfnot = intent.admitChangeReflection({ ...FULL, ifnot: '   ' })
  check('1b 缺「不改会怎样」不受理', missingIfnot.ok === false && missingIfnot.message.includes('不改会怎样'))

  const missingConseq = intent.admitChangeReflection({ why: FULL.why, ifnot: FULL.ifnot })
  check('1c 缺「会导致什么」不受理', missingConseq.ok === false && missingConseq.message.includes('会导致什么'))

  const tooShort = intent.admitChangeReflection({ ...FULL, why: '要改' })
  check('1d 单项过短视为未写清', tooShort.ok === false && tooShort.message.includes('为什么现在改'))

  const oldBlob = intent.admitChangeReflection({ why: '因为现在必须改掉这个称呼了' })
  check('1e 只给一段旧式理由、缺另外两项 → 不受理',
    oldBlob.ok === false && oldBlob.message.includes('不改会怎样') && oldBlob.message.includes('会导致什么'))

  const ok = intent.admitChangeReflection(FULL)
  check('1f 三项齐全才受理', ok.ok === true
    && ok.reflection.WHY === FULL.why
    && ok.reflection.IFNOT === FULL.ifnot
    && ok.reflection.CONSEQ === FULL.conseq)
  check('1g 受理后的理由由三项拼成，不再另写',
    ok.ok === true && ok.reason.includes(FULL.why) && ok.reason.includes(FULL.ifnot) && ok.reason.includes(FULL.conseq))
}

// ── 2. 旁路只标准化，不代写理由 ──────────────────────────────────────────
{
  check('2a 标准化提示词不再要求代写反思',
    !intent.CHANGE_RULES.includes('十条反思')
    && !intent.CHANGE_RULES.includes('WHY <')
    && intent.CHANGE_RULES.includes('不要补写'))

  const parsed = intent.parseChange([
    'CHANGE #1 | 称呼改为零',
    'WHY 这是旁路代写的理由，不该被采用',
    'IFNOT 旁路也不该写不改会怎样',
    'CONSEQ 旁路也不该写后果',
    'NORMALIZED 改称呼 → CHANGE 1',
  ].join('\n'))
  check('2b 仍能解析改哪条、改成什么', parsed.index === 1 && parsed.newText === '称呼改为零')
  check('2c 旁路写出的反思行被丢掉', parsed.reflection === undefined)
  check('2d 标准化映射仍保留', parsed.normalized === '改称呼 → CHANGE 1')

  const none = intent.parseChange('NONE')
  check('2e 对不上号仍返回空', none.index === undefined && none.newText === undefined)
}

// ── 3. 审批者只看主 AI 自己写下的反思，不看对话原文 ─────────────────────
{
  const input = approve.buildApproverInput({
    say: '把称呼改成零',
    reflection: { WHY: FULL.why, IFNOT: FULL.ifnot, CONSEQ: FULL.conseq },
    oldText: '称呼用零伊',
    newText: '称呼用零',
    history: [],
  })
  check('3a 审批输入含主 AI 自己写的三项',
    input.includes(FULL.why) && input.includes(FULL.ifnot) && input.includes(FULL.conseq))
  check('3b 审批输入不含对话原文标记', !input.includes('对话原文测试句XYZ'))
  check('3c 任务书仍声明看不到对话原文', approve.APPROVER_PROMPT.includes('看不到对话原文'))
  check('3d 缺关键项时审批者应要求澄清',
    approve.APPROVER_PROMPT.includes('为什么现在改') && approve.APPROVER_PROMPT.includes('不改会怎样'))
}

// ── 4. 冷却、人工批准、撤销仍按原规则 ────────────────────────────────────
{
  const s = new Store(':memory:', { strict: false })
  const anchorId = s.addAnchor('称呼用零伊', { origin: 'human' })
  const changeId = s.addChange({
    kind: 'revise',
    anchorId,
    newText: '称呼用零',
    reason: '为什么现在改：用户明确要求以后改用这个称呼；不改会怎样：会和约定冲突；会导致什么：自称跟着改',
    reflection: { WHY: FULL.why, IFNOT: FULL.ifnot, CONSEQ: FULL.conseq },
  })
  check('4a 申请能记下', typeof changeId === 'string')

  s.judgeChange(changeId, 'approve', '只改称呼措辞', {
    risk: 'major',
    applyAt: Date.now() + 60_000,
    applyTurn: 2,
  })
  check('4b 冷却未到：时间不够不落库', s.dueChanges(Date.now(), 2).length === 0)
  check('4c 冷却未到：轮次不够不落库', s.dueChanges(Date.now() + 120_000, 1).length === 0)
  check('4d 时间和轮次都够才进入待落库', s.dueChanges(Date.now() + 120_000, 2).length === 1)

  const s2 = new Store(':memory:', { strict: false })
  const a2 = s2.addAnchor('先给结论', { origin: 'human' })
  const c2 = s2.addChange({
    kind: 'revise',
    anchorId: a2,
    newText: '先给结论再给过程',
    reason: '为什么现在改：用户明确要求先给结论；不改会怎样：回答顺序继续反着来；会导致什么：以后都先给结论',
  })
  check('4e 人工批准立刻生效', s2.decideChange(c2, 'approve') === true
    && s2.listAnchors().some(anchor => anchor.text === '先给结论再给过程'))
  check('4f 人工撤销后回到旧说法', s2.decideChange(c2, 'revoke') === true
    && s2.listAnchors().some(anchor => anchor.text === '先给结论'))
  s.close()
  s2.close()
}

// ── 5. 工具入口：缺项不提交；旁路代写的理由不会入库 ─────────────────────
{
  const dir = mkdtempSync(join(tmpdir(), 'as-change-'))
  const db = join(dir, 'change.db')
  const sessionFile = join(dir, 'session.jsonl')
  const seed = new Store(db, { strict: false })
  try {
    seed.addAnchor('称呼用零伊', { origin: 'human' })
  } finally {
    seed.close()
  }

  const savedFetch = globalThis.fetch
  const bodies = []
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? '{}'))
    bodies.push(body)
    const sys = body.messages?.[0]?.content ?? ''
    let reply = '（无输出）'
    if (sys.includes('审批者')) {
      reply = 'VERDICT approve\nREASON 只改称呼措辞\nRISK routine\nNORMALIZED 称呼 → 零'
    } else if (sys.includes('长期设定')) {
      reply = [
        'CHANGE #1 | 称呼用零',
        'WHY 旁路代写的为什么现在改',
        'IFNOT 旁路代写的不改会怎样',
        'CONSEQ 旁路代写的会导致什么',
        'NORMALIZED 改称呼 → CHANGE 1',
      ].join('\n')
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
      AS_BYPASS_API_KEY: 'sk-mock-key-for-change-test-123456',
      AS_BYPASS_BASE_URL: 'https://mock.invalid/v1',
    }, async () => {
      const h = createHarness()
      authenticSelf(h.pi)
      const ctx = makeCtx(sessionFile)
      await h.emit('session_start', {}, ctx)
      await h.emit('message_end', {
        message: { role: 'user', content: '对话原文测试句XYZ，请把称呼改掉' },
      }, ctx)

      const change = h.tools.get('change')
      check('5a 注册了 change 工具', change !== undefined)
      check('5b 工具说明要求自己写清三项',
        String(change.description).includes('为什么现在改')
        && String(change.description).includes('不改会怎样')
        && String(change.description).includes('会导致什么'))

      const rejected = await change.execute('t1', { say: '把称呼改成零', why: FULL.why })
      const rejectedText = rejected.content?.[0]?.text ?? ''
      check('5c 缺项时工具直接不受理', rejectedText.includes('申请不受理') && rejectedText.includes('不改会怎样'))
      check('5d 缺项时不调用旁路', bodies.length === 0, `fetch=${bodies.length}`)

      const accepted = await change.execute('t2', { say: '把称呼改成零', ...FULL })
      const acceptedText = accepted.content?.[0]?.text ?? ''
      check('5e 三项齐全后可以提交', acceptedText.includes('已经受理'), acceptedText)
      check('5f 标准化和审批各走一次旁路', bodies.length === 2, `fetch=${bodies.length}`)

      const standardizeUser = String(bodies[0]?.messages?.[1]?.content ?? '')
      const standardizeSys = String(bodies[0]?.messages?.[0]?.content ?? '')
      check('5g 标准化旁路看到主 AI 自己写的三项',
        standardizeUser.includes(FULL.why) && standardizeUser.includes(FULL.ifnot) && standardizeUser.includes(FULL.conseq))
      check('5h 标准化提示词禁止代写理由', standardizeSys.includes('不要补写'))

      const approverUser = String(bodies[1]?.messages?.[1]?.content ?? '')
      const approverSys = String(bodies[1]?.messages?.[0]?.content ?? '')
      check('5i 审批者看到主 AI 自己写的三项',
        approverUser.includes(`WHY: ${FULL.why}`)
        && approverUser.includes(`IFNOT: ${FULL.ifnot}`)
        && approverUser.includes(`CONSEQ: ${FULL.conseq}`))
      check('5j 审批者看不到旁路代写的理由', !approverUser.includes('旁路代写的为什么现在改'))
      check('5k 审批者看不到对话原文', !approverUser.includes('对话原文测试句XYZ') && approverSys.includes('看不到对话原文'))

      await h.emit('session_shutdown', {}, ctx)

      const verify = new Store(db, { strict: false })
      try {
        const pending = verify.listChanges()
        const row = pending[0]
        check('5l 入库反思来自主 AI，不是旁路代写',
          row?.reflection?.WHY === FULL.why
          && row?.reflection?.IFNOT === FULL.ifnot
          && row?.reflection?.CONSEQ === FULL.conseq
          && !JSON.stringify(row?.reflection ?? {}).includes('旁路代写'))
        check('5m 缺项那次没有留下申请', pending.length === 1, `count=${pending.length}`)
        check('5n 审计链仍完整', verify.verifyAudit().ok === true)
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
