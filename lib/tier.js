// 记忆分层 — L1 长期语义 / L2 会话工作 / L3 临时上下文
//
// 为什么需要分层（v0.3.0 的核心改动）：
//   v0.1 的「三层安全网」是按**提取时机**分的（检查点 / LLM 提取 / 紧急保存），
//   所有条目落地后是一个扁平池子，检索时一视同仁。后果：
//     - 「主人妈妈生日 5/20」这种恒久事实，和「这次在看 47 页那套卷子」这种
//       一次性上下文，抢同一个 top-k 名额；
//     - 越聊越新，检索池被短期噪声挤占，长期事实被埋在深层；
//     - 降级/淘汰只有一条时间线，无法表达「短期内极其重要但明天就该忘」。
//   分层把「重要性」从「是否被访问」里解耦出来，变成存储属性：
//     写的时候就决定它属于哪一层，检索时按层给权重，淘汰时按层给寿命。
//
// 迁移规则（终身不变的两个不变量）：
//   ① 一次只能跨一层（L3 不能直接跳 L1）—— 防止一次抖动就把临时噪声升成恒久事实；
//   ② 晋升需要存活时间 ≥ PROMOTE_MIN_AGE_DAYS —— 防止同一轮里反复命中即升级的抖动。

import {
  DEFAULT_TIER,
  TIERS,
  TIER_WEIGHT,
  TIER_PROTECT_DAYS,
  TIER_RETENTION_DAYS,
  PROMOTE_L3_TO_L2_ACCESS,
  PROMOTE_L3_TO_L2_CONF,
  PROMOTE_L2_TO_L1_ACCESS,
  PROMOTE_L2_TO_L1_CONF,
  PROMOTE_MIN_AGE_DAYS,
  DEMOTE_L2_IDLE_DAYS,
} from './constants.js'

/** 层级元信息（供文档 / 工具输出 / 日志用）。 */
export const TIER_META = {
  L1: { name: '长期语义记忆', en: 'semantic', desc: '跨会话稳定事实：身份、偏好、长期计划、关系' },
  L2: { name: '会话工作记忆', en: 'working', desc: '一段任务或一次会话的上下文：当前在做什么、中间结论' },
  L3: { name: '临时上下文', en: 'ephemeral', desc: '短期观察与一次性信息：刚刚说过的话、临时状态' },
}

const TIER_SET = new Set(TIERS)

/** 归一化层级：非法值一律落到 DEFAULT_TIER（旧数据无 tier 字段即走这里）。 */
export function normalizeTier(tier) {
  const t = typeof tier === 'string' ? tier.toUpperCase() : ''
  return TIER_SET.has(t) ? t : DEFAULT_TIER
}

/** 取条目的层级（永远返回合法值）。 */
export function tierOf(entry) {
  return normalizeTier(entry && entry.tier)
}

/** 层级检索权重。 */
export function tierWeight(tier) {
  return TIER_WEIGHT[normalizeTier(tier)] ?? 1
}

/** 该层的「新记忆保护期」（天）。 */
export function tierProtectDays(tier) {
  return TIER_PROTECT_DAYS[normalizeTier(tier)] ?? TIER_PROTECT_DAYS.L1
}

/** 该层的「候选淘汰保留期」（天）。 */
export function tierRetentionDays(tier) {
  return TIER_RETENTION_DAYS[normalizeTier(tier)] ?? TIER_RETENTION_DAYS.L1
}

function daysSince(iso, now) {
  if (!iso) return 0
  const t = Date.parse(iso)
  if (Number.isNaN(t)) return 0
  return Math.max(0, (now - t) / 86400000)
}

/**
 * 计算一条记忆当前应该处于哪一层（纯函数，不改 entry）。
 *
 * 晋升（向上）：L3→L2→L1，需存活 ≥ 1 天，且命中次数/置信度达标
 * 降级（向下）：L2→L3，闲置超过 DEMOTE_L2_IDLE_DAYS
 * 不动：L1 永不降级（只由遗忘算法淘汰）；L3 不再降级（直接进淘汰候选）
 *
 * @returns {{tier: string, dir: -1|0|1, reason: string}}
 */
export function decideTier(entry, now = Date.now()) {
  const cur = tierOf(entry)
  const age = daysSince(entry.createdAt, now)
  const idle = daysSince(entry.lastAccessAt || entry.createdAt, now)
  const hits = Number(entry.accessCount) || 0
  const conf = Number(entry.confidence) || 0

  if (cur === 'L1') {
    // L1 只降不升（已是顶层）；且不降级 —— 长期事实由遗忘算法按评分淘汰，不按层级淘汰
    return { tier: 'L1', dir: 0, reason: 'top-tier' }
  }

  if (cur === 'L3') {
    if (age >= PROMOTE_MIN_AGE_DAYS && (hits >= PROMOTE_L3_TO_L2_ACCESS || conf >= PROMOTE_L3_TO_L2_CONF)) {
      return { tier: 'L2', dir: 1, reason: `L3 升 L2（hits=${hits}, conf=${conf.toFixed(2)}）` }
    }
    return { tier: 'L3', dir: 0, reason: 'stay-ephemeral' }
  }

  // cur === 'L2'
  if (age >= PROMOTE_MIN_AGE_DAYS && (hits >= PROMOTE_L2_TO_L1_ACCESS || conf >= PROMOTE_L2_TO_L1_CONF)) {
    return { tier: 'L1', dir: 1, reason: `L2 升 L1（hits=${hits}, conf=${conf.toFixed(2)}）` }
  }
  if (idle >= DEMOTE_L2_IDLE_DAYS) {
    return { tier: 'L3', dir: -1, reason: `L2 闲置 ${idle.toFixed(1)} 天降 L3` }
  }
  return { tier: 'L2', dir: 0, reason: 'stay-working' }
}

/**
 * 就地应用层级迁移（改 entry.tier），返回迁移记录；未变则返回 null。
 * 迁移历史累加到 entry.tierHistory（有界，最多 10 条），供追溯/论文实验用。
 */
export function applyTierTransition(entry, now = Date.now()) {
  if (!entry) return null
  const before = tierOf(entry)
  const { tier: after, dir, reason } = decideTier(entry, now)
  if (after === before) return null

  entry.tier = after
  entry.tierChangedAt = new Date(now).toISOString()
  if (!Array.isArray(entry.tierHistory)) entry.tierHistory = []
  entry.tierHistory.push({ at: entry.tierChangedAt, from: before, to: after, reason })
  if (entry.tierHistory.length > 10) entry.tierHistory = entry.tierHistory.slice(-10)
  return { from: before, to: after, dir, reason }
}

/**
 * 全库跑一轮层级迁移（由遗忘维护定时器调用，或插件启动时调用一次）。
 * @returns {Array<{id: string, from: string, to: string, dir: number, reason: string}>}
 */
export function sweepTiers(store, now = Date.now()) {
  const changes = []
  for (const entry of store.entries.values()) {
    const change = applyTierTransition(entry, now)
    if (change) changes.push({ id: entry.id, ...change })
  }
  if (changes.length > 0) store.save()
  return changes
}

/** 分层统计：{L1: n, L2: n, L3: n} */
export function countByTier(entries) {
  const out = { L1: 0, L2: 0, L3: 0 }
  for (const e of entries) out[tierOf(e)] += 1
  return out
}
