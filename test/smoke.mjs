// 冒烟测试：纯逻辑模块（store / forgetting / ragclean）
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import { MemoryStore } from '../lib/store.js'
import { forgettingScore, shouldEvict } from '../lib/forgetting.js'
import { cleanRagBlocks } from '../lib/ragclean.js'

const dir = path.join(os.tmpdir(), 'nx-smoke')
fs.rmSync(dir, { recursive: true, force: true })

const store = new MemoryStore(dir)
store.load()

let r1 = store.add({ content: '主人考研目标是湖北大学085410，数二高数已学完', confidence: 0.9 })
let r2 = store.add({ content: '主人考研目标是湖大085410', confidence: 0.9 })
let r3 = store.add({ content: '主人今天背了110个单词', confidence: 0.7 })
console.log('add1:', r1.added, r1.id, '| add2(dedupe expect false):', r2.added, '| add3:', r3.added)

const hits = store.search('考研 目标 湖大', { topK: 3, minScore: 0.2 })
console.log('search hits:', hits.map(h => h.entry.content.slice(0, 20) + ' score=' + h.score.toFixed(2)))

const old = { id: 'x', content: '很久没提的事', confidence: 0.4, createdAt: '2026-01-01T00:00:00Z', lastAccessAt: '2026-01-01T00:00:00Z', accessCount: 0 }
const now = Date.parse('2026-08-25T00:00:00Z')
console.log('forgetting score (old low-conf):', forgettingScore(old, now).toFixed(3), '| shouldEvict:', shouldEvict(old, now))
const protectedEntry = { id: 'y', content: '主人妈妈生日5月20日', confidence: 0.9, createdAt: '2026-01-01T00:00:00Z', lastAccessAt: '2026-01-01T00:00:00Z', accessCount: 2 }
console.log('protected (high-conf accessed) shouldEvict:', shouldEvict(protectedEntry, now))

const cleaned = cleanRagBlocks('<RAG-Faiss-Memory>主人喜欢草莓</RAG-Faiss-Memory> 那今天吃什么？<RAG-Other/>')
console.log('rag clean:', JSON.stringify(cleaned))

store.save(true)
const store2 = new MemoryStore(dir)
store2.load()
console.log('persist roundtrip entries:', store2.entries.size, '| counter:', store2.counter)
console.log('SMOKE DONE')

