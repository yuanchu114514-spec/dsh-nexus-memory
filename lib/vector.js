// 零依赖向量检索 — 字符 n-gram 二值余弦（CJK bigram + 英文词）
//
// 为什么不用 embedding：
//   宿主插件必须零 npm 依赖（DSH 插件树的加载契约），也拿不到模型；
//   而「字符 n-gram 余弦」在中文短文本上就是最便宜的语义近似 ——
//   「考研数学学到哪了」与「主人的考研数学进度」共享大量 bigram，
//   纯关键词包含度会被语序打散，余弦不会。
//
// 与 lib/similarity.js 的分工（重要，别混）：
//   similarity.js  → **判重**用（决定「要不要写进库」），重精度，宁可漏判不可误杀；
//   vector.js      → **检索**用（决定「哪几条最相关」），重排序，错了只是排序差一点。
//   两者都基于 n-gram，但阈值取向相反，不能互换。
//
// 打分定义：cos(q, d) = |q ∩ d| / sqrt(|q| × |d|)
//   —— 查询侧不做长度惩罚（查询永远短），文档侧按长度归一化（长条目自然稀释）。

import { VECTOR_CACHE_MAX } from './constants.js'

const CJK = '\\u4e00-\\u9fff'

/**
 * 提取 n-gram 集合：
 *   - 英文/数字词：长度 ≥ 2 的整体作为一个 token（"comfyui"、"2026"）
 *   - 中文：连续汉字段的 bigram；单字段（只有一个汉字）时退化为该字
 */
export function ngrams(text) {
  const s = String(text || '').toLowerCase()
  const out = new Set()

  for (const m of s.match(/[a-z0-9_]{2,}/g) || []) out.add(m)

  const cjkRunRe = new RegExp(`[${CJK}]+`, 'g')
  for (const run of s.match(cjkRunRe) || []) {
    if (run.length === 1) {
      out.add(run)
      continue
    }
    for (let i = 0; i + 1 < run.length; i++) out.add(run.slice(i, i + 2))
  }
  return out
}

/** 余弦相似度（两个 n-gram 集合）。 */
export function cosine(a, b) {
  if (!a || !b || a.size === 0 || b.size === 0) return 0
  // 遍历较小一方，减少查表次数
  const [small, big] = a.size <= b.size ? [a, b] : [b, a]
  let inter = 0
  for (const t of small) if (big.has(t)) inter++
  if (inter === 0) return 0
  return inter / Math.sqrt(a.size * b.size)
}

/** 字符串哈希（缓存键用；不要求加密强度，只要求碰撞少）。 */
export function hashText(text) {
  let h = 5381
  const s = String(text || '')
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0
  return h >>> 0
}

/**
 * 向量缓存：条目内容不变就不重算 n-gram 集合。
 * 键 = id + 内容哈希，内容改了自然换键（旧键随 LRU 淘汰）。
 */
export class VectorIndex {
  constructor({ maxCache = VECTOR_CACHE_MAX } = {}) {
    this.maxCache = maxCache
    this.cache = new Map() // key -> Set<string>
    this.hits = 0
    this.misses = 0
  }

  _key(entry) {
    return `${entry.id}\u0000${hashText(entry.content)}`
  }

  /** 取条目向量（带缓存）。 */
  get(entry) {
    if (!entry || !entry.content) return new Set()
    const key = this._key(entry)
    const hit = this.cache.get(key)
    if (hit) {
      this.hits++
      // LRU：命中后挪到末尾
      this.cache.delete(key)
      this.cache.set(key, hit)
      return hit
    }
    this.misses++
    const vec = ngrams(entry.content)
    this.cache.set(key, vec)
    if (this.cache.size > this.maxCache) {
      const oldest = this.cache.keys().next().value
      this.cache.delete(oldest)
    }
    return vec
  }

  /** 查询向量（不进缓存，查询是一次性的）。 */
  query(text) {
    return ngrams(text)
  }

  /** 条目与查询的余弦。 */
  similarity(queryVec, entry) {
    return cosine(queryVec, this.get(entry))
  }

  /** 清空缓存（记忆库大改之后调用）。 */
  clear() {
    this.cache.clear()
  }

  stats() {
    return { size: this.cache.size, hits: this.hits, misses: this.misses }
  }
}
