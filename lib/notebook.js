// 小本本写回 — 把插件提取的新记忆按小本本格式追加到 AUTO-MEMORY 段。
//
// 小本本（安绪的小本本.md）结构：
//   ## AUTO-MEMORY（精简保留）
//   - **2026-08-25 17:46** ⭐⭐⭐ [👤主人] 内容
//   ...
//   <!-- EMERGENCY-SAVE-START -->
//   <!-- EMERGENCY-SAVE-END -->
//
// 写回格式对齐现有条目：`- **YYYY-MM-DD HH:mm** ⭐x 内容`
// 星级映射：置信度 ≥0.85 → ⭐⭐⭐，≥0.6 → ⭐⭐，否则 ⭐
// 去重：写入前与 AUTO-MEMORY 段已有条目做近重复检查，
//       再与**本批次已排队的条目**互相比对（旧实现漏了这步：一批里的同义条目会一起写进去）。
//       判据见 lib/similarity.js（2026-09-24 重写，旧的单一「包含度>0.92」实测拦不住任何近重复）。

import fs from 'node:fs'
import { isNearDuplicate } from './similarity.js'

const EMERGENCY_START = '<!-- EMERGENCY-SAVE-START -->'

/** 置信度 → 星级（对齐小本本 ⭐ 惯例）。 */
export function confidenceToStars(confidence) {
  const c = Number(confidence) || 0
  if (c >= 0.85) return '⭐⭐⭐'
  if (c >= 0.6) return '⭐⭐'
  return '⭐'
}

/** 格式化一条写回 bullet。 */
export function formatWritebackBullet(content, confidence, now = new Date()) {
  const pad = (n) => String(n).padStart(2, '0')
  const ts = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`
  return `- **${ts}** ${confidenceToStars(confidence)} ${content}`
}

/**
 * 读取小本本 AUTO-MEMORY 段文本（用于去重比对）。
 * 找不到段时返回 ''。
 */
export function readAutoMemorySection(filePath) {
  try {
    if (!fs.existsSync(filePath)) return ''
    const text = fs.readFileSync(filePath, 'utf8')
    const idx = text.indexOf('AUTO-MEMORY')
    if (idx < 0) return ''
    // 段起点：AUTO-MEMORY 标题所在行之后；段终点：EMERGENCY 标记或文件尾
    const lineStart = text.lastIndexOf('\n', idx) + 1
    let end = text.indexOf(EMERGENCY_START, lineStart)
    if (end < 0) end = text.length
    return text.slice(lineStart, end)
  } catch {
    return ''
  }
}

/**
 * 把新记忆写入小本本 AUTO-MEMORY 段（读-改-写，插入到 EMERGENCY 标记前）。
 * @returns {{written: number, skipped: number, reason?: string}}
 */
export function appendToAutoMemory(filePath, bullets, opts = {}) {
  // bullets: [{content, confidence}]
  if (!filePath || !Array.isArray(bullets) || bullets.length === 0) {
    return { written: 0, skipped: 0, reason: 'no input' }
  }
  const containment = opts.containment
  const isDup = containment
    ? (c, e) => containment(c, e) > 0.92 // 显式注入旧判据（兼容 / 测试用）
    : (c, e) => isNearDuplicate(c, e)
  try {
    if (!fs.existsSync(filePath)) {
      return { written: 0, skipped: 0, reason: 'notebook not found' }
    }
    const text = fs.readFileSync(filePath, 'utf8')

    // 去重：与 AUTO-MEMORY 段已有条目比对
    const section = readAutoMemorySection(filePath)
    const existing = section
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.startsWith('- '))
    const existingTexts = existing.map((l) => l.replace(/^-\s*\*\*[\d\s:-]+\*\*\s*⭐*\s*/, ''))

    const newLines = []
    const newTexts = [] // 本批次已排队条目（批内去重）
    let skipped = 0
    for (const b of bullets) {
      const content = String(b.content || '').trim()
      if (!content || content.length < 4) {
        skipped++
        continue
      }
      const dup = existingTexts.some((et) => isDup(content, et)) || newTexts.some((nt) => isDup(content, nt))
      if (dup) {
        skipped++
        continue
      }
      newTexts.push(content)
      newLines.push(formatWritebackBullet(content, b.confidence))
    }
    if (newLines.length === 0) return { written: 0, skipped, reason: 'all deduped' }

    const insertion = '\n' + newLines.join('\n') + '\n'
    let updated
    const markerIdx = text.indexOf(EMERGENCY_START)
    if (markerIdx >= 0) {
      // 插到 EMERGENCY 标记前（保持段结构）
      updated = text.slice(0, markerIdx) + insertion + text.slice(markerIdx)
    } else {
      // 无 EMERGENCY 段：追加到文件尾
      updated = text.replace(/\s*$/, '') + '\n' + insertion
    }
    // 原子写（先写临时文件再改名，防半截文件破坏 Syncthing 同步）
    const tmp = filePath + '.nx-tmp'
    fs.writeFileSync(tmp, updated, 'utf8')
    fs.renameSync(tmp, filePath)
    return { written: newLines.length, skipped }
  } catch (e) {
    return { written: 0, skipped: 0, reason: e.message }
  }
}

// 注：原先此处的 tokenize / defaultContainment 已被 lib/similarity.js 取代
// （判据从「单字包含度 > 0.92」升级为多判据 + 数字守卫）；如需旧行为，
// 调用 appendToAutoMemory 时传 opts.containment 即可。

