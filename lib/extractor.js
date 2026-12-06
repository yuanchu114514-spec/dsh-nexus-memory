// 三层安全网记忆提取器 — 移植自 nexus-brain MemoryManager，挂接 DSH 生命周期。
//
//  Tier 1 · 增量检查点：轮次结束后把新消息累计进缓冲（不调 LLM，零成本）；
//                        缓冲超过 CHECKPOINT_CHARS 时以原始文本落库（source=checkpoint）。
//  Tier 2 · LLM 深度提取：触发条件（满足任一）——
//                        a) 缓冲字符 ≥ MIN_EXTRACT_CHARS（增量兜底）
//                        b) compaction/summary 事件（上下文压缩遮蔽前，抢在记忆丢失前提取）
//                        LLM 输出带 [HIGH]/[MEDIUM]/[LOW] 置信度标签的 bullet，
//                        去重后写入记忆库；提取摘录截尾保最新。
//  Tier 2.5 · 规则整理：每 CONSOLIDATE_EVERY 次提取后，合并库内近重复条目
//                        （大 gram 相似度 > CONSOLIDATE_SIMILARITY），旧条目并入新条目。
//  Tier 3 · 紧急保存：agent/disposed 时把未达提取阈值的缓冲以检查点形式落库（不调 LLM）。
//
// 省 token 的关键：事件监听内不 await（每会话串行链排队），LLM 失败保留水位
// 与批次，绝不阻塞轮次关闭与压缩事务。

import crypto from 'node:crypto'
import {
  PLUGIN_ID,
  MIN_EXTRACT_CHARS,
  MAX_EXTRACT_CHARS,
  EXTRACT_MAX_TOKENS,
  CHECKPOINT_CHARS,
  CONSOLIDATE_EVERY,
  CONSOLIDATE_SIMILARITY,
  CONF_HIGH,
  CONF_MEDIUM,
  CONF_LOW,
} from './constants.js'
import { cleanRagBlocks } from './ragclean.js'
import { appendToAutoMemory } from './notebook.js'

/** 截尾保最新：超过 maxChars 时从尾部保留最新片段，并左移到整行边界。 */
export function truncateKeepLatest(text, maxChars) {
  if (text.length <= maxChars) return text
  let start = text.length - maxChars
  const nl = text.lastIndexOf('\n', start)
  if (nl !== -1 && nl >= start - 1) start = nl + 1
  return text.slice(start)
}

/** 从内容块数组中拼接纯文本（只取 text 块）。 */
function textOf(blocks) {
  const parts = []
  for (const b of blocks || []) {
    if (b && b.type === 'text' && typeof b.text === 'string') parts.push(b.text)
  }
  return parts.join('\n')
}

/**
 * 简易流式组装器：只关心 text-delta（兼容部分协议直接给 block-end 全文）。
 * 非正常 finish（aborted/error）抛错，由调用方收容重试。
 */
export async function streamText(llm, options) {
  const parts = []
  let finishKind = 'stop'
  for await (const chunk of llm.stream(options)) {
    if (chunk.type === 'text-delta') {
      parts.push(chunk.text)
    } else if (chunk.type === 'block-end' && chunk.block && chunk.block.type === 'text' && parts.length === 0) {
      parts.push(chunk.block.text || '')
    } else if (chunk.type === 'finish' && chunk.reason) {
      finishKind = chunk.reason.kind
    }
  }
  if (finishKind === 'aborted' || finishKind === 'error') {
    throw new Error(`nexus-memory: LLM 流未正常完成（${finishKind}）`)
  }
  return parts.join('')
}

