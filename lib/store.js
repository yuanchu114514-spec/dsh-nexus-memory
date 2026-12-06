// 记忆存储 — 内存 Map + JSON 原子落盘（防抖），零外部依赖。
//
// v0.3.0：从「扁平条目池」升级为「分层记忆库」
//   - 每条记忆带 tier（L1 长期语义 / L2 会话工作 / L3 临时上下文）
//   - 每条记忆带命名空间（agentId 写入者 + scope 可见性）→ 多智能体共存
//   - 检索改为三路融合（关键词 / 字符 n-gram 向量 / 新近性）× 层级权重
//   - 同一 key 下的矛盾事实走冲突消解（supersededBy 链，保留「为什么改口」）
//
// 条目形态（MemoryEntry）：
//   id            mem-YYYYMMDD-NNN
//   content       记忆文本
//   confidence    置信度 0~1（0.90 HIGH / 0.70 MEDIUM / 0.40 LOW，import 按星级映射）
//   tier          L1 | L2 | L3（缺省 L1；旧数据迁移补 L1）
//   agentId       写入者逻辑身份（缺省 'default'）
//   scope         private | shared（旧数据迁移为 shared，见 lib/namespace.js 的不变量）
//   key           可选主题键（同 key 互斥，冲突消解用）
//   supersededBy  被哪条更新的记忆取代（有值即不参与检索）
//   source        extraction | checkpoint | import
//   createdAt     创建时间 ISO
//   accessCount   被检索命中次数（遗忘算法 F 项 + 晋升依据）
//   lastAccessAt  最近被检索时间（遗忘算法 R 项）
//   tierHistory   层级迁移历史（≤10 条，追溯/实验用）
//   mergedFrom    由哪些旧条目合并而来（追溯用）
//   sessionId     来源会话（追溯用）
//   excerpt       提取时的原文摘录片段（追溯用，≤400 字符）

import fs from 'node:fs'
import path from 'node:path'
import {
  MAX_ENTRIES,
  DEFAULT_TIER,
  DEFAULT_AGENT_ID,
  SCOPE_SHARED,
  SEARCH_MODE_HYBRID,
  SEARCH_MODE_KEYWORD,
  SEARCH_MODE_VECTOR,
  W_KEYWORD,
  W_VECTOR,
  W_RECENCY,
  RECENCY_DECAY_LAMBDA,
  MIN_SCORE,
} from './constants.js'
import { forgettingScore } from './forgetting.js'
import { isNearDuplicate } from './similarity.js'
import { normalizeTier, tierOf, tierWeight, countByTier } from './tier.js'
import { VectorIndex, hashText } from './vector.js'
import {
  normalizeNamespace,
  normalizeEntryNamespace,
  belongsTo,
  resolveConflict,
  countByAgent,
} from './namespace.js'

// 向量检索的最低相似度（低于此值视为噪声；关键词零重合时靠它兜底）
const VECTOR_MIN_SCORE = 0.12

function daysSince(iso, now) {
  if (!iso) return 999
  const t = Date.parse(iso)
  if (Number.isNaN(t)) return 999
  return Math.max(0, (now - t) / 86400000)
}

/**
 * 写入时的层级初值规则（没有显式指定 tier 时用）。
 *   checkpoint（无 LLM 的原始对话摘要）→ L3：原文噪声大，先当临时上下文观察
 *   高置信事实（conf ≥ 0.85）        → L1：LLM 已经判定为稳定事实
 *   其余                              → L2：先放工作层，靠命中次数晋升
 * 这条规则让「新记忆去哪一层」不依赖调用方，三个写入路径（提取/检查点/导入）自动分对。
 */
export function inferTierFromSource({ confidence = 0.7, source = 'extraction' } = {}) {
  if (source === 'checkpoint') return 'L3'
  if (Number(confidence) >= 0.85) return 'L1'
  return 'L2'
}

