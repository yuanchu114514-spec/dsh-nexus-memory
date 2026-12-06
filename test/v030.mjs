// v0.3.0 分层记忆 / 多智能体命名空间 / 混合检索 / 冲突消解 — 离线测试
//
// 全部在临时目录里跑，绝不碰真实记忆库（dataDir 由 mkdtemp 给出）。
// 运行：node test/v030.mjs

import assert from 'node:assert'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { MemoryStore, inferTierFromSource } from '../lib/store.js'
import { renderMemoryPack } from '../lib/injector.js'
import { decideTier, sweepTiers, tierOf } from '../lib/tier.js'
import { normalizeEntryNamespace, belongsTo } from '../lib/namespace.js'
import { ngrams, cosine } from '../lib/vector.js'

let passed = 0
const fails = []

function ok(name, fn) {
  try {
    fn()
    passed++
    console.log(`  ✓ ${name}`)
  } catch (e) {
    fails.push({ name, error: e })
    console.log(`  ✗ ${name}\n    ${e.message}`)
  }
}

function freshStore(opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-v030-'))
  const store = new MemoryStore(dir, opts)
  store.load()
  return store
}

/** 伪造一条「已存在 N 天」的条目，用于测晋升/降级的时间条件。 */
function ageEntry(entry, days) {
  const t = Date.now() - days * 86400000
  entry.createdAt = new Date(t).toISOString()
  entry.lastAccessAt = new Date(t).toISOString()
  return entry
}

console.log('\n[1] 写入时的层级初值')
ok('高置信事实 → L1', () => {
  const s = freshStore()
  const r = s.add({ content: '主人的生日是 2005 年 5 月 20 日', confidence: 0.9, source: 'extraction' })
  assert.equal(tierOf(r.entry), 'L1')
})
ok('checkpoint 来源 → L3', () => {
  const s = freshStore()
  const r = s.add({ content: '刚才在讨论线性代数的三道错题', confidence: 0.4, source: 'checkpoint' })
  assert.equal(tierOf(r.entry), 'L3')
})
ok('普通提取 → L2', () => {
  const s = freshStore()
  const r = s.add({ content: '本周在做数据结构的哈夫曼专题卷', confidence: 0.7, source: 'extraction' })
  assert.equal(tierOf(r.entry), 'L2')
})
ok('inferTierFromSource 纯函数契约', () => {
  assert.equal(inferTierFromSource({ confidence: 0.95 }), 'L1')
  assert.equal(inferTierFromSource({ confidence: 0.5, source: 'checkpoint' }), 'L3')
  assert.equal(inferTierFromSource({ confidence: 0.5 }), 'L2')
})

console.log('\n[2] 三路混合检索')
ok('关键词命中（hybrid 默认）', () => {
  const s = freshStore()
  s.add({ content: '主人正在备考湖北大学计算机研究生初试', confidence: 0.9 })
  s.add({ content: '主人喜欢洛天依的歌', confidence: 0.8 })
  const hits = s.search('考研', { topK: 3 })
  assert.ok(hits.length >= 1, '应至少命中一条')
  assert.match(hits[0].entry.content, /研究生|备考/)
})
ok('向量分能召回语序被打散的条目', () => {
  const s = freshStore()
  s.add({ content: '湖北大学计算机专业课考数据结构与算法', confidence: 0.8 })
  s.add({ content: '今天天气不错，出门走了两万步', confidence: 0.5 })
  const hit = s.search('算法 数据结构 专业课', { topK: 2, mode: 'vector' })
  assert.ok(hit.length >= 1)
  assert.match(hit[0].entry.content, /数据结构/)
})
ok('三种模式都能返回同一条相关记忆', () => {
  const s = freshStore()
  s.add({ content: '主人的英语单词书用的是红宝书', confidence: 0.8 })
  for (const mode of ['hybrid', 'keyword', 'vector']) {
    const hits = s.search('单词书', { topK: 3, mode })
    assert.ok(hits.length >= 1, `${mode} 应命中`)
  }
})
ok('层级权重让 L1 压过 L3（同内容，仅层级不同）', () => {
  const s = freshStore()
  const a = s.add({ content: '主人的考研目标是湖北大学', confidence: 0.8, tier: 'L1' })
  const b = s.add({ content: '主人的考研目标是湖北大学附近', confidence: 0.8, tier: 'L3' })
  const hits = s.search('主人的考研目标', { topK: 2 })
  assert.equal(hits[0].entry.id, a.id, 'L1 条目应排在 L3 前面')
  assert.ok(b.entry)
})

