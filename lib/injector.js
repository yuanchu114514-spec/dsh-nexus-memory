// 检索式注入器 — 替代「全量注入 System Prompt」的 RAG 模式（nexus-brain persona.py
// 的做法：语义检索 top-k 记忆注入，而不是把整个小本本塞进上下文）。
//
// 机制（agent/pre-step waterfall）：
//   1. 先 next() 拿到下游 enter 决定；
//   2. 取当前批次中的真实用户消息文本（排除插件注入/工具输出）作为查询；
//   3. 检索记忆库 top-k（预算内），渲染为带来源标记的注入包；
//   4. 追加一条 user/message（source: plugin + form: recall），返回替换后的决定。
//
// 省 token 的手段：
//   - 预算硬截断：注入包不超过 INJECT_BUDGET_CHARS，超出的只给计数提示；
//   - 分档渲染：高分条目完整渲染，中分条目只给 80 字符摘要；
//   - 表层去重：已注入且未被压缩遮蔽的记忆不重复注入；
//   - 上下文压力感知：批次字符超过阈值时跳过注入（记忆不挤掉用户内容）；
//   - 注入包带「仅背景资料」声明（OWASP 记忆投毒防线）。

import crypto from 'node:crypto'
import {
  PLUGIN_ID,
  MEMORY_HEADER,
  INJECT_BUDGET_CHARS,
  TOP_K,
  MIN_SCORE,
  HIGH_SCORE,
  CONTEXT_PRESSURE_CHARS,
  RECENT_QUERY_WINDOW,
  QUERY_SEGMENT_CHARS,
  MID_SUMMARY_CHARS,
} from './constants.js'
import { cleanRagBlocks } from './ragclean.js'
import { tierOf } from './tier.js'

function textOfBatch(messages) {
  const parts = []
  for (const msg of messages || []) {
    const src = msg.source
    if (src && src.kind !== 'user') continue // 只取真实用户消息（M8 查询清洗）
    for (const b of msg.content || []) {
      if (b.type === 'text' && typeof b.text === 'string') parts.push(b.text)
    }
  }
  return cleanRagBlocks(parts.join('\n')).cleaned.trim()
}

/** 渲染注入包（预算硬截断 + 分档 + 层级标记）。 */
export function renderMemoryPack(entries, budget = INJECT_BUDGET_CHARS) {
  if (entries.length === 0) return undefined
  const lines = []
  for (const { entry, score } of entries) {
    const conf =
      (entry.confidence || 0) >= 0.85 ? '高置信' : (entry.confidence || 0) >= 0.6 ? '中置信' : '低置信'
    const created = (entry.createdAt || '').slice(0, 10)
    const tier = tierOf(entry) // L1 长期语义 / L2 会话工作 / L3 临时上下文
    const full = score >= HIGH_SCORE
    const body = full
      ? entry.content
      : entry.content.length > MID_SUMMARY_CHARS
        ? entry.content.slice(0, MID_SUMMARY_CHARS) + '…'
        : entry.content
    lines.push(`- [${tier}·${conf}] ${body}（${created}）`)
  }

  if (lines.length === 0) return undefined
  let pack = MEMORY_HEADER + '\n' + lines.join('\n')
  if (pack.length > budget) {
    let acc = MEMORY_HEADER + '\n'
    let kept = 0
    for (const line of lines) {
      if (acc.length + line.length + 1 > budget) break
      acc += line + '\n'
      kept++
    }
    pack = acc + `…另有 ${lines.length - kept} 条相关记忆未展示（可用 nexus_memory 工具检索）`
  }
  return pack
}

export class MemoryInjector {
  constructor({ store, trace, logger, injectEnabled = true, budget = INJECT_BUDGET_CHARS, topK = TOP_K, agentId, searchMode }) {
    this.store = store
    this.trace = trace
    this.logger = logger
    this.injectEnabled = injectEnabled
    this.budget = budget
    this.topK = topK
    // v0.3.0：检索身份与模式（多智能体命名空间 / 混合检索）
    this.agentId = agentId || store.agentId
    this.searchMode = searchMode || store.searchMode
    this.injectedSeqs = new Map() // 会话 → 记忆id → 注入消息序号（表层去重）
    this.pendingIds = new Map() // 会话 → 待回填 id 队列
    this.recentQueries = new Map() // 会话 → 最近 N 条用户消息（查询上下文派生）
    this.stats = { steps: 0, injectedPacks: 0, injectedEntries: 0, dedupSkipped: 0, budgetSkipped: 0, searchMs: 0 }
  }

  install(ctx) {
    if (!this.injectEnabled) return
    ctx.on('agent/pre-step', (payload, next) => this.handlePreStep(payload, next))
    ctx.on('session/event', (session, event) => this.onSessionEvent(session, event))
    ctx.on('agent/disposed', (payload) => {
      const id = payload.agent && payload.agent.id
      this.injectedSeqs.delete(id)
      this.pendingIds.delete(id)
      this.recentQueries.delete(id)
    })
  }