export class MemoryStore {
  constructor(dataDir, opts = {}) {
    this.dataDir = dataDir
    this.file = path.join(dataDir, 'memory.json')
    this.metaFile = path.join(dataDir, 'meta.json')
    this.entries = new Map()
    this.importedNotebook = false
    this.counter = 0
    this._saveTimer = null
    this._dirty = false
    this._migrated = 0
    // 默认检索身份与模式（插件启动时按 config 覆盖）
    this.agentId = opts.agentId || DEFAULT_AGENT_ID
    this.searchMode = opts.searchMode || SEARCH_MODE_HYBRID
    this.vectorIndex = new VectorIndex()
    // 词元缓存：条目内容不变就不重新分词。
    // 为什么重要：检索是 O(N) 次分词，N=4000 时每次查询要重切 4000 条文本；
    // 缓存后摊还到 O(1) 查表，实测延迟降到原来的 1/3 左右（见 bench）。
    this._tokCache = new Map()
    try {
      fs.mkdirSync(dataDir, { recursive: true })
    } catch {}
  }

  // ── 持久化 ──

  load() {
    try {
      if (fs.existsSync(this.file)) {
        const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'))
        let migrated = 0
        for (const e of raw.entries || []) {
          if (!e || !e.id || !e.content) continue
          const before = `${e.tier || ''}|${e.agentId || ''}|${e.scope || ''}`
          e.tier = normalizeTier(e.tier) // 旧数据 → L1
          normalizeEntryNamespace(e, { legacyShared: true }) // 旧数据 → default/shared
          const after = `${e.tier}|${e.agentId}|${e.scope}`
          if (before !== after) migrated++
          this.entries.set(e.id, e)
        }
        this.counter = Number(raw.counter) || 0
        this._migrated = migrated
      }
      if (fs.existsSync(this.metaFile)) {
        const meta = JSON.parse(fs.readFileSync(this.metaFile, 'utf8'))
        this.importedNotebook = !!meta.importedNotebook
      }
    } catch (e) {
      console.warn('[nexus-memory] 记忆库加载失败（降级为空库）:', e.message)
    }
    return this
  }