console.log('\n[3] 多智能体命名空间')
ok('private 记忆对其他 agent 不可见', () => {
  const s = freshStore({ agentId: 'anxu' })
  s.add({ content: '安绪今天换了新的记忆插件', confidence: 0.8, agentId: 'anxu', scope: 'private' })
  const mine = s.search('记忆插件', { topK: 3, agentId: 'anxu' })
  const other = s.search('记忆插件', { topK: 3, agentId: 'anlan' })
  assert.equal(mine.length, 1)
  assert.equal(other.length, 0)
})
ok('shared 记忆跨 agent 可见', () => {
  const s = freshStore({ agentId: 'anxu' })
  s.add({ content: '主人住在武汉江夏区', confidence: 0.9, agentId: 'anxu', scope: 'shared' })
  const other = s.search('住在哪里', { topK: 3, agentId: 'anlan' })
  assert.ok(other.length >= 1, 'shared 对 anlan 也应可见')
})
ok('旧数据迁移为 default/shared（防失忆不变量）', () => {
  const entry = { id: 'legacy-1', content: '旧格式记忆' }
  normalizeEntryNamespace(entry, { legacyShared: true })
  assert.equal(entry.agentId, 'default')
  assert.equal(entry.scope, 'shared')
  assert.ok(belongsTo(entry, 'anxu', true), '任何身份都应看得见历史记忆')
})

console.log('\n[4] 冲突消解（同 key 互斥）')
ok('高置信新条目顶掉旧条目，旧的打 supersededBy', () => {
  const s = freshStore()
  const oldOne = s.add({ content: '主人的手机号是 18600000000', confidence: 0.6, key: 'master.phone' })
  const newOne = s.add({ content: '主人的手机号是 18602739720', confidence: 0.95, key: 'master.phone' })
  assert.equal(newOne.added, true)
  assert.deepEqual(newOne.superseded, [oldOne.id])
  assert.equal(s.get(oldOne.id).supersededBy, newOne.id)
})
ok('被取代的记忆不再参与检索', () => {
  const s = freshStore()
  const oldOne = s.add({ content: '主人的手机号是 18600000000', confidence: 0.6, key: 'master.phone' })
  s.add({ content: '主人的手机号是 18602739720', confidence: 0.95, key: 'master.phone' })
  const hits = s.search('主人的手机号', { topK: 5 })
  const ids = hits.map((h) => h.entry.id)
  assert.ok(!ids.includes(oldOne.id), '旧条目应被过滤')
})
ok('低置信新条目打不过旧条目 → 不写入', () => {
  const s = freshStore()
  s.add({ content: '主人的学校是湖北经济学院', confidence: 0.95, key: 'master.school' })
  const lost = s.add({ content: '主人的学校是某某学院', confidence: 0.3, key: 'master.school' })
  assert.equal(lost.added, false)
  assert.equal(lost.lost, true)
})

console.log('\n[5] 层级晋升 / 降级')
ok('L3 命中 3 次且存活 1 天 → 升 L2', () => {
  const e = { tier: 'L3', accessCount: 3, confidence: 0.5, createdAt: new Date(Date.now() - 2 * 86400000).toISOString() }
  assert.equal(decideTier(e).tier, 'L2')
})
ok('L3 刚创建（不足 1 天）不晋升（防抖动）', () => {
  const e = { tier: 'L3', accessCount: 99, confidence: 0.99, createdAt: new Date().toISOString() }
  assert.equal(decideTier(e).tier, 'L3')
})
ok('L2 置信 0.9 → 升 L1', () => {
  const e = { tier: 'L2', accessCount: 0, confidence: 0.9, createdAt: new Date(Date.now() - 2 * 86400000).toISOString() }
  assert.equal(decideTier(e).tier, 'L1')
})
ok('L2 闲置 7 天 → 降 L3', () => {
  const old = new Date(Date.now() - 10 * 86400000).toISOString()
  const e = { tier: 'L2', accessCount: 0, confidence: 0.5, createdAt: old, lastAccessAt: old }
  assert.equal(decideTier(e).tier, 'L3')
})
ok('L1 永不降级', () => {
  const old = new Date(Date.now() - 400 * 86400000).toISOString()
  const e = { tier: 'L1', accessCount: 0, confidence: 0.2, createdAt: old, lastAccessAt: old }
  assert.equal(decideTier(e).tier, 'L1')
})
ok('一次只跨一层（L3 不会直接跳 L1）', () => {
  const e = { tier: 'L3', accessCount: 100, confidence: 0.99, createdAt: new Date(Date.now() - 30 * 86400000).toISOString() }
  assert.equal(decideTier(e).tier, 'L2')
})
ok('sweepTiers 记录迁移历史', () => {
  const s = freshStore()
  const r = s.add({ content: '某条会被晋升的临时记忆', confidence: 0.75, source: 'checkpoint' })
  const e = s.get(r.entry.id)
  ageEntry(e, 5)
  e.accessCount = 5
  const changes = sweepTiers(s)
  assert.equal(changes.length, 1)
  assert.equal(e.tier, 'L2')
  assert.equal(e.tierHistory.length, 1)
  assert.equal(e.tierHistory[0].from, 'L3')
})

