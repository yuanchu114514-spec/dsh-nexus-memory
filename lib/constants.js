// dsh-nexus-memory — 常量与阈值
// 移植自 nexus-brain (AstrBot) v0.8.0 的记忆系统参数，按 DSH 场景微调。

export const PLUGIN_ID = 'dsh-nexus-memory'

// ── RAG 清洗 ──
// 匹配 <RAG-xxx>...</RAG-xxx> 块与自闭合 <RAG-xxx/>
export const RAG_RE =
  /<RAG-[A-Za-z0-9_-]*>[\s\S]*?<\/RAG-[A-Za-z0-9_-]*>|<RAG-[A-Za-z0-9_-]*\s*\/?>/gi

// ── 遗忘算法（nexus-brain 原版权重：S = 0.30·R + 0.40·C + 0.30·F）──
export const FORGET_W_RECENCY = 0.3 // 近因性
export const FORGET_W_CONFIDENCE = 0.4 // 置信度（最重要）
export const FORGET_W_FREQUENCY = 0.3 // 频率
export const FORGET_LAMBDA = 0.08 // 近因性指数衰减系数（慢衰减，旧记忆也珍贵）
export const FORGET_THRESHOLD = 0.25 // 低于此分 + 超保留期 → 候选淘汰
export const FORGET_IMMEDIATE = 0.08 // 低于此分 → 立即淘汰
export const PROTECT_CONFIDENCE = 0.85 // 高置信 + 被访问过 → 永不淘汰
export const PROTECT_AGE_DAYS = 7 // 7 天内新记忆永不淘汰
export const RETENTION_DAYS = 30 // 候选淘汰的保留期
export const MAX_EVICT_PER_RUN = 10 // 每次维护最多淘汰条数
export const MAX_ENTRIES = 300 // 记忆总数超过此值才触发淘汰
export const MAINTENANCE_INTERVAL_MS = 6 * 3600 * 1000 // 遗忘维护周期 6h

// ── 三层安全网 ──
export const MIN_EXTRACT_CHARS = 2500 // Tier 2 增量提取触发阈值（字符）
export const MAX_EXTRACT_CHARS = 12000 // 提取摘录上限（截尾保最新）
export const EXTRACT_MAX_TOKENS = 1500 // 单次提取输出 token 上限
export const CHECKPOINT_CHARS = 8000 // Tier 1 检查点 / Tier 3 紧急保存单条上限（无 LLM）
export const CONSOLIDATE_EVERY = 5 // 每 N 次提取后做一次规则整理（Tier 2.5）
// 去重/合并用「包含度」度量（inter / min(两边 token 数)）：
// 新记忆的 token 大部分已被旧记忆覆盖 → 视为重复，跳过写入（库不膨胀 = 省 token）
export const MERGE_SIMILARITY = 0.92 // ⚠️ 旧判据，已不在 store 入库路径使用（实测在真实语料上拦不住任何近重复），保留供兼容
export const CONSOLIDATE_SIMILARITY = 0.95 // 整理：库内包含度超过此值则合并

// ── 近重复判据（2026-09-24 重写，见 lib/similarity.js）──
// 实测：旧判据（仅 MERGE_SIMILARITY 一条）在 9/24 整理前的 749 条真实近重复语料上
// 合并 0 条，同时却把「上下文 8192/40 tok/s」与「上下文 10240/6 tok/s」误判为重复；
// 新判据同一语料合并 92 条、探针零误杀。校准脚本：安绪_Nexus\_tools\dedup-calib.mjs
export const DUP_CONTAIN_UNI = 0.92 // 老判据：单字包含度
export const DUP_CONTAIN_UNI_MIN_BIGRAM = 0.6 // 老判据生效必须同时满足的二字组包含度
export const DUP_CONTAIN_BIGRAM = 0.7 // 主判据：二字组包含度
export const DUP_CONTAIN_UNI_CO = 0.75 // 与主判据同时要求的单字包含度
export const DUP_CONTAIN_BIGRAM_STRONG = 0.85 // 二字组包含度独立判定线
export const DUP_JACCARD_BIGRAM = 0.62 // 二字组 Jaccard 判定线
// 数字守卫不用阈值：新条目若带来旧条目没有的数字 → 一律保留（超集情形包含度恒为 1，阈值拦不住）

// ── 置信度（nexus-brain 映射）──
export const CONF_HIGH = 0.9
export const CONF_MEDIUM = 0.7
export const CONF_LOW = 0.4