  save(immediate = false) {
    this._dirty = true
    if (immediate) {
      if (this._saveTimer) {
        clearTimeout(this._saveTimer)
        this._saveTimer = null
      }
      this._flush()
      return
    }
    if (this._saveTimer) return
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null
      this._flush()
    }, 2000)
  }

  _flush() {
    if (!this._dirty) return
    this._dirty = false
    try {
      const payload = JSON.stringify({
        version: 3,
        counter: this.counter,
        entries: [...this.entries.values()],
      })
      const tmp = this.file + '.tmp'
      fs.writeFileSync(tmp, payload, 'utf8')
      fs.renameSync(tmp, this.file)
      fs.writeFileSync(
        this.metaFile,
        JSON.stringify({ importedNotebook: this.importedNotebook }),
        'utf8',
      )
    } catch (e) {
      console.warn('[nexus-memory] 记忆库保存失败:', e.message)
    }
  }

  // ── 写入 ──

  /**
   * 添加一条记忆。
   *
   * 写入流程（顺序不可换）：
   *   ① 近似去重（内容层面「这条已经知道了」）
   *   ② 冲突消解（同一 key 层面「这条和旧的说得不一样，谁算数」）
   *   ③ 落库
   *
   * @param {object} data {content, confidence, source, sessionId, excerpt, tier, agentId, scope, key}
   * @param {object} [opts] {
   *   skipDedupe: 跳过语义去重（导入路径用，防同前缀条目互相吞并）
   *   skipConflict: 跳过冲突消解（导入历史数据用）
   * }
   * @returns {{added: boolean, id: string, entry: object, superseded?: string[], lost?: boolean}}
   */
  add(data = {}, opts = {}) {
    const text = String(data.content || '').trim()
    if (!text) return { added: false, id: '', entry: null }

    // ① 去重（nexus-brain: SequenceMatcher > 0.85 → 跳过；此处用包含度更贴合「新记忆已被覆盖」语义）
    // 2026-09-24：判据升级为 lib/similarity.js 的多判据 + 数字守卫。
    // opts.skipDedupe 时只做精确去重（包含度 > 0.99）——导入历史数据不应互相吞并。
    if (text.length >= 12) {
      for (const existing of this.entries.values()) {
        const dup = opts.skipDedupe
          ? this.containmentSimilarity(text, existing.content) > 0.99
          : isNearDuplicate(text, existing.content)
        if (dup) {
          existing.accessCount += 1
          existing.lastAccessAt = new Date().toISOString()
          this.save()
          return { added: false, id: existing.id, entry: existing }
        }
      }
    }

    const ns = normalizeNamespace({ agentId: data.agentId || this.agentId, scope: data.scope })
    const tier = normalizeTier(data.tier || inferTierFromSource(data))
    const key = typeof data.key === 'string' && data.key.trim() ? data.key.trim() : ''
    const id = this._generateId()
    const nowIso = new Date().toISOString()

    const entry = {
      id,
      content: text,
      confidence: Math.max(0, Math.min(1, Number(data.confidence) || 0.7)),
      tier,
      agentId: ns.agentId,
      scope: ns.scope,
      key,
      supersededBy: '',
      source: data.source || 'extraction',
      createdAt: nowIso,
      accessCount: 0,
      lastAccessAt: '',
      tierHistory: [],
      mergedFrom: [],
      sessionId: data.sessionId || '',
      excerpt: data.excerpt ? String(data.excerpt).slice(0, 400) : '',
    }

    // ② 冲突消解：同 key + 同 agentId + 存活条目
    let superseded = []
    if (key && !opts.skipConflict) {
      const rivals = []
      for (const e of this.entries.values()) {
        if (!e.key || e.key !== key) continue
        if (e.supersededBy) continue
        if (e.agentId !== ns.agentId && e.scope !== SCOPE_SHARED && ns.scope !== SCOPE_SHARED) continue
        rivals.push(e)
      }
      const verdict = resolveConflict(entry, rivals)
      if (verdict.lost) {
        // 候选打不过既有的：不写入，只计入既有的访问证据
        const winner = this.entries.get(verdict.winnerId)
        if (winner) {
          winner.accessCount += 1
          winner.lastAccessAt = nowIso
          this.save()
        }
        return { added: false, id: verdict.winnerId, entry: winner || null, lost: true, superseded: [] }
      }
      superseded = verdict.superseded
    }

    // ③ 落库
    this.entries.set(id, entry)
    this.save()
    return { added: true, id, entry, superseded, lost: false }
  }

  _generateId() {
    const now = new Date()
    const ymd =
      now.getFullYear() +
      String(now.getMonth() + 1).padStart(2, '0') +
      String(now.getDate()).padStart(2, '0')
    this.counter += 1
    return `mem-${ymd}-${String(this.counter).padStart(3, '0')}`
  }

  remove(ids) {
    let n = 0
    for (const id of ids) {
      if (this.entries.delete(id)) n++
    }
    if (n > 0) this.save()
    return n
  }

  get(id) {
    return this.entries.get(id) || null
  }

  // ── 检索 ──

  /**
   * 混合检索（v0.3.0）。
   *
   * 打分：score = (W_K×关键词 + W_V×向量 + W_R×新近性) × 层级权重
   *   - 关键词：0.6×查询覆盖率 + 0.4×bigram Jaccard（v0.1 原式，保持不变）
   *   - 向量：字符 n-gram 二值余弦（lib/vector.js），补语序打散后的语义近似
   *   - 新近性：exp(-0.05×距上次访问天数)，让「刚聊过的」微弱优先
   *   - 层级权重：L1 1.0 / L2 0.92 / L3 0.78，压制临时上下文抢长期事实的名额
   *
   * @param {string} query
   * @param {object} [opts] {topK, minScore, agentId, includeShared, mode, now}
   * @returns {Array<{entry, score, parts: {keyword, vector, recency, tier, tierWeight}}>}
   */
  search(query, opts = {}) {
    const {
      topK = 6,
      minScore = MIN_SCORE,
      agentId = this.agentId,
      includeShared = true,
      mode = this.searchMode,
      now = Date.now(),
    } = opts

    const text = String(query || '')
    const q = this.tokenize(text)
    if (q.size === 0) return []

    const useKw = mode !== SEARCH_MODE_VECTOR
    const useVec = mode !== SEARCH_MODE_KEYWORD
    const qVec = useVec ? this.vectorIndex.query(text) : null

    const scored = []
    for (const entry of this.entries.values()) {
      if (!belongsTo(entry, agentId, includeShared)) continue

      let kw = 0
      let overlap = 0
      if (useKw) {
        const et = this._tokensOf(entry)
        let hit = 0
        for (const tok of q) if (et.has(tok)) hit++
        overlap = hit / q.size
        const seq = this.bigramSimilaritySets(q, et)
        kw = 0.6 * overlap + 0.4 * seq
      }

      let vec = 0
      if (useVec) vec = this.vectorIndex.similarity(qVec, entry)

      // 硬门槛：纯向量模式看向量下限；其余模式要求「关键词有重合 或 向量够近」
      if (mode === SEARCH_MODE_VECTOR) {
        if (vec < VECTOR_MIN_SCORE) continue
      } else if (overlap <= 0 && vec < VECTOR_MIN_SCORE) {
        continue
      }

      const days = daysSince(entry.lastAccessAt || entry.createdAt, now)
      const recency = Math.exp(-RECENCY_DECAY_LAMBDA * days)

      let base
      if (mode === SEARCH_MODE_KEYWORD) base = kw
      else if (mode === SEARCH_MODE_VECTOR) base = vec
      else base = W_KEYWORD * kw + W_VECTOR * vec + W_RECENCY * recency

      const tier = tierOf(entry)
      const tw = tierWeight(tier)
      const score = base * tw
      if (score >= minScore) {
        scored.push({ entry, score, parts: { keyword: kw, vector: vec, recency, tier, tierWeight: tw } })
      }
    }

    scored.sort((a, b) => b.score - a.score)
    const top = scored.slice(0, topK)
    const nowIso = new Date(now).toISOString()
    for (const r of top) {
      r.entry.accessCount += 1
      r.entry.lastAccessAt = nowIso
    }
    if (top.length > 0) this.save()
    return top
  }

  /** 最近的记忆（检索降级/无查询时用），按命名空间过滤。 */
  recent(count = 6, opts = {}) {
    const { agentId = this.agentId, includeShared = true } = opts
    return [...this.entries.values()]
      .filter((e) => belongsTo(e, agentId, includeShared))
      .sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''))
      .slice(0, count)
  }

  /** 按层取记忆（诊断/工具/评测用）。 */
  byTier(tier, opts = {}) {
    const { agentId = this.agentId, includeShared = true, limit = Infinity } = opts
    const want = normalizeTier(tier)
    const out = []
    for (const e of this.entries.values()) {
      if (!belongsTo(e, agentId, includeShared)) continue
      if (tierOf(e) !== want) continue
      out.push(e)
      if (out.length >= limit) break
    }
    return out
  }

  // ── 词法 ──

  /** 条目分词的带缓存版本（内容变了自动失效）。 */
  _tokensOf(entry) {
    const key = `${entry.id}\u0000${hashText(entry.content)}`
    const hit = this._tokCache.get(key)
    if (hit) {
      this._tokCache.delete(key) // LRU：命中挪到末尾
      this._tokCache.set(key, hit)
      return hit
    }
    const vec = this.tokenize(entry.content)
    this._tokCache.set(key, vec)
    if (this._tokCache.size > 8192) {
      this._tokCache.delete(this._tokCache.keys().next().value)
    }
    return vec
  }

  tokenize(text) {
    const t = String(text || '').toLowerCase()
    const out = new Set()
    for (const m of t.match(/[a-z0-9_]+/g) || []) {
      if (m.length >= 2) out.add(m)
    }
    const cjk = t.match(/[\u4e00-\u9fff]/g) || []
    for (let i = 0; i < cjk.length; i++) {
      if (i + 1 < cjk.length) out.add(cjk[i] + cjk[i + 1])
      out.add(cjk[i])
    }
    return out
  }

  bigramSimilarity(a, b) {
    return this.bigramSimilaritySets(this.tokenize(a), this.tokenize(b))
  }

  /** 两个已分词集合的 Jaccard（检索热路径用，避免重复分词）。 */
  bigramSimilaritySets(a, b) {
    if (!a || !b || a.size === 0 || b.size === 0) return 0
    const [small, big] = a.size <= b.size ? [a, b] : [b, a]
    let inter = 0
    for (const t of small) if (big.has(t)) inter++
    return inter / (a.size + b.size - inter)
  }

  /** 包含度：inter / min(|a|,|b|)。衡量「较短一方被较长一方覆盖的比例」。 */
  containmentSimilarity(a, b) {
    const ta = this.tokenize(a)
    const tb = this.tokenize(b)
    if (ta.size === 0 || tb.size === 0) return 0
    let inter = 0
    for (const t of ta) if (tb.has(t)) inter++
    return inter / Math.min(ta.size, tb.size)
  }

  // ── 统计 ──

  stats() {
    const values = [...this.entries.values()]
    let high = 0
    let medium = 0
    let low = 0
    let superseded = 0
    for (const e of values) {
      if (e.supersededBy) superseded++
      if (e.confidence >= 0.85) high++
      else if (e.confidence >= 0.6) medium++
      else low++
    }
    return {
      total: values.length,
      highConfidence: high,
      mediumConfidence: medium,
      lowConfidence: low,
      tiers: countByTier(values),
      agents: countByAgent(values),
      superseded,
      searchMode: this.searchMode,
      agentId: this.agentId,
      vectorCache: this.vectorIndex.stats(),
      migrated: this._migrated,
      importedNotebook: this.importedNotebook,
      dataDir: this.dataDir,
    }
  }

  // ── 小本本导入（一次性）──
  // 解析安绪的小本本.md：AUTO-MEMORY 段（- **日期** ⭐* 内容，星级→置信度）
  // 与结构化章节（## 标题 下的 - **键**：值 条目）。
  // 导入数据一律 L1 + shared（长期资产，任何身份的会话都该看得见）。
  importNotebook(notebookPath, maxEntries = 250) {
    if (this.importedNotebook || !notebookPath) return { skipped: true, reason: 'already imported or no path' }
    let text
    try {
      text = fs.readFileSync(notebookPath, 'utf8')
    } catch (e) {
      return { skipped: true, reason: e.message }
    }

    const candidates = []

    // AUTO-MEMORY 条目
    const autoRe = /^-\s*\*\*([\d-]+)[^*]*\*\*\s*(⭐*)\s*(.*)$/gm
    let m
    while ((m = autoRe.exec(text))) {
      const stars = m[2] ? m[2].length : 0
      const content = (m[3] || '').trim()
      if (content.length < 8) continue
      candidates.push({
        content,
        confidence: stars >= 4 ? 0.9 : stars === 3 ? 0.7 : 0.5,
        source: 'import',
        priority: stars,
      })
    }

    // 结构化章节条目（排除 AUTO-MEMORY / EMERGENCY 段）
    const sectionRe = /^##\s+([^\n]+)\n([\s\S]*?)(?=^##\s|\n<!--|\Z)/gm
    let s
    while ((s = sectionRe.exec(text))) {
      const title = s[1].trim()
      if (/AUTO-MEMORY|EMERGENCY/i.test(title)) continue
      for (const line of s[2].split('\n')) {
        const t = line.trim()
        if (!t.startsWith('- ')) continue
        const content = t
          .slice(2)
          .replace(/\*\*/g, '')
          .trim()
        if (content.length < 8) continue
        candidates.push({ content, confidence: 0.8, source: 'import', priority: 2 })
      }
    }

    // 优先导入高优先级（星级高/结构化），总量封顶防库膨胀
    candidates.sort((a, b) => b.priority - a.priority)
    const chosen = candidates.slice(0, maxEntries)

    let added = 0
    let skipped = 0
    for (const c of chosen) {
      // v0.1.1：导入路径跳过语义去重（skipDedupe），
      // 同前缀条目（多条「8/20 主人的…」）不再互相吞并
      const res = this.add(
        {
          content: c.content,
          confidence: c.confidence,
          source: c.source,
          tier: DEFAULT_TIER,
          scope: SCOPE_SHARED,
        },
        { skipDedupe: true, skipConflict: true },
      )
      if (res.added) added++
      else skipped++
    }
    this.importedNotebook = true
    this.save(true)
    return { added, skipped, total: candidates.length }
  }
}

export { MAX_ENTRIES, forgettingScore, SEARCH_MODE_HYBRID, SEARCH_MODE_KEYWORD, SEARCH_MODE_VECTOR }
