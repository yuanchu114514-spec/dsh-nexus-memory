// dsh-nexus-memory v0.3.0 — Nexus 记忆系统 DSH 移植（宿主半区，零外部依赖）。
//
// 移植与扩展范围：
//   1. 记忆系统架构 —— 三层安全网（Tier 1 增量检查点 / Tier 2 LLM 深度提取 /
//      Tier 2.5 规则整理 / Tier 3 紧急保存），挂接 DSH 的 turn/end、
//      compaction/summary（压缩遮蔽前抢提取）、agent/disposed 事件；
//   2. 遗忘算法 —— S = 0.30·R + 0.40·C + 0.30·F（nexus-brain 原版权重），
//      含高置信/新记忆保护规则，每 6h 维护一轮，库有空间就不淘汰；
//   3. RAG 清洗与追溯 —— agent/pre-step 剥离 <RAG-*> 标记块（省 token），
//      全部记忆活动写 trace.jsonl 可审计；
//   4. v0.3.0 新增 —— 分层记忆（L1/L2/L3 物理分层 + 在线晋升降级）、
//      多智能体命名空间（agentId + private/shared + 冲突消解）、
//      三路融合检索（关键词 / 字符 n-gram 向量 / 新近性）× 层级权重。
//
// 省 token 手段（目标）：
//   - 检索式注入替代全量注入：每步只注入预算内（默认 2400 字符）的 top-k 相关记忆；
//   - 压缩前提取：上下文被压缩遮蔽前，把影子消息蒸馏成紧凑记忆条目；
//   - 去重 + 整理 + 遗忘：记忆库有界，检索池小 → 注入更少、更准；
//   - 分层权重：长期事实压过临时上下文，同等预算下注入的信息更值钱；
//   - RAG 清洗：标记块不进模型上下文；
//   - 提取/注入 LLM 调用都设预算，事件回调内不阻塞主流程。
//
// 依赖：inject ['llm', 'tools', 'timer']（宿主服务，由 dsh 核心提供，本插件零 npm 依赖）；
// agents 服务用 ctx.get 可选读取（路由回退用）。

import os from 'node:os'
import path from 'node:path'
import {
  PLUGIN_ID,
  MAINTENANCE_INTERVAL_MS,
  INJECT_BUDGET_CHARS,
  TOP_K,
  DEFAULT_AGENT_ID,
  SEARCH_MODE_HYBRID,
} from './lib/constants.js'
import { MemoryStore } from './lib/store.js'
import { TraceLog, RagCleaner } from './lib/ragclean.js'
import { MemoryExtractor } from './lib/extractor.js'
import { MemoryInjector } from './lib/injector.js'
import { runForgettingMaintenance } from './lib/forgetting.js'
import { sweepTiers } from './lib/tier.js'
import { registerNexusMemoryTool } from './lib/tools.js'

export const name = 'dsh-nexus-memory'

// timer：ctx.setInterval（遗忘维护定时器）需要声明注入 timer 服务，
// 漏声明会在 apply 时抛 "cannot get property \"timer\" without inject"，
// 且该错误会让整个插件树加载失败（致命）。
export const inject = ['llm', 'tools', 'timer']

