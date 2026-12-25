// 本轮推进项：计划、召回线索、归档备注与索引、回执、显著性、维护取样、黑盒措辞、上级前提
// 跑法：cd pi && node --experimental-strip-types --no-warnings test/advance.test.mjs

const plan = await import('../src/plan.ts')
const { Store } = await import('../src/store.ts')
const { renderAnchors } = await import('../src/anchors.ts')
const { render } = await import('../src/inject.ts')
const { scoreSalience } = await import('../src/salience.ts')

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail === '' ? '' : `  — ${detail}`}`)
}

// ── 1. 复杂请求识别不再只靠步骤词 ────────────────────────────────────────
{
  check('1a 短闲聊不复杂', plan.looksComplex('你好') === false)
  check('1b 两个问句算复杂', plan.looksComplex('这个接口为什么会超时？缓存要不要一起改？') === true)
  check('1c 长请求即使没有步骤词也算复杂',
    plan.looksComplex('请把当前服务的部署方式、回滚办法、监控缺口和值班安排一次性讲清楚，并说明现在最该先处理哪一件，同时给出今晚能不能上线的判断。') === true)
  check('1d 旧的步骤词路径仍算复杂',
    plan.looksComplex('请帮我评估整体迁移方案，先明确分几步重构，接着给出详细流程和验证计划') === true)
}

// ── 2. 显著性：判用只记次数，未用也记账 ──────────────────────────────────
{
  const s = new Store(':memory:', { strict: false })
  const used = s.add('被用上的一条记忆内容', { origin: 'user' })
  const unused = s.add('展示了但没用上的一条', { origin: 'user' })
  const before = s.getEntry(used.id).salience
  s.touch(used.id)
  const afterTouch = s.getEntry(used.id)
  check('2a 判用后次数加一', afterTouch.useCount === 1 || s.db.prepare('SELECT use_count FROM memory_entry WHERE id = ?').get(used.id).use_count === 1)
  check('2b 判用后立刻按完整规则重算', afterTouch.salience !== before || afterTouch.salience > 0.45)

  s.markUnused(unused.id)
  const unusedRow = s.db.prepare('SELECT unused_count, salience FROM memory_entry WHERE id = ?').get(unused.id)
  check('2c 注入未用会单独记账', Number(unusedRow.unused_count) === 1, `unused=${unusedRow.unused_count}`)
  const scored = scoreSalience({
    origin: 'user', useCount: 0, unusedCount: 3, tStart: Date.now(), trust: 0.9,
  })
  const baseline = scoreSalience({
    origin: 'user', useCount: 0, unusedCount: 0, tStart: Date.now(), trust: 0.9,
  })
  check('2d 未用次数会把分数往下拉', scored.score < baseline.score, `${scored.score} < ${baseline.score}`)

  for (let i = 0; i < 5; i += 1) s.add(`较早但仍有效的记忆 ${i} 内容足够长`, { origin: 'user' })
  const all = s.rescore()
  check('2e 完整重算覆盖全部仍有效记忆', all.scanned === s.list().filter(e => e.state === 'active').length,
    `scanned=${all.scanned}`)
  s.close()
}

// ── 3. 上级前提 ──────────────────────────────────────────────────────────
{
  const s = new Store(':memory:', { strict: false })
  s.ensureTag('记忆/工作')
  s.ensureTag('记忆/工作/机制')
  s.ensureTag('记忆/工作/机制/接口')
  s.addInSlot('工作上的总前提是先保证可回滚', { origin: 'user', tagPath: '记忆/工作/机制' })
  s.addInSlot('接口超时先看缓存', { origin: 'user', tagPath: '记忆/工作/机制/接口' })
  const premises = s.parentPremises('记忆/工作/机制/接口')
  check('3a 具体记忆能带上上级前提', premises.some(entry => entry.text.includes('可回滚')),
    premises.map(e => e.text).join('|'))
  s.close()
}

// ── 4. 黑盒措辞：锚点不再露出内部层名 ────────────────────────────────────
{
  const text = renderAnchors([{ level: 'L1', text: '用户住在杭州' }, { level: 'L2', text: '先给结论' }])
  check('4a 锚点用平常话', text.includes('【核心原则】') && text.includes('【长期事实】') && text.includes('【表达风格】'))
  check('4b 不再写 L0/L1/L2', !text.includes('【L0') && !text.includes('【L1') && !text.includes('【L2'))
  check('4c 提醒复杂事先想步骤', text.includes('复杂的事'))
  const line = render([{ text: '接口超时先看缓存', origin: 'user', confidence: 0.9, tStart: Date.now(), premise: true }], 1)
  check('4d 上级前提有单独标记', line.includes('记忆·前提'))
}

// ── 5. 短时间多次身份修改会计数 ──────────────────────────────────────────
{
  const s = new Store(':memory:', { strict: false })
  const anchorId = s.addAnchor('称呼用零伊', { origin: 'human' })
  s.addChange({ kind: 'revise', anchorId, newText: '称呼用零', reason: '为什么现在改：用户要求；不改会怎样：继续冲突；会导致什么：自称改变' })
  s.addChange({ kind: 'revise', anchorId, newText: '称呼用零号', reason: '为什么现在改：再次要求；不改会怎样：仍然冲突；会导致什么：自称再改' })
  check('5a 半小时内能数到多次申请', s.recentChangeCount(30 * 60_000) >= 2)
  s.close()
}

const failed = results.filter(item => !item.ok)
console.log(`\n==== ${results.length - failed.length}/${results.length} 通过 ====`)
if (failed.length > 0) {
  for (const item of failed) console.log(`FAIL: ${item.name}  ${item.detail}`)
  process.exitCode = 1
}
