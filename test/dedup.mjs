// v0.2.0 近重复判据回归测试
// 用法：cd 安绪_Nexus\nexus-memory-dsh ; node test/dedup.mjs
//
// 覆盖三件事：
//   ① 判据的召回（真重复必须合并）与 ② 精度（不同事实绝不能合并，尤其数字相反的）
//   ③ 小本本写回：既有条目去重 + **同批次内**去重 + 新记忆仍能写进去
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { isNearDuplicate, containment, jaccard, numbersCompatible } from '../lib/similarity.js'
import { appendToAutoMemory, readAutoMemorySection } from '../lib/notebook.js'

let fail = 0
const ok = (cond, name, extra = '') => {
  if (!cond) fail++
  console.log(`${cond ? '✅' : '❌'} ${name}${extra ? '  ' + extra : ''}`)
}

// ── ① 真重复：必须判重 ──
const MUST_MERGE = [
  ['主人希望平时聊天也让本地来，由本地 AI 决定要不要走线上', '主人要求：平时聊天也让本地来，由本地 AI 自己判断要不要走线上（云端）'],
  ['主人电脑装有火绒安全软件（进程 HipsTray/wsctrlsvc）', '主人电脑上装有火绒安全软件（进程 HipsTray / wsctrlsvc）'],
  ['主人自己写过 AE 的 copy-ease 脚本（复制关键帧缓动曲线）', '主人自己写过一个 copy-ease 脚本（在 AE 中复制关键帧缓动曲线）'],
  ['主人电脑用户目录为 C:\\Users\\31767\\，脚本 fix-printer-queue.ps1 放在 安绪_Nexus 下', '主人 Windows 用户目录为 `C:\\Users\\31767\\`，修复脚本 `fix-printer-queue.ps1` 放在 `安绪_Nexus` 下'],
  ['主人的邮箱是 a@b.com', '主人的邮箱是 a@b.com'],
]
console.log('── ① 真重复（应判重）──')
for (const [a, b] of MUST_MERGE) ok(isNearDuplicate(b, a), `合并「${b.slice(0, 24)}…」`)

// 已知漏判：改写幅度大的同义句不判重（宁可留重复，也不误杀两个不同事实）
const KNOWN_MISS = [
  ['主人正在备考考研数学', '主人是考研数二学生'],
  ['主人本机 LM Studio 上下文为 10240', 'LM Studio 当前加载的上下文长度是 10240'],
  ['主人正在准备 2026 年 12 月的考研初试', '主人要在 2026 年 12 月参加考研初试'],
  ['主人本地 ComfyUI 插件 See-through 版本为 v0.4.4', '主人本地装的插件是 See-through，版本 v0.4.4'],
]
console.log('\n── ①′ 已知漏判（不算失败，仅记录）──')
for (const [a, b] of KNOWN_MISS) {
  const hit = isNearDuplicate(b, a)
  console.log(`   ${hit ? '（已能判重）' : '（漏判，可接受）'}「${b.slice(0, 22)}…」`)
  if (hit) fail++ // 若将来能判重了，说明规则变强了 —— 提示更新本列表
}

// ── ② 不同事实：绝不能判重 ──
const MUST_NOT_MERGE = [
  ['主人喜欢洛天依', '主人喜欢火锅', '单字重合会把短句误杀'],
  ['LM Studio 上下文设为 8192 时速度 40 tok/s', 'LM Studio 上下文设为 10240 时速度 6 tok/s', '数字相反（旧判据在这里误杀）'],
  ['主人正在备考考研数学', '主人正在学习数据结构', '主题不同'],
  ['主人希望平时聊天由本地模型来', '主人希望本地模型保留完整人格', '主题相近但事实不同'],
  ['显卡是 RTX 5080，显存 16GB', 'CPU 是 AMD Ryzen 9 9950X', '完全不同'],
  ['主人学号 23160114', '主人手机 18602739720', '短句 + 不同数字'],
  ['主人本机 IP 是 192.168.31.61', '主人本机 IP 是 192.168.31.61，网关 192.168.31.1', '新条目带来新数字'],
  ['主人本地模型跑 43 tok/s', '主人本地模型跑 43 tok/s，显存只剩 330MiB', '新条目带来新数字'],
]
console.log('\n── ② 不同事实（绝不能判重）──')
for (const [a, b, why] of MUST_NOT_MERGE) ok(!isNearDuplicate(b, a), `保留「${b.slice(0, 26)}…」`, `(${why})`)

