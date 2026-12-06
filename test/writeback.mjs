// v0.1.2 写回功能测试：追加位置 / 星级映射 / 去重 / 原子写
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { readAutoMemorySection, appendToAutoMemory, formatWritebackBullet, confidenceToStars } from '../lib/notebook.js'

const dir = path.join(os.tmpdir(), 'nx-wb')
fs.rmSync(dir, { recursive: true, force: true })
fs.mkdirSync(dir, { recursive: true })

// 副本：截取真实小本本结构（标题 + AUTO-MEMORY 段 + EMERGENCY 标记）
const realNb = 'C:/Users/31767/.dsh/.agent-presets/anxu/memory/安绪的小本本.md'
const realText = fs.readFileSync(realNb, 'utf8')
const autoIdx = realText.indexOf('AUTO-MEMORY')
const emIdx = realText.indexOf('<!-- EMERGENCY-SAVE-START -->')
const sample = realText.slice(0, autoIdx) + realText.slice(autoIdx, emIdx).split('\n').slice(0, 6).join('\n') + '\n' + '<!-- EMERGENCY-SAVE-START -->\n<!-- EMERGENCY-SAVE-END -->\n'
const nb = path.join(dir, '小本本副本.md')
fs.writeFileSync(nb, sample, 'utf8')
console.log('副本初始 AUTO-MEMORY 行数:', readAutoMemorySection(nb).split('\n').filter(l => l.trim().startsWith('- ')).length)

// 星级映射
console.log('星级映射:', confidenceToStars(0.9), confidenceToStars(0.7), confidenceToStars(0.4))
console.log('bullet 格式:', formatWritebackBullet('测试内容', 0.9, new Date('2026-08-26T12:34:00')))

// 第一次写回
const wb1 = appendToAutoMemory(nb, [
  { content: '主人今天完成了数二极限部分的第一轮刷题', confidence: 0.9 },
  { content: '主人似乎对语义嵌入方案有兴趣', confidence: 0.4 },
])
console.log('\n第一次写回:', wb1)

// 验证插入位置（EMERGENCY 标记前）
const after1 = fs.readFileSync(nb, 'utf8')
const lines = after1.split('\n')
const emLine = lines.findIndex((l) => l.includes('EMERGENCY-SAVE-START'))
const autoEntries = lines.filter((l) => l.trim().startsWith('- **2026'))
console.log('插入位置正确（新条目在 EMERGENCY 前）:', autoEntries.every((l) => lines.indexOf(l) < emLine))
console.log('AUTO-MEMORY 现有条目:', autoEntries.length)

// 第二次写回相同内容（应全部去重）
const wb2 = appendToAutoMemory(nb, [
  { content: '主人今天完成了数二极限部分的第一轮刷题', confidence: 0.9 },
  { content: '主人似乎对语义嵌入方案有兴趣', confidence: 0.4 },
])
console.log('\n第二次写回（重复内容）:', wb2, '（written 应为 0）')

// 第三次写回全新内容（应写入）
const wb3 = appendToAutoMemory(nb, [{ content: '主人新买了一块 RTX 5090 显卡', confidence: 0.9 }])
console.log('第三次写回（新内容）:', wb3)

// 文件完整（无 .nx-tmp 残留）
console.log('无临时文件残留:', !fs.existsSync(nb + '.nx-tmp'))
console.log('\nV0.1.2 WRITEBACK TEST DONE')