console.log('\n[6] 旧库迁移（向后兼容）')
ok('无 tier/agentId/scope 的旧条目 → L1 / default / shared', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-legacy-'))
  const legacy = {
    counter: 2,
    entries: [
      { id: 'mem-20260101-001', content: '旧记忆一', confidence: 0.8, createdAt: '2026-01-01T00:00:00.000Z', accessCount: 1 },
      { id: 'mem-20260101-002', content: '旧记忆二', confidence: 0.6, createdAt: '2026-01-02T00:00:00.000Z', accessCount: 0 },
    ],
  }
  fs.writeFileSync(path.join(dir, 'memory.json'), JSON.stringify(legacy), 'utf8')
  const s = new MemoryStore(dir)
  s.load()
  const e = s.get('mem-20260101-001')
  assert.equal(e.tier, 'L1')
  assert.equal(e.agentId, 'default')
  assert.equal(e.scope, 'shared')
  assert.equal(s._migrated, 2)
  const hits = s.search('旧记忆', { topK: 2, agentId: 'anxu' })
  assert.ok(hits.length >= 1, '迁移后的旧记忆必须仍能被检索到')
})

console.log('\n[7] 注入包渲染')
ok('带层级标记', () => {
  const pack = renderMemoryPack([
    { entry: { content: '主人是湖北经济学院学生', confidence: 0.9, createdAt: '2026-09-07T00:00:00.000Z', tier: 'L1' }, score: 0.8 },
  ])
  assert.match(pack, /L1·高置信/)
})
ok('预算硬截断', () => {
  const many = []
  for (let i = 0; i < 50; i++) {
    many.push({ entry: { content: `第${i}条记忆内容${'填充'.repeat(20)}`, confidence: 0.8, createdAt: '2026-09-07', tier: 'L1' }, score: 0.8 })
  }
  const pack = renderMemoryPack(many, 500)
  assert.ok(pack.length <= 620, `预算 500 但实际 ${pack.length}`)
  assert.match(pack, /另有 \d+ 条相关记忆未展示/)
})

console.log('\n[8] 向量工具')
ok('ngrams 生成中文二字组', () => {
  const s = ngrams('考研数学')
  assert.ok(s.has('考研') && s.has('研数') && s.has('数学'))
})
ok('cosine 自反为 1、无交集为 0', () => {
  const a = ngrams('数据结构与算法')
  assert.ok(Math.abs(cosine(a, a) - 1) < 1e-9)
  assert.equal(cosine(ngrams('数据结构'), ngrams('天气很好')), 0)
})
ok('cosine 对称性', () => {
  const a = ngrams('湖北大学计算机')
  const b = ngrams('计算机研究生')
  assert.ok(Math.abs(cosine(a, b) - cosine(b, a)) < 1e-9)
})

// ── 汇总 ──
console.log('\n' + '─'.repeat(50))
if (fails.length === 0) {
  console.log(`全部通过：${passed} 项`)
} else {
  console.log(`通过 ${passed} 项，失败 ${fails.length} 项：`)
  for (const f of fails) console.log(`  · ${f.name}: ${f.error.message}`)
  process.exitCode = 1
}
