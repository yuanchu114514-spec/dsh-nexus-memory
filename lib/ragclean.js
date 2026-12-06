// RAG 清洗与追溯 — 移植自 nexus-brain（main.py / session.py 的 RAG 处理）。
//
// 背景：外部 RAG/记忆插件会在消息前注入 <RAG-Faiss-Memory>...</RAG-Faiss-Memory>
// 之类的标记块。这些标记对模型没有任何信息量，白烧 token。
//
// 本模块做两件事：
//   1. 清洗（RAG 清洗）：在 agent/pre-step（模型看到消息前的最后一道关口）剥离
//      所有 <RAG-*> 标记块，LLM 上下文不再被污染；
//   2. 追溯（可追溯）：每次清洗记录到追溯日志 trace.jsonl（时间/会话/标签/省了
//      多少字符），检索注入、提取、遗忘也会写入该日志 —— 记忆系统的每一步都
//      可审计。

import fs from 'node:fs'
import path from 'node:path'
import { RAG_RE, PLUGIN_ID } from './constants.js'

/** 剥离文本中的 <RAG-*> 块。@returns {{cleaned, count, savedChars, tags}} */
export function cleanRagBlocks(text) {
  if (typeof text !== 'string' || !text.includes('<RAG')) {
    return { cleaned: text, count: 0, savedChars: 0, tags: [] }
  }
  const tags = []
  let savedChars = 0
  const cleaned = text.replace(RAG_RE, (m) => {
    savedChars += m.length
    const t = /<RAG-([A-Za-z0-9_-]*)/i.exec(m)
    if (t) tags.push(t[1] || '')
    return ''
  })
  return {
    cleaned: cleaned.replace(/[ \t]{2,}/g, ' ').trim(),
    count: tags.length,
    savedChars,
    tags,
  }
}

/** 追溯日志：JSONL 追加写。 */
export class TraceLog {
  constructor(dataDir) {
    this.file = path.join(dataDir, 'trace.jsonl')
    try {
      fs.mkdirSync(dataDir, { recursive: true })
    } catch {}
  }

  log(kind, detail = {}) {
    try {
      const line = JSON.stringify({
        ts: new Date().toISOString(),
        kind,
        ...detail,
      })
      fs.appendFileSync(this.file, line + '\n', 'utf8')
    } catch (e) {
      console.warn('[nexus-memory] 追溯日志写入失败:', e.message)
    }
  }

  /** 读取最近 n 条追溯记录（审计用）。 */
  recent(n = 20) {
    try {
      if (!fs.existsSync(this.file)) return []
      const lines = fs
        .readFileSync(this.file, 'utf8')
        .split('\n')
        .filter(Boolean)
      return lines.slice(-n).map((l) => {
        try {
          return JSON.parse(l)
        } catch {
          return { raw: l }
        }
      })
    } catch {
      return []
    }
  }
}

/**
 * RAG 清洗监听器：在 agent/pre-step 剥离注入消息中的 RAG 标记。
 * 注册顺序靠前（plugin.js 中先于注入器注册），保证模型看到的是清洗后的消息。
 */
export class RagCleaner {
  constructor({ trace, logger, enabled = true }) {
    this.trace = trace
    this.logger = logger
    this.enabled = enabled
    this.totalSavedChars = 0
    this.totalCleaned = 0
  }

  install(ctx) {
    if (!this.enabled) return
    ctx.on('agent/pre-step', async (payload, next) => {
      const decision = await next()
      if (decision.kind !== 'enter') return decision

      let changed = false
      let sessionSaved = 0
      let sessionCount = 0
      const messages = decision.messages.map((msg) => {
        // 只清洗用户来源的消息（插件注入/工具输出不动）
        const src = msg.source
        if (src && src.kind !== 'user') return msg
        const content = (msg.content || []).map((block) => {
          if (block.type !== 'text' || typeof block.text !== 'string') return block
          const r = cleanRagBlocks(block.text)
          if (r.count > 0) {
            changed = true
            sessionSaved += r.savedChars
            sessionCount += r.count
            this.trace.log('rag_clean', {
              session: payload.agent && payload.agent.id,
              tags: r.tags,
              savedChars: r.savedChars,
              snippet: r.cleaned.slice(0, 60),
            })
            return r.cleaned === block.text ? block : { ...block, text: r.cleaned }
          }
          return block
        })
        return content === msg.content ? msg : { ...msg, content }
      })

      if (changed) {
        this.totalSavedChars += sessionSaved
        this.totalCleaned += sessionCount
        this.logger.info(
          `[nexus-memory] RAG 清洗: 本次 ${sessionCount} 块 / ${sessionSaved} 字符（累计 ${this.totalCleaned} 块 / ${this.totalSavedChars} 字符）`,
        )
        return { kind: 'enter', messages }
      }
      return decision
    })
  }
}

export { PLUGIN_ID }