// ── ③ 小本本写回：既有去重 + 批内去重 + 新条目仍能进 ──
console.log('\n── ③ 小本本写回 ──')
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nx-dedup-'))
const nb = path.join(dir, '小本本.md')
fs.writeFileSync(
  nb,
  [
    '# 测试小本本',
    '## AUTO-MEMORY（精简保留）',
    '- **2026-09-01 10:00** ⭐⭐⭐ 主人的考研目标是湖北大学 085410 电子信息',
    '',
    '<!-- EMERGENCY-SAVE-START -->',
    '<!-- EMERGENCY-SAVE-END -->',
    '',
  ].join('\n'),
  'utf8',
)
const batch = [
  { content: '主人的考研目标院校是湖北大学 085410 电子信息方向', confidence: 0.9 }, // 与既有条目重复
  { content: '主人正在准备 2026 年 12 月的考研初试', confidence: 0.9 }, // 新
  { content: '主人正在准备 2026 年 12 月的考研初试，目标是湖北大学', confidence: 0.9 }, // 与本批上一条重复（超集改写；旧实现会两条都写）
  { content: '主人正在准备 2026 年 12 月的考研初试', confidence: 0.9 }, // 与本批上一条逐字重复
]
const wb = appendToAutoMemory(nb, batch)
const after = readAutoMemorySection(nb)
const lines = after.split('\n').filter((l) => l.trim().startsWith('- '))
ok(wb.written === 1, `只写入 1 条（实际 ${wb.written}，去重 ${wb.skipped}）`)
ok(lines.length === 2, `段落共 2 条（既有 + 新），实际 ${lines.length}`)
ok(after.includes('2026 年 12 月'), '新记忆确实写进去了')
ok(after.includes('085410 电子信息'), '既有条目未被破坏')
ok(fs.readFileSync(nb, 'utf8').includes('<!-- EMERGENCY-SAVE-START -->'), 'EMERGENCY 锚点完好')
fs.rmSync(dir, { recursive: true, force: true })

// ── ④ 可选：真实语料对比（9/24 整理前备份存在时才跑）──
const CORPUS = 'C:/Users/31767/安绪_Nexus/_preset-backup/安绪的小本本.md.20260924-整理前'
if (fs.existsSync(CORPUS)) {
  const text = fs.readFileSync(CORPUS, 'utf8')
  const start = text.indexOf('## AUTO-MEMORY')
  const end = text.indexOf('<!-- EMERGENCY-SAVE-START -->')
  const corpus = text
    .slice(start, end)
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.startsWith('- '))
    .map((l) => l.replace(/^-\s*\*\*[\d\s:-]+\*\*\s*⭐*\s*/, ''))
    .filter((s) => s.length >= 8)
  const kept = []
  let mergedOld = 0
  for (const b of corpus) {
    const oldDup = kept.some((k) => containment(b, k) > 0.92) // 旧判据
    if (oldDup) mergedOld++
    if (kept.some((k) => isNearDuplicate(b, k))) continue
    kept.push(b)
  }
  console.log('\n── ④ 真实语料（9/24 整理前备份）──')
  console.log(`条目 ${corpus.length} 条 → 旧判据合并 ${mergedOld} 条 / 新判据合并 ${corpus.length - kept.length} 条`)
  ok(mergedOld === 0, '旧判据在该语料上确实拦不住（佐证重写必要）')
  ok(corpus.length - kept.length > 50, `新判据合并数明显更多（${corpus.length - kept.length}）`)
}

console.log(`\n${fail === 0 ? '全部通过 ✅' : `失败 ${fail} 项 ❌`}`)
process.exit(fail === 0 ? 0 : 1)