export function apply(ctx, config = {}) {
  if (config.enabled === false) return

  const logger = ctx.logger
  const dataDir =
    typeof config.dataDir === 'string' && config.dataDir !== ''
      ? config.dataDir
      : path.join(os.homedir(), '.dsh', 'storages', 'nexus-memory')
  const notebookPath =
    typeof config.notebookPath === 'string' && config.notebookPath !== ''
      ? config.notebookPath
      : path.join(os.homedir(), '.dsh', '.agent-presets', 'anxu', 'memory', '安绪的小本本.md')

  const extractEnabled = config.extractEnabled !== false
  const injectEnabled = config.injectEnabled !== false
  const forgetEnabled = config.forgetEnabled !== false
  const ragCleanEnabled = config.ragCleanEnabled !== false
  const budget = Number(config.injectBudgetChars) > 0 ? Number(config.injectBudgetChars) : INJECT_BUDGET_CHARS
  const topK = Number(config.topK) > 0 ? Number(config.topK) : TOP_K
  // v0.3.0：检索身份（多智能体命名空间）与检索模式（hybrid / keyword / vector）
  const agentId =
    typeof config.agentId === 'string' && config.agentId !== '' ? config.agentId : DEFAULT_AGENT_ID
  const searchMode = ['hybrid', 'keyword', 'vector'].includes(config.searchMode)
    ? config.searchMode
    : SEARCH_MODE_HYBRID
  const promoteEnabled = config.promoteEnabled !== false

  // ── 存储与追溯 ──
  const store = new MemoryStore(dataDir, { agentId, searchMode })
  store.load()
  if (store._migrated > 0) {
    logger.info(
      `[nexus-memory] 记忆库已迁移到 v0.3 分层结构：${store._migrated} 条补全 tier/命名空间字段`,
    )
    store.save()
  }

  // 首次启动：从安绪的小本本导入已有长期记忆（幂等，meta.json 记录）
  const importResult = store.importNotebook(notebookPath)
  if (importResult && typeof importResult.added === 'number' && importResult.added > 0) {
    logger.info(`[nexus-memory] 已从小本本导入 ${importResult.added} 条记忆（去重跳过 ${importResult.skipped}）`)
  }

  const trace = new TraceLog(dataDir)

  // ── 层级迁移（启动跑一次 + 每次维护）──
  const runTierSweep = () => {
    if (!promoteEnabled) return []
    try {
      const changes = sweepTiers(store)
      for (const c of changes) {
        trace.log('tier', { id: c.id, from: c.from, to: c.to, dir: c.dir, reason: c.reason })
      }
      if (changes.length > 0) {
        const up = changes.filter((c) => c.dir > 0).length
        const down = changes.filter((c) => c.dir < 0).length
        logger.info(`[nexus-memory] 层级迁移：晋升 ${up} 条 / 降级 ${down} 条`)
      }
      return changes
    } catch (e) {
      logger.warn('[nexus-memory] 层级迁移失败:', e && e.message)
      return []
    }
  }
  runTierSweep()

  // ── 组件装配 ──
  const ragCleaner = new RagCleaner({ trace, logger, enabled: ragCleanEnabled })
  const extractor = new MemoryExtractor({
    store,
    llm: ctx.llm,
    agents: ctx.get('agents'),
    trace,
    logger,
    extractEnabled,
    // v0.1.2：提取的新记忆写回小本本 AUTO-MEMORY 段（带去重）
    notebookPath,
    notebookWriteback: config.notebookWriteback !== false,
  })
  const injector = new MemoryInjector({
    store,
    trace,
    logger,
    injectEnabled,
    budget,
    topK,
    agentId,
    searchMode,
  })

  // 注册顺序：RAG 清洗在前，注入在后（保证注入包本身也经过清洗逻辑的只读边界）
  ragCleaner.install(ctx)
  injector.install(ctx)
  extractor.install(ctx)

  // ── 遗忘维护 + 层级迁移（每 6h 一轮，幂等、低分淘汰）──
  if (forgetEnabled) {
    const intervalMs = Number(config.maintenanceIntervalMs) > 0
      ? Number(config.maintenanceIntervalMs)
      : MAINTENANCE_INTERVAL_MS
    ctx.setInterval(() => {
      try {
        runTierSweep()
        const evicted = runForgettingMaintenance(store)
        for (const { entry, score } of evicted) {
          trace.log('forget', {
            id: entry.id,
            tier: entry.tier,
            score: Math.round(score * 1000) / 1000,
            confidence: entry.confidence,
            content: entry.content.slice(0, 60),
          })
        }
        if (evicted.length > 0) {
          logger.info(`[nexus-memory] 遗忘维护: 淘汰 ${evicted.length} 条低分记忆（评分 < 阈值）`)
        }
      } catch (e) {
        logger.warn('[nexus-memory] 遗忘维护失败:', e && e.message)
      }
    }, intervalMs)
  }

  // ── 模型工具（失败不致命：记忆系统核心不依赖工具注册）──
  try {
    const disposer = registerNexusMemoryTool(ctx, store, trace)
    if (typeof disposer !== 'function') {
      logger.warn('[nexus-memory] nexus_memory 工具注册未返回 disposer（tools API 变化？工具已跳过）')
    }
  } catch (e) {
    logger.warn('[nexus-memory] nexus_memory 工具注册失败（不影响提取/注入）:', e && e.message)
  }

  // ── 生命周期：插件停止时落盘 ──
  ctx.effect(() => () => {
    try {
      store.save(true)
    } catch (e) {
      logger.warn('[nexus-memory] 停止时保存失败:', e && e.message)
    }
  })

  const s = store.stats()
  logger.info(
    `[nexus-memory] 已启动 v0.3：记忆 ${s.total} 条（L1 ${s.tiers.L1} / L2 ${s.tiers.L2} / L3 ${s.tiers.L3}）· ` +
      `agent=${agentId} search=${searchMode} · ` +
      `extract=${extractEnabled} inject=${injectEnabled} forget=${forgetEnabled} ragClean=${ragCleanEnabled}`,
  )
}

export { PLUGIN_ID }
