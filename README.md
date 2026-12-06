# dsh-nexus-memory

> 给 [DeepSeek Harness](https://github.com/deepseek-ai) 的分层记忆插件：**零 npm 依赖的纯 JS**，
> 用「分层存储 + 多智能体命名空间 + 三路融合检索」把 agent 的长期记忆压进每次调用几千字符的预算里。

一句话概括它能干什么：**每个模型步骤前，只把和当前这句话最相关的几条记忆注入上下文**，
而不是把整本记忆笔记塞进 system prompt。

- 记忆分层：L1 长期语义 / L2 会话工作 / L3 临时上下文，在线晋升与降级
- 多智能体：`agentId` 隔离 + `shared` 共享黑板 + 同主题键冲突消解
- 检索：关键词覆盖率 × 字符 n-gram 余弦 × 新近性，三路加权后再乘层级权重
- 成本：单轮注入增量有**严格上界**（默认 2400 字符），与库规模无关
- 可审计：每一次提取、注入、迁移、淘汰都写 `trace.jsonl`

## 为什么需要分层

扁平记忆池有个绕不开的问题：**「主人的生日是 5 月 20 日」和「刚才在问微信扫码为什么登不进去」
抢同一个 top-k 名额**。聊得越多，短期噪声越容易把长期事实挤到排序深处。

本插件把「重要性」从「是否被访问过」里解耦出来，变成**存储属性**：

| 层 | 名称 | 内容 | 检索权重 | 新记忆保护 | 淘汰保留期 |
|---|---|---|---|---|---|
| **L1** | 长期语义记忆 | 身份、偏好、关系、长期计划 | 1.00 | 7 天 | 30 天 |
| **L2** | 会话工作记忆 | 当前任务上下文、中间结论 | 0.92 | 3 天 | 14 天 |
| **L3** | 临时上下文 | 一次性观察、临时状态 | 0.78 | 1 天 | 7 天 |

写入时自动定层：无 LLM 的检查点 → L3；置信度 ≥ 0.85 的事实 → L1；其余 → L2。
之后靠**命中次数**在线晋升：L3 命中 3 次升 L2，L2 命中 5 次升 L1（都要存活 ≥ 1 天，防抖动）。

## 架构

```
                    ┌──────────────── agent/pre-step ────────────────┐
   用户消息 ────────▶│ 1. 取真实用户消息做查询（排除插件自身注入）      │
                    │ 2. 三路打分：关键词 / 向量 / 新近性             │
                    │ 3. × 层级权重 → top-k → 预算硬截断              │──▶ 注入包 ≤ 2400 字符
                    │ 4. 表层去重（未被压缩遮蔽的不重复注入）          │
                    └────────────────────────────────────────────────┘
                                      ▲
   turn/end ──▶ Tier 1 检查点 ────────┤          ┌── L3 临时上下文
                (无 LLM，原创文本)      │          │
   压缩前 ────▶ Tier 2 LLM 提取 ──────┼──▶ 分层 ──┼── L2 会话工作记忆 ──▶ 命中晋升 ──▶ L1 长期语义记忆
                (蒸馏成置信度条目)      │          │
   disposed ──▶ Tier 3 紧急保存 ──────┘          └── 冲突消解（同 key 打 supersededBy）
   每 6h ─────▶ 层级迁移 + 遗忘维护（S = 0.30R + 0.40C + 0.30F）
```

## 检索质量（可复现）

`node bench/run.mjs` 在 38 条合成记忆 / 28 条查询上的真实结果（top-k = 6，同一库、同一查询集）：

| 模式 | Recall@1 | Recall@3 | Recall@6 | MRR | nDCG@6 | 平均延迟 |
|---|---|---|---|---|---|---|
| keyword（v0.1 行为） | **0.714** | 0.821 | 0.857 | 0.775 | 0.818 | 0.19 ms |
| vector（纯余弦） | 0.429 | 0.500 | 0.500 | 0.464 | 0.496 | 0.06 ms |
| hybrid（默认） | 0.679 | **0.857** | **0.893** | 0.775 | **0.828** | 0.21 ms |

怎么读这张表（不吹）：

- 混合检索**不是全面碾压**。它在 Recall@3/@6 与 nDCG 上更好，说明「该召回的东西能排进前六」；
  但 Recall@1 略低于纯关键词，因为向量分偶尔把语义相近、字面不精确的条目顶到第一位。
- 纯向量明显更差——中文短文本上字符 n-gram 余弦不足以单独支撑排序，它只适合当补充分量。
- 延迟差异可以忽略（0.19 → 0.21 ms，多出来的是向量比对）。
- **同义不同词的难例三种模式都是 0**：说「考不上」检索不到「录取」这类记忆。
  这是 n-gram 方法的结构性短板，要解决得上 embedding，属于 v0.4 的课题。

## 多智能体命名空间

```js
store.add({ content: '主人的论文导师是贾玉福', agentId: 'anxu', scope: 'shared', key: 'master.thesis.advisor' })
```

- `agentId`：写入者身份，必须是**稳定逻辑身份**（不能用会话 id，否则换会话就失忆）
- `scope: 'private'`：只有该 agent 检索得到；`scope: 'shared'`：所有 agent 共用（团队黑板）
- `key`：可选主题键。同 key 的条目互斥——后写入的矛盾事实顶掉旧的，
  旧的打 `supersededBy` 标记**但不删除**，保留「为什么改口」的完整链路
- 决胜分：`c = 0.65×置信度 + 0.35×新近性`，分高者胜

历史数据（v0.1 写入、无命名空间字段）迁移时一律补成 `agentId='default' + scope='shared'`，
保证任何身份的会话都还看得见旧记忆——**这条不变量破坏了，表现就是「突然什么都不记得」**。

## 安装

```bash
# 1. 把本仓库放到任意目录，然后在 profile 里 link 它
cd ~/.dsh/profiles/web
#    package.json → dependencies 加 "dsh-nexus-memory": "link:<本仓库绝对路径>"
#                  dsh.profile.bundles 加 "dsh-nexus-memory"
pnpm install
# 2. 重启 dsh web（GUI → 设置 → 服务控制 → 重启）
```

插件自带 `cordis.patch.yml`，启动即向组合里插入 `nexus-memory` 行，不用手改 profile 的组合文件。

## 配置

| 键 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 总开关 |
| `dataDir` | `~/.dsh/storages/nexus-memory` | 记忆库目录（memory.json + meta.json + trace.jsonl） |
| `agentId` | `default` | 本会话的写入身份（多智能体隔离用） |
| `searchMode` | `hybrid` | `hybrid` / `keyword` / `vector` |
| `promoteEnabled` | `true` | 层级晋升降级开关 |
| `injectBudgetChars` | `2400` | 注入预算（字符）。调低更省 token，调高上下文更全 |
| `topK` | `6` | 单步召回条数 |
| `injectEnabled` / `extractEnabled` / `forgetEnabled` / `ragCleanEnabled` | `true` | 各功能开关 |
| `notebookPath` | 空 | 可选，启动时从 Markdown 笔记导入长期记忆（幂等） |
| `notebookWriteback` | `true` | 新提取的记忆是否回写笔记 |

## 模型工具

`nexus_memory` 工具，四个动作：

- `status` — 库统计（总数 / 置信度分布 / **分层分布** / agent 分布 / 向量缓存命中）
- `recall` — 按关键词检索，返回条目 + 分数 + 层级 + 创建日期
- `audit` — 最近 20 条追溯记录（提取 / 注入 / 迁移 / 淘汰）
- `forget` — 强制遗忘指定 id

## 测试

```bash
node test/v030.mjs      # 27 项：分层、命名空间、冲突消解、晋升降级、旧库迁移、预算截断
node bench/run.mjs      # 检索质量对照实验（keywords / vector / hybrid）
```

测试全部在 `mkdtemp` 的临时目录里跑，不会碰真实记忆库。

## 数学分析

算法的复杂度、可行性、高效性与收敛性证明见 [`docs/ALGORITHM.md`](docs/ALGORITHM.md)。

## 已知边界

- **无语义嵌入**：检索靠字符 n-gram，同义不同词召回不了（bench 里的难例佐证）
- **单机单进程**：没有跨进程的一致性协议，多进程同时写同一 `memory.json` 会互相覆盖
- **冲突消解靠 `key`**：没写 `key` 的矛盾事实不会被自动识别，只能靠去重和置信度排序
- **层级判定的时间常数偏保守**：晋升要存活 ≥ 1 天，短期会话里 L3 很难升上来

## 致谢与出处

- 记忆架构与遗忘算法移植自 [yuanchu114514-spec/nexus-brain](https://github.com/yuanchu514514-spec/nexus-brain)
  （AstrBot 插件，FAISS 向量记忆 + 置信度分级）
- 上下文预算与防记忆投毒的设计参考了 Mem0 的上下文压缩系列文章、COMA 的自适应预算、
  R3Mem 的可逆压缩、HAMR 的分层记忆架构
- DSH 侧的挂接方式参考了 [EchoCore](https://github.com/mook-wenyu/EchoCore) 的 `agent/pre-step` + `compaction/summary` 组合

## License

MIT
