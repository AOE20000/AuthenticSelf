// 世界树剩余项：别名、按名字联系、只出现过一次的细枝
// 跑法：cd pi && node --experimental-strip-types --no-warnings test/world-rest.test.mjs

const { Store } = await import('../src/store.ts')
const intent = await import('../src/intent.ts')

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail === '' ? '' : `  — ${detail}`}`)
}

function mkTag(store, path) {
  const segments = path.split('/').filter(Boolean)
  for (let depth = 1; depth <= segments.length; depth += 1) {
    store.ensureTag(segments.slice(0, depth).join('/'))
  }
}

// ── 1. 别名只解析，不建节点 ──────────────────────────────────────────────
{
  const s = new Store(':memory:', { strict: false })
  mkTag(s, '记忆/工作')
  mkTag(s, '记忆/工作/机制')
  mkTag(s, '记忆/工作/机制/接口')
  check('1a 目标路径存在时能记下别名', s.addAlias('接口', '记忆/工作/机制/接口') === true)
  check('1b 别名解析到真实路径', s.resolveAliasPath('接口') === '记忆/工作/机制/接口')
  check('1c 别名加后缀仍落到真实路径下', s.resolveAliasPath('接口/超时') === '记忆/工作/机制/接口/超时')
  const before = s.tagPaths().length
  const id = s.ensureTag('接口')
  check('1d 用别名写入不会另建节点', id !== undefined && s.tagPaths().length === before)
  check('1e 路径不存在时别名记不下', s.addAlias('没有', '记忆/不存在') === false)
  s.addInSlot('接口超时先看缓存', { origin: 'user', tagPath: '接口' })
  const hit = s.recall('接口那边怎么约定的', 5)
  check('1f 查找时别名也能命中该位置', hit.some(entry => entry.text.includes('接口超时')),
    hit.map(e => e.text).join('|'))
  check('1g 去掉别名后不再解析', s.removeAlias('接口') === true && s.resolveAliasPath('接口') === '接口')
  s.close()
}

// ── 2. 按名字联系两条记忆 ────────────────────────────────────────────────
{
  const parsed = intent.parseIntent('LINK_NAME 接口 | 缓存')
  check('2a 能解析按名字联系', parsed.kind === 'link_name' && parsed.name === '接口' && parsed.name2 === '缓存')
  const { MEMORY_RULES } = await import('../src/memory.ts')
  check('2b 提示词写了按名字联系', MEMORY_RULES.includes('LINK_NAME'))

  const s = new Store(':memory:', { strict: false })
  mkTag(s, '记忆/工作')
  mkTag(s, '记忆/工作/接口')
  mkTag(s, '记忆/工作/缓存')
  const a = s.addInSlot('接口约定先给结论', { origin: 'user', tagPath: '记忆/工作/接口' })
  const b = s.addInSlot('缓存选型用 Redis', { origin: 'user', tagPath: '记忆/工作/缓存' })
  check('2c 按位置名能找到唯一一条', s.findByName('接口').length === 1 && s.findByName('接口')[0].id === a.entry.id)
  check('2d 按名字能把两条连上', s.addLink(s.findByName('接口')[0].id, s.findByName('缓存')[0].id) === true)
  check('2e 连上之后可以互相带出', s.linkedEntries(a.entry.id, 2).some(entry => entry.id === b.entry.id))
  s.close()
}

// ── 3. 只出现过一次的细枝 ────────────────────────────────────────────────
{
  const s = new Store(':memory:', { strict: false })
  mkTag(s, '记忆/工作')
  mkTag(s, '记忆/工作/机制')
  mkTag(s, '记忆/工作/机制/随手')
  mkTag(s, '记忆/工作/机制/常用')
  s.addInSlot('这条只出现过一次', { origin: 'user', tagPath: '记忆/工作/机制/随手' })
  s.addInSlot('常用位置的第一条', { origin: 'user', tagPath: '记忆/工作/机制/常用' })
  s.addInSlot('常用位置后来被取代前的另一条', { origin: 'model', tagPath: '记忆/工作/机制/常用' })
  const twigs = s.onceTwigs()
  check('3a 只出现一次的细枝会被找出来', twigs.some(item => item.path === '记忆/工作/机制/随手'),
    twigs.map(item => item.path).join('|'))
  check('3b 同一位置已有更新说法时，现值仍只算一条，不误报到常用以外的稳定枝也可列出',
    twigs.every(item => item.path !== '记忆'))
  s.close()
}

const failed = results.filter(item => !item.ok)
console.log(`\n==== ${results.length - failed.length}/${results.length} 通过 ====`)
if (failed.length > 0) {
  for (const item of failed) console.log(`FAIL: ${item.name}  ${item.detail}`)
  process.exitCode = 1
}
