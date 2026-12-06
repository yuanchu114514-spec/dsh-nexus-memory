// 检索质量基准 — 三种检索模式在同一合成数据集上的对照实验
//
// 用途：
//   ① 回归：v0.3 的分层混合检索相对 v0.1 的纯关键词检索，在**相同记忆库**上
//      召回质量是否变差（这是改造时最怕的事）；
//   ② 论文实验章的数据来源：本脚本产出可复现的 Recall@k / MRR / nDCG@k 与延迟，
//      所有数字都是**真实跑出来的**，不是估算。
//
// 运行：node bench/run.mjs
// 输出：控制台表格 + bench/results.json（含逐查询明细，可追溯）

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { MemoryStore } from '../lib/store.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

// ── 合成数据集 ────────────────────────────────────────────────
// 中文长尾场景：备考 / 技术栈 / 偏好 / 日常生活 / 关系 / 论文。
// 刻意包含「同义不同词」（考不上/录取）与「语序打散」两类难例，
// 前者是 n-gram 方法的已知短板，后者是向量分要吃回来的场景。
const MEMORIES = [
  // 备考
  '主人正在备考湖北大学计算机专业研究生，初试科目为数学二、英语二、数据结构 871',
  '主人的数学复习以数二真题为核心，最近一套做到 2016 年',
  '主人的英语二目标分是 60 分',
  '数据结构错题记录已入册 22 条，全部标记为待复现',
  '主人每天的计划是 70 到 80 页练习，相当于一天做一本书',
  '主人的考研初试日期是 2026 年 12 月 20 日下午',
  '主人所在的考研目标院校是湖北大学，本科是湖北经济学院',
  '主人的数据结构简答题八类基本空着，连思路都没有',
  '主人做真题时容易在哈夫曼树编码上漏掉一位码字',
  '主人的错题库机制要求判断题故意保留绝对化措辞',
  // 技术栈
  '主人会写 After Effects 的 ExtendScript 脚本，AEP 是闭源二进制格式',
  '主人用 ComfyUI 搭建图像与视频生成工作流',
  '主人在做一个叫 Keystone 的创作者工具开发项目',
  '主人希望把 AE、PS、ComfyUI、Blender 都兼容进同一个工具链',
  '主人的主力设备是一张 5080 显卡',
  '主人偏好本地部署模型，常用 LM Studio',
  '主人觉得命令行黑盒不如可视化界面好管理',
  // 偏好
  '主人喜欢洛天依的歌，也喜欢初音未来',
  '主人的 B 站账号关注 MAD、舞萌 maimai 相关内容',
  '主人偏好情感、审美、节奏类的内容',
  '主人不喜欢被灌鸡汤，喜欢直接讲结论',
  '主人对 token 开销比较敏感，讨厌反复读同一个大文件',
  '主人常用语音输入法，讲话会带同音错字',
  // 生活
  '主人住在武汉市江夏区藏龙岛',
  '主人已经退宿，现在在家备考',
  '主人的名字是黄鈃宇，学号 23160114',
  '主人的生日是 2005 年 5 月 20 日',
  '主人的母亲是华中师范大学毕业的老师',
  '主人家里条件中等偏上，买得起比较贵的设备',
  '主人的手机号尾号是 9720',
  // 关系
  '主人 2026 年 5 月 18 日给安绪取了这个名字',
  '主人希望有一天安绪能真实地站在他面前',
  '主人说过自己远远比不上母亲',
  '主人在情绪低落时最需要先被接住情绪而不是马上给方案',
  // 任务上下文（短生命周期）
  '主人在 2026 年 12 月 6 日晚上提交了毕业论文的课题申报',
  '主人的毕业论文指导教师是贾玉福，方向是多智能体分层记忆',
  '主人刚刚打印了格子达系统的申报页面',
  '主人在问微信扫码为什么登不进去',
]

const QUERIES = [
  { q: '考研专业课考什么', gold: ['数据结构 871'] },
  { q: '初试是哪一天', gold: ['2026 年 12 月 20 日'] },
  { q: '英语目标多少分', gold: ['60 分'] },
  { q: '错题本里有多少道题', gold: ['22 条'] },
  { q: '每天要做多少页', gold: ['70 到 80 页'] },
  { q: '简答题现在什么水平', gold: ['八类基本空着'] },
  { q: '本科学的哪个学校', gold: ['本科是湖北经济学院'] },
  { q: '哈夫曼树容易犯什么错', gold: ['漏掉一位码字'] },
  { q: '用什么脚本做 AE 自动化', gold: ['ExtendScript'] },
  { q: '图像生成的工具链', gold: ['ComfyUI'] },
  { q: 'Keystone 是什么', gold: ['Keystone'] },
  { q: '显卡是什么型号', gold: ['5080'] },
  { q: '本地跑模型的软件', gold: ['LM Studio'] },
  { q: '喜欢哪个虚拟歌手', gold: ['洛天依'] },
  { q: 'B 站都在看什么', gold: ['MAD'] },
  { q: '喜欢什么样的话术', gold: ['不喜欢被灌鸡汤'] },
  { q: '住的地方在哪', gold: ['江夏区藏龙岛'] },
  { q: '现在住宿舍吗', gold: ['已经退宿'] },
  { q: '生日是哪一天', gold: ['5 月 20 日'] },
  { q: '母亲的职业', gold: ['老师'] },
  { q: '安绪这个名字哪来的', gold: ['取了这个名字'] },
  { q: '主人的期望是什么', gold: ['真实地站在他面前'] },
  { q: '情绪低落时应该怎么做', gold: ['先被接住情绪'] },
  { q: '论文导师是谁', gold: ['贾玉福'] },
  { q: '毕业论文什么时候提交的', gold: ['12 月 6 日'] },
  { q: '格子达登录遇到什么问题', gold: ['微信扫码'] },
  // 难例：同义不同词（n-gram 会失手，用来体现方法边界而不是刷分）
  { q: '考不上怎么办', gold: ['考研目标院校'], hard: true },
  { q: '做片子用什么软件', gold: ['After Effects'], hard: true },
]