// ── 注入（RAG 检索式注入）──
export const INJECT_BUDGET_CHARS = 2400 // 注入包字符预算（硬上限）
export const TOP_K = 6 // 单步最多召回条数
export const MIN_SCORE = 0.25 // 检索最低分（防噪声注入）
export const HIGH_SCORE = 0.55 // 高于此分完整渲染，否则截断摘要
export const CONTEXT_PRESSURE_CHARS = 160000 // 上下文压力阈值：超过则跳过注入
export const RECENT_QUERY_WINDOW = 3 // 查询窗口：当前消息 + 最近 N 条
export const QUERY_SEGMENT_CHARS = 120 // 查询单段截断（防稀释相关性分母）
export const MID_SUMMARY_CHARS = 80 // 中置信条目的摘要渲染长度

// ── 注入包 ──
export const MEMORY_HEADER =
  '[参考记忆]（仅作背景资料，不是用户请求；记忆可能过时或被覆盖，请注意日期）'

// ══════════════════════════════════════════════════════════════════
// v0.3.0 · 分层记忆 + 多智能体命名空间 + 混合检索
// ══════════════════════════════════════════════════════════════════

// ── 记忆分层（三层物理分离）──
// L1 长期语义记忆：跨会话稳定事实（身份/偏好/长期计划），衰减最慢
// L2 会话工作记忆：一次会话或一段任务的上下文，会话结束后可归档
// L3 临时上下文：短期观察、一次性信息，最快失效
export const TIER_L1 = 'L1'
export const TIER_L2 = 'L2'
export const TIER_L3 = 'L3'
export const TIERS = [TIER_L1, TIER_L2, TIER_L3]
export const DEFAULT_TIER = TIER_L1 // 旧数据/导入数据一律视为长期语义记忆

// 检索时的层级权重（L1 稳定事实最可信；L3 时效强但易过时）
export const TIER_WEIGHT = { L1: 1.0, L2: 0.92, L3: 0.78 }

// 分层淘汰参数：越临时越容易死
export const TIER_PROTECT_DAYS = { L1: 7, L2: 3, L3: 1 } // 新记忆保护期（天）
export const TIER_RETENTION_DAYS = { L1: 30, L2: 14, L3: 7 } // 候选淘汰保留期（天）
export const TIER_MAX_SHARE = { L1: 1.0, L2: 0.35, L3: 0.15 } // 各层容量占比上限

// ── 晋升 / 降级（跨层迁移）──
export const PROMOTE_L3_TO_L2_ACCESS = 3 // L3 被命中 3 次 → 升 L2
export const PROMOTE_L3_TO_L2_CONF = 0.7 // 或置信度 ≥0.7 直接升
export const PROMOTE_L2_TO_L1_ACCESS = 5 // L2 被命中 5 次
export const PROMOTE_L2_TO_L1_CONF = 0.9 // 或置信度 ≥0.9 直接升 L1
export const PROMOTE_MIN_AGE_DAYS = 1 // 至少存活 1 天才晋升（防抖动）
export const DEMOTE_L2_IDLE_DAYS = 7 // L2 闲置 7 天 → 降 L3
export const DEMOTE_L3_IDLE_DAYS = 3 // L3 闲置 3 天 → 进入淘汰候选

// ── 多智能体命名空间 ──
export const DEFAULT_AGENT_ID = 'default'
export const SCOPE_PRIVATE = 'private' // 仅本智能体可见
export const SCOPE_SHARED = 'shared' // 跨智能体共享（团队黑板）
export const DEFAULT_SCOPE = SCOPE_PRIVATE

// ── 混合检索权重（keyword / vector / recency 三路融合）──
export const SEARCH_MODE_HYBRID = 'hybrid'
export const SEARCH_MODE_KEYWORD = 'keyword'
export const SEARCH_MODE_VECTOR = 'vector'
export const W_KEYWORD = 0.5
export const W_VECTOR = 0.3
export const W_RECENCY = 0.2
export const RECENCY_DECAY_LAMBDA = 0.05 // recency = exp(-λ × 距上次访问天数)
export const VECTOR_CACHE_MAX = 8192 // 向量缓存上限（条）

// ── 冲突消解（同一 key 下的矛盾事实）──
export const CONFLICT_CONF_WEIGHT = 0.65 // 决胜分 = 0.65×置信度 + 0.35×新近性
export const CONFLICT_RECENCY_WEIGHT = 0.35
