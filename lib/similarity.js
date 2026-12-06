// 记忆去重相似度 —— 单一事实来源（小本本写回 / 记忆库入库共用）
//
// 为什么重写（2026-09-24 实测）：
//   旧判据只有一条「单字包含度 > 0.92」，在真实重复语料上**一条都拦不住**
//   （9/24 整理前小本本 AUTO-MEMORY 段 749 条近重复 → 旧判据合并 0 条，
//   小本本因此从 45k 字涨到 87k 字）；反过来它还会把
//   「上下文 8192 / 40 tok/s」和「上下文 10240 / 6 tok/s」这种**数字相反**的
//   条目误判成重复（单字包含度 0.95）。
//
// 新判据（校准脚本：C:\Users\31767\安绪_Nexus\_tools\dedup-calib.mjs）：
//   ① 数字守卫：较短一方的数字必须都出现在较长一方（防「8192 提速」吞掉「10240 掉速」）；
//      若**新条目**带来了旧条目没有的数字，则一律保留 —— 新条目是旧条目超集时包含度
//      恒为 1.0，靠收紧阈值拦不住，必须直接放行（防吞掉更具体的新事实）。
//   ② 主判据用**中文二字组**而不是单字：单字重合会把「主人喜欢洛天依」和
//      「主人喜欢火锅」算成 87% 相似（误杀），二字组只有 50%（正确保留）。
//   ③ 三条判据取“或”，且都要求二字组背书：
//        老判据(单字≥.92 且 二字组≥.60) ／ 二字组≥.70 且 单字≥.75 ／ 二字组≥.85 ／ 二字组 Jaccard≥.62
//   实测（同一语料）：合并 73 条、抽样全为真重复、8 组「不该合并」探针误杀 0 组。
//   已知漏判（可接受）：改写幅度大的同义句（如「正在备考考研数学」↔「是考研数二学生」）不判重
//   —— 宁可留一条重复，也不误杀两个不同事实。

import {
  DUP_CONTAIN_UNI,
  DUP_CONTAIN_UNI_MIN_BIGRAM,
  DUP_CONTAIN_BIGRAM,
  DUP_CONTAIN_UNI_CO,
  DUP_CONTAIN_BIGRAM_STRONG,
  DUP_JACCARD_BIGRAM,
} from './constants.js'

const CACHE_MAX = 4096
const CACHE = new Map()

/** 中文二元组 + 英文/数字词；uni=true 时额外并入单字（对齐旧判据，保持兼容）。 */
export function tokenize(text, { uni = true } = {}) {
  const s = String(text || '').toLowerCase()
  const key = (uni ? 'u\u0000' : 'b\u0000') + s
  const hit = CACHE.get(key)
  if (hit) return hit
  const out = new Set()
  for (const m of s.match(/[a-z0-9_]+/g) || []) if (m.length >= 2) out.add(m)
  const cjk = s.match(/[\u4e00-\u9fff]/g) || []
  for (let i = 0; i < cjk.length; i++) {
    if (i + 1 < cjk.length) out.add(cjk[i] + cjk[i + 1])
    if (uni) out.add(cjk[i])
  }
  if (CACHE.size >= CACHE_MAX) CACHE.clear()
  CACHE.set(key, out)
  return out
}

function overlap(a, b) {
  let n = 0
  for (const t of a) if (b.has(t)) n++
  return n
}

/** 包含度 inter / min(|a|,|b|)：较短一方被较长一方覆盖的比例。 */
export function containment(a, b, opts = {}) {
  const ta = tokenize(a, opts)
  const tb = tokenize(b, opts)
  if (ta.size === 0 || tb.size === 0) return 0
  return overlap(ta, tb) / Math.min(ta.size, tb.size)
}

/** Jaccard 相似度 inter / union。 */
export function jaccard(a, b, opts = {}) {
  const ta = tokenize(a, opts)
  const tb = tokenize(b, opts)
  if (ta.size === 0 || tb.size === 0) return 0
  const i = overlap(ta, tb)
  return i / (ta.size + tb.size - i)
}

/** 文本里的数字集合。 */
export function numbersOf(text) {
  return new Set(String(text || '').match(/\d+(?:\.\d+)?/g) || [])
}

/** 数字守卫：较短一方的数字必须都出现在较长一方（防「8192 提速」吞掉「10240 掉速」）。 */
export function numbersCompatible(a, b) {
  const na = numbersOf(a)
  const nb = numbersOf(b)
  if (na.size === 0 || nb.size === 0) return true
  const [small, big] = na.size <= nb.size ? [na, nb] : [nb, na]
  for (const n of small) if (!big.has(n)) return false
  return true
}

/**
 * 判重：candidate 是否已被 existing 覆盖（可安全跳过写入）。
 * 注意方向性 —— candidate 是准备写入的新条目，existing 是已存在条目。
 */
export function isNearDuplicate(candidate, existing, opts = {}) {
  const a = String(candidate || '').trim()
  const b = String(existing || '').trim()
  if (!a || !b) return false
  if (a === b) return true
  if (a.length < 8 || b.length < 8) return false
  if (!numbersCompatible(a, b)) return false

  const uni = { uni: true }
  const bi = { uni: false }
  const cu = containment(a, b, uni)
  const cb = containment(a, b, bi)
  const hit =
    (cu >= DUP_CONTAIN_UNI && cb >= DUP_CONTAIN_UNI_MIN_BIGRAM) ||
    (cb >= DUP_CONTAIN_BIGRAM && cu >= DUP_CONTAIN_UNI_CO) ||
    cb >= DUP_CONTAIN_BIGRAM_STRONG ||
    jaccard(a, b, bi) >= DUP_JACCARD_BIGRAM
  if (!hit) return false

  // 新条目带来了旧条目没有的数字 → 一律保留，不做判重。
  // 注意：新条目若是旧条目的**超集**（在旧条目后面追加了一句话），包含度恒为 1.0，
  // 光靠「收紧阈值」拦不住，必须直接放行，否则会把「IP 是 192.168.31.61」吞进
  // 「IP 是 192.168.31.61，网关 192.168.31.1」这类更具体的新事实。
  const added = numbersOf(a)
  for (const n of numbersOf(b)) added.delete(n)
  if (added.size > 0) return false
  return true
}