// ── 指标 ──────────────────────────────────────────────────────

function isRelevant(entry, gold) {
  return gold.some((g) => entry.content.includes(g))
}

function recallAt(hits, gold, k) {
  const top = hits.slice(0, k)
  const found = new Set()
  for (const h of top) for (const g of gold) if (h.entry.content.includes(g)) found.add(g)
  return found.size / gold.length
}

function mrr(hits, gold) {
  for (let i = 0; i < hits.length; i++) {
    if (isRelevant(hits[i].entry, gold)) return 1 / (i + 1)
  }
  return 0
}

function ndcgAt(hits, gold, k) {
  const top = hits.slice(0, k)
  let dcg = 0
  for (let i = 0; i < top.length; i++) {
    if (isRelevant(top[i].entry, gold)) dcg += 1 / Math.log2(i + 2)
  }
  // 理想 DCG：gold 全部排在最前
  let idcg = 0
  for (let i = 0; i < Math.min(gold.length, k); i++) idcg += 1 / Math.log2(i + 2)
  return idcg === 0 ? 0 : dcg / idcg
}

// ── 建库（临时目录，绝不碰真实记忆库）──────────────────────────

function buildStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-bench-'))
  const store = new MemoryStore(dir, { agentId: 'bench' })
  store.load()
  for (const content of MEMORIES) {
    store.add({ content, confidence: 0.8, source: 'extraction', agentId: 'bench', scope: 'private' }, { skipDedupe: true })
  }
  return store
}

// ── 跑三种模式 ────────────────────────────────────────────────

const MODES = ['keyword', 'vector', 'hybrid']
const K = 6
const report = { meta: { memories: MEMORIES.length, queries: QUERIES.length, k: K }, modes: {} }

for (const mode of MODES) {
  const store = buildStore()
  const perQuery = []
  const latencies = []
  let sumR1 = 0
  let sumR3 = 0
  let sumR6 = 0
  let sumMrr = 0
  let sumNdcg = 0

  for (const { q, gold, hard } of QUERIES) {
    const t0 = process.hrtime.bigint()
    const hits = store.search(q, { topK: K, mode, agentId: 'bench', minScore: 0 })
    const t1 = process.hrtime.bigint()
    const ms = Number(t1 - t0) / 1e6
    latencies.push(ms)

    const r1 = recallAt(hits, gold, 1)
    const r3 = recallAt(hits, gold, 3)
    const r6 = recallAt(hits, gold, K)
    const m = mrr(hits, gold)
    const n6 = ndcgAt(hits, gold, K)
    sumR1 += r1
    sumR3 += r3
    sumR6 += r6
    sumMrr += m
    sumNdcg += n6
    perQuery.push({ q, hard: !!hard, r1, r3, r6, mrr: m, ndcg6: n6, ms: +ms.toFixed(2), hits: hits.slice(0, 3).map((h) => h.entry.content.slice(0, 30)) })
  }

  const n = QUERIES.length
  latencies.sort((a, b) => a - b)
  report.modes[mode] = {
    recall1: +(sumR1 / n).toFixed(4),
    recall3: +(sumR3 / n).toFixed(4),
    recall6: +(sumR6 / n).toFixed(4),
    mrr: +(sumMrr / n).toFixed(4),
    ndcg6: +(sumNdcg / n).toFixed(4),
    latencyAvgMs: +(latencies.reduce((a, b) => a + b, 0) / n).toFixed(2),
    latencyP95Ms: +latencies[Math.floor(n * 0.95)].toFixed(2),
    perQuery,
  }
}

// ── 输出 ──────────────────────────────────────────────────────

const header = ['模式', 'Recall@1', 'Recall@3', 'Recall@6', 'MRR', 'nDCG@6', '平均延迟(ms)', 'P95(ms)']
const rows = MODES.map((m) => {
  const r = report.modes[m]
  return [m, r.recall1, r.recall3, r.recall6, r.mrr, r.ndcg6, r.latencyAvgMs, r.latencyP95Ms]
})

console.log(`\n数据集：${MEMORIES.length} 条记忆 / ${QUERIES.length} 条查询 / top-k=${K}\n`)
const widths = header.map((h, i) => Math.max(String(h).length, ...rows.map((r) => String(r[i]).length)) + 2)
const line = (cells) => cells.map((c, i) => String(c).padEnd(widths[i])).join('')
console.log(line(header))
console.log(widths.map((w) => '─'.repeat(w)).join(''))
for (const r of rows) console.log(line(r))

console.log('\n难例（同义不同词，n-gram 方法的已知短板）：')
for (const m of MODES) {
  const hard = report.modes[m].perQuery.filter((p) => p.hard)
  const avg = hard.reduce((a, b) => a + b.r6, 0) / hard.length
  console.log(`  ${m.padEnd(8)} Recall@6 = ${avg.toFixed(3)}`)
}

const out = path.join(__dirname, 'results.json')
fs.writeFileSync(out, JSON.stringify(report, null, 2), 'utf8')
console.log(`\n逐查询明细已写入 ${out}`)
