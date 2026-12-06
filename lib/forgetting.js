// 遗忘算法 — 移植自 nexus-brain v0.8.0（原版权重，单用户桌面伴侣场景调优）。
//
//   S = 0.30 × 近因性(R) + 0.40 × 置信度(C) + 0.30 × 频率(F)
//   R = exp(-0.08 × 距上次访问天数)    ← 指数衰减，λ=0.08 慢衰减
//   F = log(访问次数 + 1) / log(101)   ← 对数归一化
//   C = 记忆置信度（HIGH=0.90 MEDIUM=0.70 LOW=0.40）
//
// 保护规则（满足任一则永不淘汰）：
//   - 置信度 ≥ 0.85 且被访问过（「主人妈妈生日」这种明确事实永不过期）
//   - 7 天内新记忆（新记忆保护期）
// 淘汰规则：
//   - 评分 < 0.08 → 立即淘汰
//   - 评分 < 0.25 且距上次访问 > 30 天 → 候选淘汰
//   - 每次维护最多淘汰 10 条；总数 ≤ MAX_ENTRIES 时不触发淘汰

import {
  FORGET_W_RECENCY,
  FORGET_W_CONFIDENCE,
  FORGET_W_FREQUENCY,
  FORGET_LAMBDA,
  FORGET_THRESHOLD,
  FORGET_IMMEDIATE,
  PROTECT_CONFIDENCE,
  PROTECT_AGE_DAYS,
  RETENTION_DAYS,
  MAX_ENTRIES,
  MAX_EVICT_PER_RUN,
} from './constants.js'
import { tierOf, tierProtectDays, tierRetentionDays } from './tier.js'

function daysBetween(iso, now) {
  if (!iso) return 999
  const t = Date.parse(iso)
  if (Number.isNaN(t)) return 999
  return Math.max(0, (now - t) / 86400000)
}

/** 计算单条记忆的遗忘评分（0~1，越高越应保留）。 */
export function forgettingScore(entry, now = Date.now()) {
  const days = daysBetween(entry.lastAccessAt || entry.createdAt, now)
  const recency = Math.exp(-FORGET_LAMBDA * days)
  const freq = Math.log((entry.accessCount || 0) + 1) / Math.log(101)
  const conf = Math.max(0, Math.min(1, Number(entry.confidence) || 0.7))
  const score =
    FORGET_W_RECENCY * recency +
    FORGET_W_CONFIDENCE * conf +
    FORGET_W_FREQUENCY * freq
  return Math.max(0, Math.min(1, score))
}

/**
 * 是否应淘汰（含保护规则，v0.3.0 起分层感知）。
 *
 * 分层差异（同一条记忆，层级不同寿命不同）：
 *   L1 长期语义：7 天保护 + 30 天保留期，高置信且被访问过 → 永不淘汰
 *   L2 会话工作：3 天保护 + 14 天保留期，高置信保护仍生效
 *   L3 临时上下文：1 天保护 + 7 天保留期，**不享受高置信豁免**（临时信息再自信也会过时）
 */
export function shouldEvict(entry, now = Date.now()) {
  const tier = tierOf(entry)
  const conf = Number(entry.confidence) || 0
  const hits = entry.accessCount || 0

  // 高置信 + 被访问过 → 永不淘汰（仅长期层与工作层；临时层的「自信」不算数）
  if (tier !== 'L3' && conf >= PROTECT_CONFIDENCE && hits > 0) return false

  // 该层的新记忆保护期
  const protectDays = tier === 'L1' ? PROTECT_AGE_DAYS : tierProtectDays(tier)
  if (daysBetween(entry.createdAt, now) < protectDays) return false

  const score = forgettingScore(entry, now)
  if (score < FORGET_IMMEDIATE) return true
  if (score < FORGET_THRESHOLD) {
    const retention = tier === 'L1' ? RETENTION_DAYS : tierRetentionDays(tier)
    if (daysBetween(entry.lastAccessAt || entry.createdAt, now) > retention) return true
  }
  return false
}

/**
 * 收集候选淘汰列表（按遗忘评分升序，最该淘汰的在前）。
 * 总数未超过 MAX_ENTRIES 时不触发淘汰（库有空间就让记忆活着）。
 */
export function collectEvictionCandidates(store, now = Date.now()) {
  if (store.entries.size <= MAX_ENTRIES) return []
  const candidates = []
  for (const entry of store.entries.values()) {
    if (shouldEvict(entry, now)) {
      candidates.push({ entry, score: forgettingScore(entry, now) })
    }
  }
  candidates.sort((a, b) => a.score - b.score)
  return candidates.slice(0, MAX_EVICT_PER_RUN)
}

/**
 * 执行一轮遗忘维护：淘汰候选并返回被淘汰的 (entry, score) 列表，
 * 调用方负责写追溯日志与触发落盘。
 */
export function runForgettingMaintenance(store, now = Date.now()) {
  const candidates = collectEvictionCandidates(store, now)
  const evicted = []
  for (const { entry, score } of candidates) {
    store.remove([entry.id])
    evicted.push({ entry, score })
  }
  if (evicted.length > 0) store.save(true)
  return evicted
}