  async handlePreStep(payload, next) {
    const current = textOfBatch(payload.messages)
    const decision = await next()
    if (decision.kind !== 'enter' || decision.messages.length === 0) return decision
    if (!current) return decision

    // 上下文压力感知：批次太大时跳过注入
    let totalChars = 0
    for (const msg of decision.messages) {
      for (const b of msg.content || []) {
        if (b.type === 'text' && typeof b.text === 'string') totalChars += b.text.length
      }
    }
    if (totalChars > CONTEXT_PRESSURE_CHARS) return decision

    this.stats.steps += 1
    const session = payload.agent && payload.agent.session
    if (!session) return decision

    // 查询 = 当前消息 + 最近窗口（防「当前消息换话题即丢历史上下文」）
    const recent = this.recentQueries.get(session.id) || []
    const query = [current.slice(0, QUERY_SEGMENT_CHARS), ...recent]
      .map((s) => s.slice(0, QUERY_SEGMENT_CHARS))
      .join(' ')
    this.recentQueries.set(
      session.id,
      [current.slice(0, QUERY_SEGMENT_CHARS), ...recent].slice(0, RECENT_QUERY_WINDOW),
    )

    const searchStart = Date.now()
    // 短查询降门槛（v0.1.1）：token 少的查询关键词覆盖率天然低，
    // 用统一 0.25 门槛会误杀「数学学到哪了」这类短问——≤6 个 token 时降到 0.15
    const qTokens = this.store.tokenize(query).size
    const minScore = qTokens <= 6 ? 0.15 : MIN_SCORE
    let candidates = this.store.search(query, {
      topK: this.topK,
      minScore,
      agentId: this.agentId,
      mode: this.searchMode,
    })
    this.stats.searchMs += Date.now() - searchStart

    // 表层去重：已注入且未被压缩遮蔽的不重复注入
    const map = this.injectedSeqs.get(session.id)
    let fresh = candidates.filter(({ entry }) => {
      if (map && map.has(entry.id)) {
        this.stats.dedupSkipped += 1
        return false
      }
      return true
    })

    // 零命中兜底（v0.1.1）：短查询/换话题时检索可能全空，
    // 兜底注入最近 2 条记忆，保证记忆话题总有参考（score 0.6 完整渲染）
    if (fresh.length === 0) {
      const fallback = this.store
        .recent(2, { agentId: this.agentId })
        .filter((entry) => !(map && map.has(entry.id)))
        .map((entry) => ({ entry, score: 0.6 }))
      if (fallback.length > 0) {
        fresh = fallback
        this.stats.dedupSkipped += 1 // 近似语义：未命中检索，走了兜底
      }
    }
    if (fresh.length === 0) return decision

    const pack = renderMemoryPack(fresh, this.budget)
    if (pack === undefined) return decision

    this.stats.injectedPacks += 1
    this.stats.injectedEntries += fresh.length
    this.stats.budgetSkipped += Math.max(0, fresh.length - pack.split('\n').filter((l) => l.startsWith('- [')).length)

    const message = {
      id: crypto.randomUUID(),
      role: 'user',
      content: [{ type: 'text', text: pack }],
      // V4（0.2.x 起）要求 source.kind 是「producer-owned」形式 `plugin:<插件名>`；
      // 裸 'plugin' 会让新格式会话报 "requires a producer-owned source kind"。
      // 老写法在 V0 也认，所以统一写成 plugin:<id>，两边通吃。
      source: { kind: `plugin:${PLUGIN_ID}`, plugin: PLUGIN_ID, form: 'recall' },
    }

    // 记录待回填 id：下一次看到本插件来源的 user/message 时关联其序号
    const pending = this.pendingIds.get(session.id) || []
    pending.push(...fresh.map(({ entry }) => entry.id))
    this.pendingIds.set(session.id, pending)

    this.trace.log('injection', {
      session: session.id,
      entries: fresh.length,
      chars: pack.length,
      query: current.slice(0, 60),
    })

    return { kind: 'enter', messages: [...decision.messages, message] }
  }

  /** session/event：回填注入序号；压缩遮蔽后清除序号（允许重新注入）。 */
  onSessionEvent(session, event) {
    if (!event || !event.type) return
    if (event.type === 'user/message') {
      const src = event.data && event.data.source
      // 兼容两种历史写法：旧会话里是裸 'plugin'，本轮起写 plugin:<id>
      if (
        src &&
        (src.kind === 'plugin' || src.kind === `plugin:${PLUGIN_ID}`) &&
        src.plugin === PLUGIN_ID &&
        src.form === 'recall'
      ) {
        const pending = this.pendingIds.get(session.id)
        if (pending && pending.length > 0) {
          const map = this.injectedSeqs.get(session.id) || new Map()
          for (const id of pending) map.set(id, event.seq)
          this.injectedSeqs.set(session.id, map)
          this.pendingIds.delete(session.id)
        }
      }
      return
    }
    if (event.type === 'compaction/summary') {
      const map = this.injectedSeqs.get(session.id)
      if (!map) return
      const end = event.data && event.data.shadowedRange && event.data.shadowedRange.end
      if (typeof end === 'number') {
        for (const [id, seq] of map) {
          if (seq <= end) map.delete(id)
        }
        if (map.size === 0) this.injectedSeqs.delete(session.id)
      }
    }
  }
}
