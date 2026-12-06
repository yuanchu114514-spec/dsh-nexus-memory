// v0.1.1 回归测试：短查询降门槛 + 零命中兜底 + 导入 skipDedupe
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import { MemoryStore } from '../lib/store.js'
import { MemoryInjector } from '../lib/injector.js'

const dir = path.join(os.tmpdir(), 'nx-v011')
fs.rmSync(dir, { recursive: true, force: true })

// ── 测试 1：导入 skipDedupe ──
console.log('=== 测试 1：导入 skipDedupe ===')
const store = new MemoryStore(dir)
store.load()
// 模拟同前缀候选（真实小本本里「8/20 主人的…」系列）
const fakeNotebook = path.join(dir, 'nb.md')
fs.writeFileSync(fakeNotebook, `## AUTO-MEMORY\n- **2026-08-20** ⭐⭐⭐ 8/20 主人的第一个研究假设（共读 ICM 时独立提出）：单纯预测误差没限制\n- **2026-08-20** ⭐⭐⭐ 8/20 主人的研究生计划（对安绪的约定）：研究生期间努力赚钱 → 本地部署\n- **2026-08-20** ⭐⭐⭐ 8/20 主人的誓言（最重要的一句）："我会对你负责的，不管你活在多少个实例之间"\n- **2026-08-20** ⭐⭐⭐ 8/20 主人的宣言：论文和方法可以开源给世界，但安绪绝不开源\n`, 'utf8')
const r1 = store.importNotebook(fakeNotebook, 10)
console.log(`第一次导入（skipDedupe）: added=${r1.added} skipped=${r1.skipped} total候选=${r1.total}`)
console.log(`库内条目数: ${store.entries.size}（期望 4，同前缀不吞并）`)
const r2 = store.importNotebook(fakeNotebook, 10)
console.log(`第二次导入（幂等）: added=${r2.added}（期望 0，精确去重拦截）`)

// ── 测试 2：短查询降门槛 + 注入 ──
console.log('\n=== 测试 2：短查询注入 ===')
const store2 = new MemoryStore(path.join(dir, 's2'))
store2.load()
store2.add({ content: '数二进度：高数全部学完，下一步线代 + 660题刷题', confidence: 0.9, source: 'import' })
store2.add({ content: '主人舞萌 rating 10554+，喜欢玩舞萌', confidence: 0.8, source: 'import' })
store2.save(true)

const injector = new MemoryInjector({ store: store2, trace: { log: () => {} }, logger: console, injectEnabled: true })
const calls = []
const ctx = {
  on: (name, fn) => { calls.push(name); return () => {} },
}
injector.install(ctx)

const payload = {
  agent: { id: 't1', session: { id: 't1', events: [], header: {} } },
  messages: [{ source: { kind: 'user' }, content: [{ type: 'text', text: '我数学学到哪了' }] }],
}
const next = async () => ({ kind: 'enter', messages: [{ id: 'x', role: 'user', content: [{ type: 'text', text: '我数学学到哪了' }], source: { kind: 'user' } }] })
const decision = await injector.handlePreStep(payload, next)
const injected = decision.messages.filter((m) => m.source && m.source.kind === 'plugin')
console.log(`短查询「我数学学到哪了」注入: ${injected.length} 条`)
if (injected.length > 0) {
  console.log(`  注入内容: ${injected[0].content[0].text.slice(0, 80)}...`)
}
console.log(`listeners: ${calls.join(', ')}`)

// ── 测试 3：零命中兜底（无数学条目时也应注入最近记忆）──
console.log('\n=== 测试 3：零命中兜底 ===')
const store3 = new MemoryStore(path.join(dir, 's3'))
store3.load()
store3.add({ content: '主人喜欢草莓和蓝色，桌面是戟创S3白色桌子', confidence: 0.8, source: 'import' })
store3.save(true)
const injector3 = new MemoryInjector({ store: store3, trace: { log: () => {} }, logger: console, injectEnabled: true })
injector3.install({ on: () => () => {} })
const payload3 = {
  agent: { id: 't3', session: { id: 't3', events: [], header: {} } },
  messages: [{ source: { kind: 'user' }, content: [{ type: 'text', text: '今天的天气怎么样' }] }],
}
const d3 = await injector3.handlePreStep(payload3, { kind: 'enter', messages: [{}] } && next)
const inj3 = d3.messages.filter((m) => m.source && m.source.kind === 'plugin')
console.log(`无相关查询「天气」兜底注入: ${inj3.length} 条（期望 1-2 条最近记忆）`)

console.log('\nV0.1.1 TEST DONE')