// 提取系统提示词（保持简短 = 每次提取少烧 token；格式对齐 nexus-brain 的置信度标签）
const EXTRACTION_SYSTEM_PROMPT = `你是记忆提取器。从对话摘录中提取值得长期记住的信息（关于主人的新偏好、习惯、经历、计划、情绪变化、约定等）。
规则：
1. 只提取新信息；忽略寒暄、测试内容、临时过程、元内容（会话摘要/记忆引用/压缩摘要）
2. 保留具体数字、日期、地名、人名、技术细节，不得改写或概括
3. 同一摘录中重复的信息合并为一条
4. 一条 bullet 只承载一个独立事实
5. 输出格式：每行一个 bullet，必须以置信度标签开头：
   [HIGH] 主人明确陈述的事实（如「主人考研目标是湖大 085410」）
   [MEDIUM] 合理推断或一般信息
   [LOW] 模糊或推测信息
6. 没有值得记住的内容时，只输出「无」`

/** 解析 LLM 输出为 [{content, confidence}]（容错：解析失败返回空数组）。 */
export function parseBullets(text) {
  const out = []
  for (const line of String(text || '').split('\n')) {
    const t = line.trim()
    if (!t.startsWith('- ')) continue
    let body = t.slice(2).trim()
    if (!body || body === '无') continue
    let confidence = CONF_MEDIUM
    if (/^\[HIGH\]/.test(body)) {
      confidence = CONF_HIGH
      body = body.replace(/^\[HIGH\]\s*/, '')
    } else if (/^\[MEDIUM\]/.test(body)) {
      confidence = CONF_MEDIUM
      body = body.replace(/^\[MEDIUM\]\s*/, '')
    } else if (/^\[LOW\]/.test(body)) {
      confidence = CONF_LOW
      body = body.replace(/^\[LOW\]\s*/, '')
    }
    if (body.length >= 4) out.push({ content: body, confidence })
  }
  return out
}

export class MemoryExtractor {
  constructor({ store, llm, agents, trace, logger, extractEnabled = true, notebookPath = '', notebookWriteback = true }) {
    this.store = store
    this.llm = llm
    this.agents = agents // ctx.get('agents')，可选
    this.trace = trace
    this.logger = logger
    this.extractEnabled = extractEnabled
    // v0.1.2：提取的新记忆写回小本本（AUTO-MEMORY 段，带去重）
    this.notebookPath = notebookPath
    this.notebookWriteback = notebookWriteback
    this.lastSeq = new Map() // 会话 → 已处理事件序号（水位）
    this.pending = new Map() // 会话 → { events, text }（增量缓冲）
    this.chains = new Map() // 会话 → Promise（串行链，防并发交错水位）
    this.extractionCount = 0
  }

  install(ctx) {
    ctx.on('session/event', (session, event) => {
      if (!this.extractEnabled) return
      if (event.type === 'compaction/summary') {
        this.enqueue(session, event)
      } else if (event.type === 'turn/end') {
        this.enqueue(session, event)
      }
    })
    // Tier 3：会话结束兜底 —— flush 遗留批次 + 清理会话状态
    ctx.on('agent/disposed', (payload) => {
      this.onDisposed(payload)
    })
  }

  enqueue(session, event) {
    const chain = this.chains.get(session.id) || Promise.resolve()
    const next = chain
      .then(() => this.process(session, event))
      .catch((error) => {
        this.logger.warn(`[nexus-memory] 提取处理失败（会话 ${session.id}）:`, error && error.message)
      })
    this.chains.set(session.id, next)
  }

  async process(session, event) {
    const last = this.lastSeq.get(session.id) || 0
    if (event.seq && event.seq <= last) return // 重复/乱序防护

    if (event.type === 'compaction/summary') {
      await this.processCompaction(session, event)
    } else if (event.type === 'turn/end') {
      await this.processTurnEnd(session, event)
    }
    if (event.seq) this.lastSeq.set(session.id, event.seq)
  }

  /** 通道 A：压缩遮蔽跨度提取（立即提取，不等阈值 —— 记忆丢失前的最后捕获点）。 */
  async processCompaction(session, event) {
    const last = this.lastSeq.get(session.id) || 0
    const shadowed = new Set(event.data && event.data.shadowedSeqs ? event.data.shadowedSeqs : [])
    const targets = (session.events || []).filter((ev) => shadowed.has(ev.seq) && ev.seq > last)
    const text = this.renderEventsText(targets)
    if (text.trim()) {
      await this.extractAndStore(session, targets, text)
    }
  }

