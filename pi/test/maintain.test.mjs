// 维护旁路：清单编号、归位解析、已有记忆改挂位置
// 跑法：cd pi && node --experimental-strip-types --no-warnings test/maintain.test.mjs

const { orderMemoryList, parseMaintenance, renderMemoryList } = await import('../src/maintain.ts')
const { Store } = await import('../src/store.ts')

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail === '' ? '' : `  — ${detail}`}`)
}

{
  const listed = [
    { id: 'a', tag: '记忆/项目', text: '项目事实' },
    { id: 'b', text: '未分类旧结论' },
    { id: 'c', tag: '记忆/项目', text: '项目新说法' },
  ]
  const ordered = orderMemoryList(listed)
  const rendered = renderMemoryList(listed)
  check('1  分组后同位置条目相邻',
    ordered.map(item => item.id).join(',') === 'a,c,b',
    ordered.map(item => item.id).join(','))
  check('1  展示编号与分组后顺序一致',
    rendered.includes('#1 [记忆/项目] 项目事实')
    && rendered.includes('#2 [记忆/项目] 项目新说法')
    && rendered.includes('#3 [（未分类）] 未分类旧结论'),
    rendered)
}

{
  const parsed = parseMaintenance([
    'TAG 记忆/项目',
    'PLACE 3 记忆/项目',
    'SUPERSEDE 3 2',
    'MERGE #1 #2',
  ].join('\n'))
  check('2  解析 PLACE 与关系行',
    parsed.places.length === 1 && parsed.places[0].entry === 3 && parsed.places[0].tagPath === '记忆/项目'
    && parsed.relations.some(item => item.op === 'supersede' && item.older === 3 && item.newer === 2)
    && parsed.relations.some(item => item.op === 'merge' && item.older === 1 && item.newer === 2),
    JSON.stringify(parsed))
}

{
  const s = new Store(':memory:', { strict: false })
  s.ensureTag('记忆/项目')
  const entry = s.add('跨会话备注仍重复', { origin: 'model' })
  check('3  未挂位置的条目可以归位',
    entry.tag === undefined && s.placeTag(entry.id, '记忆/项目') === true)
  const placed = s.list().find(item => item.id === entry.id)
  check('3  归位后主标签与附加标签一致',
    placed?.tag === '记忆/项目' && s.verifyEntryTag().ok !== false,
    JSON.stringify({ tag: placed?.tag, verify: s.verifyEntryTag() }))
  const other = s.add('另一条项目事实', { origin: 'model' })
  check('3  位置已被占用时不能再归进去',
    s.placeTag(other.id, '记忆/项目') === false && s.list().find(item => item.id === other.id)?.tag === undefined)
  s.close()
}

{
  const s = new Store(':memory:', { strict: false })
  const old = s.add('AS 工具遗留：跨会话写入相同备注文本仍产生重复行', { origin: 'model' })
  const newer = s.add('跨会话相同备注只保留一条', { origin: 'model' })
  s.supersede(old.id, newer.id)
  check('4  已取代的原文仍能被判重认出',
    s.findSimilar('AS 工具遗留：跨会话写入相同备注文本仍产生重复行')?.id === old.id)
  s.close()
}

{
  const dir = `${import.meta.dirname}/tmp-revive.db`
  const first = new Store(dir, { strict: false })
  const old = first.add('过时结论：跨会话备注仍重复', { origin: 'model' })
  const current = first.add('相同备注只保留一条', { origin: 'model' })
  first.supersede(old.id, current.id)
  first.add('过时结论：跨会话备注仍重复', { origin: 'model' })
  first.close()
  const reopened = new Store(dir, { strict: false })
  const rows = reopened.list().filter(item => item.text === '过时结论：跨会话备注仍重复')
  check('5  重新打开库后，复活的重复条目不再是 active',
    rows.length === 2 && rows.every(item => item.state !== 'active')
    && reopened.list().some(item => item.id === current.id && item.state === 'active'),
    JSON.stringify(rows.map(item => ({ id: item.id, state: item.state }))))
  reopened.close()
  const { rmSync } = await import('node:fs')
  rmSync(dir, { force: true })
}

const failed = results.filter(item => !item.ok)
console.log(`\n==== ${results.length - failed.length}/${results.length} 通过 ====`)
if (failed.length > 0) {
  for (const item of failed) console.log(`FAIL: ${item.name}  ${item.detail}`)
  process.exitCode = 1
}
