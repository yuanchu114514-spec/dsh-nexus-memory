// 模型工具 — nexus_memory（状态/检索/追溯/强制遗忘）。
// 注册在 ctx.tools 服务上（零外部依赖，纯对象形态，lossless JSON 输出）。

export function registerNexusMemoryTool(ctx, store, trace) {
  const tools = ctx.tools
  if (!tools || typeof tools.register !== 'function') return undefined
  return tools.register({
    name: 'nexus_memory',
    description:
      '查询安绪的记忆库（dsh-nexus-memory）。action 可选：status=记忆库统计与状态；' +
      'recall=按关键词检索相关记忆（返回条目+置信度+创建日期）；' +
      'audit=追溯最近记忆活动（提取/注入/RAG清洗/遗忘淘汰）；' +
      'forget=强制遗忘指定 id 的记忆。返回 lossless JSON。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['status', 'recall', 'audit', 'forget'] },
        query: { type: 'string', description: 'recall 用的检索关键词' },
        limit: { type: 'number', description: 'recall 返回条数上限（默认 5，最大 10）' },
        id: { type: 'string', description: 'forget 用的记忆 id（如 mem-20260825-001）' },
      },
      required: ['action'],
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [
        { type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) },
      ],
    },
    async execute(args) {
      const action = args && args.action
      if (action === 'status') {
        return store.stats()
      }
      if (action === 'recall') {
        const q = String((args && args.query) || '').trim()
        if (!q) return { error: 'query 必填' }
        const limit = Math.min(Number((args && args.limit) || 5) || 5, 10)
        const results = store.search(q, { topK: limit, minScore: 0.2 })
        return {
          results: results.map(({ entry, score }) => ({
            id: entry.id,
            content: entry.content,
            confidence: entry.confidence,
            score: Math.round(score * 100) / 100,
            createdAt: entry.createdAt,
          })),
        }
      }
      if (action === 'audit') {
        return { recent: trace.recent(20) }
      }
      if (action === 'forget') {
        const id = String((args && args.id) || '').trim()
        if (!id) return { error: 'id 必填' }
        const removed = store.remove([id])
        trace.log('forget', { id, removed })
        return { removed }
      }
      return { error: '未知 action' }
    },
  })
}