  /** 通道 B：轮次结束增量提取（累计到阈值才调 LLM，控制调用频率）。 */
  async processTurnEnd(session, event) {
    const last = this.lastSeq.get(session.id) || 0
    const fresh = (session.events || []).filter(
      (ev) => (ev.type === 'user/message' || ev.type === 'assistant/message') && ev.seq > last,
    )
    if (fresh.length === 0) return
    const text = this.renderEventsText(fresh)
    const prior = this.pending.get(session.id)
    const batch = prior
      ? { events: [...prior.events, ...fresh], text: prior.text + '\n' + text }
      : { events: fresh, text }

    if (batch.text.length >= MIN_EXTRACT_CHARS) {
      await this.extractAndStore(session, batch.events, batch.text)
      this.pending.delete(session.id)
    } else {
      this.pending.set(session.id, batch)
    }
  }

  /** 渲染提取摘录：跳过插件注入（防反馈循环）、RAG 块（防噪声）、工具结果。 */
  renderEventsText(events) {
    const parts = []
    for (const ev of events) {
      if (ev.type === 'user/message') {
        const src = ev.data && ev.data.source
        // 本插件/其他插件的注入消息一律跳过（V4 是 plugin:<名>，旧会话是裸 plugin）
        if (src && typeof src.kind === 'string' && (src.kind === 'plugin' || src.kind.startsWith('plugin:'))) continue
        parts.push(cleanRagBlocks(textOf(ev.data && ev.data.content)).cleaned)
      } else if (ev.type === 'assistant/message') {
        const content = ev.data && ev.data.message && ev.data.message.content
        parts.push(cleanRagBlocks(textOf(content)).cleaned)
      }
    }
    return parts.filter((p) => p.length > 0).join('\n')
  }

  /** 提取并入库（失败抛出，由串行链保持水位 —— 下次触发自动重试同一批）。 */
  async extractAndStore(session, events, text) {
    const route = this.resolveRoute(session)
    if (!route) {
      this.logger.warn(`[nexus-memory] 无可用模型路由，跳过提取（会话 ${session.id}）`)
      return
    }
    const transcript = truncateKeepLatest(text, MAX_EXTRACT_CHARS)
    const userText = `以下是需要提取记忆的对话摘录：\n\n${transcript}\n\n请按规则输出记忆 bullet，每条以「- [置信度标签] 」开头；无值得记住的内容时只输出「无」。`
    const system = EXTRACTION_SYSTEM_PROMPT
    const out = await streamText(this.llm, {
      provider: route.provider,
      model: route.model,
      system,
      messages: [
        {
          id: crypto.randomUUID(),
          role: 'user',
          content: [{ type: 'text', text: userText }],
          source: { kind: `plugin:${PLUGIN_ID}`, plugin: PLUGIN_ID, form: 'extract' },
        },
      ],
      maxTokens: EXTRACT_MAX_TOKENS,
    })

    const bullets = parseBullets(out)
    let added = 0
    let deduped = 0
    const newBullets = [] // 本次新增的记忆（用于写回小本本）
    const excerpt = transcript.slice(0, 400)
    for (const b of bullets) {
      const res = this.store.add({
        content: b.content,
        confidence: b.confidence,
        source: 'extraction',
        sessionId: session.id,
        excerpt,
      })
      if (res.added) {
        added++
        newBullets.push(b)
      } else deduped++
    }
    this.trace.log('extraction', {
      session: session.id,
      chars: transcript.length,
      added,
      deduped,
    })
    if (added > 0) {
      this.logger.info(`[nexus-memory] Tier 2 提取: ${added} 条新增 / ${deduped} 条去重（会话 ${session.id}）`)
    }

    // v0.1.2：写回小本本（仅 extraction 来源；checkpoint 原始文本不适合写档案）
    if (this.notebookWriteback && this.notebookPath && newBullets.length > 0) {
      try {
        const wb = appendToAutoMemory(this.notebookPath, newBullets)
        if (wb.written > 0) {
          this.logger.info(`[nexus-memory] 写回小本本: ${wb.written} 条 / 去重 ${wb.skipped} 条`)
          this.trace.log('writeback', { written: wb.written, skipped: wb.skipped })
        } else if (wb.skipped > 0) {
          this.logger.info(`[nexus-memory] 写回小本本: 全部去重（${wb.skipped} 条已存在）`)
        }
      } catch (e) {
        this.logger.warn('[nexus-memory] 写回小本本失败（不致命）:', e && e.message)
      }
    }

    // Tier 2.5：定期规则整理（合并近重复，纯本地零 LLM 成本）
    this.extractionCount += 1
    if (this.extractionCount % CONSOLIDATE_EVERY === 0) {
      this.consolidate()
    }
  }

