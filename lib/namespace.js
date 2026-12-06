// 多智能体命名空间 — 记忆归属、可见性与冲突消解
//
// 三个概念（v0.3.0 引入）：
//   agentId  写入者身份（'anxu' / 'anlan' / 'default' …）。必须是**稳定的逻辑身份**，
//            不能用会话 id —— 否则换个会话就查不到自己上一轮的私有记忆。
//   scope    'private' 仅本智能体可见 / 'shared' 跨智能体共享（团队黑板）
//   key      可选的主题键（如 'master.birthday'）。同 key 的条目互斥：
//            后写入的同类事实会顶掉旧的，旧的打 supersededBy 标记而不删除
//            （保留可追溯的「为什么改口」，这也是论文里的「冲突消解」证据）。
//
// 迁移不变量（很重要，破坏了就会「失忆」）：
//   历史数据（无 agentId / 无 scope）一律迁移成 agentId='default' + scope='shared'。
//   理由：v0.1 的记忆是主人/安绪共用的长期资产，任何身份的会话都必须看得见。
//   若迁移成 private，换了 agentId 的会话就再也检索不到，表现为「突然什么都不记得」。

import {
  DEFAULT_AGENT_ID,
  DEFAULT_SCOPE,
  SCOPE_SHARED,
  SCOPE_PRIVATE,
  CONFLICT_CONF_WEIGHT,
  CONFLICT_RECENCY_WEIGHT,
  RECENCY_DECAY_LAMBDA,
} from './constants.js'

const SCOPES = new Set([SCOPE_PRIVATE, SCOPE_SHARED])

/** 归一化命名空间入参。 */
export function normalizeNamespace({ agentId, scope } = {}) {
  const id = typeof agentId === 'string' && agentId.trim() ? agentId.trim() : DEFAULT_AGENT_ID
  const sc = typeof scope === 'string' && SCOPES.has(scope) ? scope : DEFAULT_SCOPE
  return { agentId: id, scope: sc }
}

/**
 * 就地补齐条目的命名空间字段（幂等，可对旧数据反复调用）。
 * @param {object} entry
 * @param {{legacyShared?: boolean}} opts legacyShared=true 时把无归属的旧数据当 shared
 */
export function normalizeEntryNamespace(entry, { legacyShared = true } = {}) {
  if (!entry) return entry
  let touched = false
  if (!entry.agentId) {
    entry.agentId = DEFAULT_AGENT_ID
    touched = true
  }
  if (!entry.scope) {
    entry.scope = legacyShared ? SCOPE_SHARED : DEFAULT_SCOPE
    touched = true
  }
  if (!SCOPES.has(entry.scope)) {
    entry.scope = DEFAULT_SCOPE
    touched = true
  }
  return touched ? entry : entry
}

/** 该条目对指定智能体是否可见。 */
export function belongsTo(entry, agentId, includeShared = true) {
  if (!entry) return false
  if (entry.supersededBy) return false // 已被更新的同类事实取代
  if (includeShared && entry.scope === SCOPE_SHARED) return true
  return entry.agentId === agentId
}

function daysSince(iso, now) {
  if (!iso) return 999
  const t = Date.parse(iso)
  if (Number.isNaN(t)) return 999
  return Math.max(0, (now - t) / 86400000)
}

/**
 * 冲突决胜分：置信度为主、新近性为辅。
 * 用于同一 key 下两条矛盾事实「谁说了算」。
 */
export function conflictScore(entry, now = Date.now()) {
  const conf = Math.max(0, Math.min(1, Number(entry && entry.confidence) || 0.7))
  const days = daysSince((entry && (entry.lastAccessAt || entry.createdAt)) || '', now)
  const recency = Math.exp(-RECENCY_DECAY_LAMBDA * days)
  return CONFLICT_CONF_WEIGHT * conf + CONFLICT_RECENCY_WEIGHT * recency
}

/**
 * 在候选条目与既有条目之间做冲突消解，就地修改既有条目（打 supersededBy）。
 *
 * @param {object} candidate 待写入的新条目（需有 key / confidence / createdAt）
 * @param {object[]} existing 同 key 的既有存活条目
 * @param {number} [now]
 * @returns {{superseded: string[], lost: boolean, winnerId: string}}
 *          lost=true 表示候选打不过既有条目，调用方应放弃写入
 */
export function resolveConflict(candidate, existing = [], now = Date.now()) {
  if (!existing || existing.length === 0) {
    return { superseded: [], lost: false, winnerId: candidate.id }
  }
  const candScore = conflictScore(candidate, now)
  let best = null
  let bestScore = -1
  for (const e of existing) {
    const s = conflictScore(e, now)
    if (s > bestScore) {
      best = e
      bestScore = s
    }
  }
  if (candScore >= bestScore) {
    // 候选胜出：所有旧条目让位
    const superseded = []
    for (const e of existing) {
      e.supersededBy = candidate.id
      e.supersededAt = new Date(now).toISOString()
      superseded.push(e.id)
    }
    return { superseded, lost: false, winnerId: candidate.id }
  }
  // 候选落败：不写入，只记为被谁取代（调用方决定是否仍要留档）
  return { superseded: [], lost: true, winnerId: best ? best.id : '' }
}

/** 统计各 agent 的条目数：{'anxu': n, ...} */
export function countByAgent(entries) {
  const out = {}
  for (const e of entries) {
    const id = e.agentId || DEFAULT_AGENT_ID
    out[id] = (out[id] || 0) + 1
  }
  return out
}
