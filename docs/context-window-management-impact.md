# 上下文窗口管理修改影响分析

> 本文件审核 `context-window-mgmt` 分支 WIP 提交(round-window pointerization with read_spill retrieval)对产品行为、运行时、存储、兼容性与维护面的影响,作为后续修复与决策的归档依据。按用户要求为中文单语文档,不随 AGENTS.md 双语文档规范维护。

## 审核对象

本分析覆盖以下修改:

- `dsh-spill` 服务定义扩展:新增 `SpillId` 不透明 id 与 `readText` 按 UTF-8 字节切片读取;`dsh-spill-local` 实现会话私有文件存储(0700 目录、0600 独占写入、随机文件名)。
- `dsh-compaction-tool-result-pruner` 新增 round-window 窗口化:工具结果保留最近 `retainRecentToolRounds`(默认 10)个不同 `turn:step`,推理保留最近 `retainReasoningRounds`(默认 5)轮;出窗内容经 `ctx.spillStore` 转存,表层节点替换为语义预览指针。
- 新增 `read_spill` 检索工具,按不透明 id 取回窗口外全文。
- base bundle 默认启用窗口化配置(`retainRecentToolRounds: 10`、`retainReasoningRounds: 5`),对所有 profile 生效。
- 约 30 个工具包的模型可见描述由完整英文说明压缩为一句中文(commit 标注 snapshots pending)。
- 设计文档 [context-window-management.md](context-window-management.md) 与 desktop 启动参数调整(`--no-open`、artifactName 去空格)。

## 影响总览

| 影响面 | 修改 | 影响 | 风险 |
|---|---|---|---|
| 模型可见行为 | 窗口化 | 出窗工具结果与推理替换为指针,模型需调用 `read_spill` 取回 | 中 |
| 产品默认配置 | base bundle | 窗口化默认开启,无需 opt-in,叠加注册缺陷时全量暴露 | 高 |
| 工具使用正确性 | 描述压缩 | 模型丢失工具契约(`str_replace` 唯一性、`todo_write` 整表替换等) | 高 |
| 请求组装 | 表层替换 | `deriveMessages` 缓存按代次重建,窗口边界 KV 缓存失效 | 低 |
| 运行时开销 | pre-step 窗口化 | 每次请求前全表层扫描;出窗节点触发磁盘写与日志反向扫描 | 低 |
| 存储 | spill 文件 | 0600 文件/0700 目录/随机名;无保留与清理策略 | 低 |
| 兼容性 | 服务契约 | `SpillStore` 新增抽象方法,第三方实现需同步;事件类型全部复用 | 低 |
| CI | 描述与指针文本 | 模型可见文本快照未更新,快照门禁将失败 | 中 |
| 维护 | 文档 | 设计文档标注未实现,与已实现机制与配置位置不符 | 中 |

## 模型可见行为

- 工具结果:最近 10 个不同 `turn:step` 的工具结果保持全文内联;更早结果替换为指针。指针固定中文格式,含字节数、行数、exit code、错误标记与首末行语义预览。
- 推理:最近 5 个含 reasoning 块的 assistant 消息保持内联;更早推理块替换为指针,同消息的可见文本与工具调用块保留。
- 取回:`read_spill` 返回全文,以新 `tool/result` 事件重新进入窗口,遵守同样的窗口与字节规则;`dsh-spill-policy` 已跳过 `read_spill` 自身,避免转存-取回-再转存循环。
- 时序:窗口化在 `agent/pre-step`(prepend)修改表层,`step()` 内 `deriveMessages()` 基于表层投影,替换对本次请求生效。
- 推理剥离后模型不再看到自身旧推理,可能影响自我校准并诱发重复推理,需实测评估。

## 运行时与性能

- 每次模型请求前执行一次全表层扫描;出窗节点触发 spill 文件写与 `toolNameOf` 对事件日志的反向扫描(长会话下为 O(日志长度))。
- 窗口化替换递增 `replaceGeneration`,`deriveMessages` 投影缓存全量重建;无出窗的请求仍走增量投影。
- 存储失败(权限、ENOSPC、后端不可用)时保持内联并记录 warn,降级安全。

## 存储与安全

- spill 文件:0700 会话目录、0600 独占写入、48-bit 随机前缀文件名;默认根为 `~/.dsh/spill`(经 `dshHomePath`,尊重 `$DSH_HOME`),跨进程重启稳定,旧指针可继续解析;显式配置 root 仍可覆盖。
- id 由会话哈希与随机前缀组成,`readTextFile` 校验格式后按前缀解析,跨会话不可枚举。
- 无保留与清理策略:spill 文件在 `~/.dsh/spill` 下持续累积;文件内容与持久日志一致,不新增泄露面;取回的权威数据源是会话日志(`session.jsonl.zstd` 内的 `sourceEventSeqs`),spill 文件仅为检索副本。

## 兼容性与日志

- `SpillStore` 新增抽象 `readText`,所有实现类需同步(编译期强制);当前唯一实现为 `dsh-spill-local`。
- 窗口化复用现有事件类型(`tool/result`、`assistant/message`、`compaction/prune`),`SESSION_FORMAT_VERSION` 不变,旧日志可重放。
- 每个出窗节点在日志追加 2 条事件(`compaction/prune` + 替换),幂等保证每节点仅一次;替换事件保留 `sourceEventSeqs`,全文可从日志重建。

## 已知缺陷

- ~~`read_spill` 在 base bundle 下不注册~~(**已修复**):构造函数以 `ctx.get('tools')` 做一次性检查,而 Loader 并行激活所有条目(`EntryGroup.update` 的 `Promise.allSettled`),tools 依赖 `systemPrompt` 激活晚于 pruner,窗口指针成为死链。修复:`internal/service` 监听 + 幂等补注册,先监听后检查;新增 unit 回归与 Loader 组合测试(缺陷代码下均失败验证)。
- 工具描述压缩后关键语义丢失(唯一性要求、替换语义、状态机规则),模型误用风险上升;当前无快照钉死模型可见文本,快照门禁将失败。
- 设计文档标注「设计稿,尚未实现」,且机制(投影层剥离)与实现(表层替换)、配置位置(dsh-agent-loop 对 pruner 配置)不符,维护者会得到错误指引。

## 建议

- 修复 `read_spill` 注册(已实施):监听 `internal/service` 在 tools 出现时补注册,幂等守卫防重复;新增两个测试(晚到 tools 的 unit 回归 + 按 base bundle 声明顺序的 Loader 组合测试),均在缺陷代码下验证为失败。
- 明确工具描述方向:保留完整语义的中文翻译,或单独决策缩减;同步更新模型可见文本快照。
- 将设计文档同步为已实现机制与配置位置。
- ~~spill 保留策略~~(**已部分解决**):默认根改为持久 `~/.dsh/spill`,跨重启可解析;仍缺保留/清理策略(文件累积),建议后续按会话归档或按大小上限清理。`toolNameOf` 缓存与 10/5 默认值校准仍未做。