  /** Tier 2.5 规则整理：合并库内近重复条目（保留较新、旧条目并入 mergedFrom）。 */
  consolidate() {
    const values = [...this.store.entries.values()]
    let merged = 0
    for (let i = 0; i < values.length; i++) {
      const a = values[i]
      if (!this.store.entries.has(a.id)) continue // 已被合并移除
      for (let j = i + 1; j < values.length; j++) {
        const b = values[j]
        if (!this.store.entries.has(b.id)) continue
        const sim = this.store.containmentSimilarity(a.content, b.content)
        if (sim > CONSOLIDATE_SIMILARITY) {
          // 保留较新条目，旧条目并入
          const newer = a.createdAt >= b.createdAt ? a : b
          const older = newer === a ? b : a
          newer.accessCount += older.accessCount || 0
          newer.mergedFrom = [...(newer.mergedFrom || []), older.id]
          this.store.entries.delete(older.id)
          merged++
        }
      }
    }
    if (merged > 0) {
      this.store.save()
      this.trace.log('consolidate', { merged })
      this.logger.info(`[nexus-memory] Tier 2.5 整理: 合并 ${merged} 条近重复记忆`)
    }
  }

  /** Tier 3 紧急保存：dispose 时 flush 遗留批次（不调 LLM，纯文本落库）。 */
  onDisposed(payload) {
    const sessionId = payload.agent && payload.agent.id
    const batch = this.pending.get(sessionId)
    this.pending.delete(sessionId)
    this.lastSeq.delete(sessionId)
    this.chains.delete(sessionId)
    if (batch && batch.text.trim()) {
      this.store.add({
        content: batch.text.slice(0, CHECKPOINT_CHARS),
        confidence: CONF_MEDIUM,
        source: 'checkpoint',
        sessionId,
      })
      this.trace.log('checkpoint', { session: sessionId, chars: Math.min(batch.text.length, CHECKPOINT_CHARS) })
      this.logger.info(`[nexus-memory] Tier 3 紧急保存: ${Math.min(batch.text.length, CHECKPOINT_CHARS)} 字符检查点（会话 ${sessionId}）`)
    }
  }

  /** 解析会话当前模型路由：最新 request/header → agent.options 回退。 */
  resolveRoute(session) {
    const events = session.events || []
    for (let i = events.length - 1; i >= 0; i--) {
      const ev = events[i]
      if (ev && ev.type === 'request/header') {
        const cfg = ev.data && ev.data.header && ev.data.header.config
        if (cfg && cfg.provider && cfg.model) return { provider: cfg.provider, model: cfg.model }
        break // 最近的 request/header 无有效路由，不再看更早的
      }
    }
    const agent = this.agents ? this.agents.get(session.id) : undefined
    if (agent && agent.options && agent.options.provider && agent.options.model) {
      return { provider: agent.options.provider, model: agent.options.model }
    }
    return undefined
  }
}
