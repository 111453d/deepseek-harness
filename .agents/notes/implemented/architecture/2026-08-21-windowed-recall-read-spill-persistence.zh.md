# Agent Note: 窗口化取回——迟到的工具注册与持久化 spill 根

Status: implemented

[English](2026-08-21-windowed-recall-read-spill-persistence.md) | 中文

## 问题

轮次窗口 pruner 将出窗的工具结果与推理块替换为指针文本,并把原文转存到 `dsh-spill` 存储;`read_spill` 检索工具必须注册成功,指针才可达。两个缺陷在默认配置下破坏了这条链:

- Loader 并行激活所有条目(`EntryGroup.update` 对条目执行 `Promise.allSettled`,与声明顺序无关),因此依赖 `systemPrompt` 才激活的 `tools` 服务可能晚于 pruner fiber 出现。pruner 构造函数只做一次性的 `ctx.get('tools')` 存在性检查,仅当服务已就位时才注册 `read_spill`;常见时序下检查落空,spill 文件照常落盘,但所有窗口指针成为死链。
- 默认 spill 根是进程私有的临时目录(经 `mkdtemp` 的 `/tmp/dsh-spill-<随机>`),每次进程重启都会新建根目录,使此前进程写入的全部指针失效——尽管原文始终保留在持久会话日志中。

## 决策

注册改为跟随服务生命周期,而非一次性检查。`ToolResultPruner` 在存在性检查之前挂载 `ctx.on('internal/service', …)` 监听(与 `tool-subagent` 的 provider 处理顺序一致),按 `name === 'tools'` 过滤,并经幂等同步步骤注册:服务缺席时 `ctx.get('tools')` 提前返回,已注册时 `tools.get('read_spill')` 提前返回,唯一副作用是 `tools.register(defineTool(…))`。监听与同步共用同一代码路径,监听挂载前到达的服务与挂载后到达的服务都收敛到一次注册;监听随 fiber 销毁,工具随 `tools` 层 effect 在释放时移除。

默认 spill 根改为持久化且按机器稳定:`dshHomePath('spill')` —— 默认为 `~/.dsh/spill`,尊重 `$DSH_HOME`,懒创建且权限 `0700`。会话子目录保留既有 `0600` 文件与 48-bit 随机前缀,跨会话隔离属性不变;显式 `root` 配置仍可覆盖默认值。窗口指针因此跨进程重启仍可解析;`read_spill` 取旧 id 失败仅发生于旧版按 tmpdir 方案写入的进程。

推理指针在字节数与 id 之外附带首行预览(`。首行:…`),与工具结果指针的预览对齐,模型可在取回前判断相关性。

## 曾考虑的替代方案

**将 `tools` 加入 `static inject`。** 否决:把可选注册变成硬依赖——不含 `tools` 的组合会让整个 pruner fiber 永久等待(fiber.await 永不 resolve),而不是像现在这样继续窗口化;只加载 token-meter 与 pruner 的 loader 组合测试也会挂起。pruner 的窗口化与工具注册表无关,只有指针解析需要它。

**在 `setImmediate` 或 `loader.await()` 之后注册。** 否决:pruner 不拥有 loader 生命周期,定时器不是可随 fiber 释放的 effect,且服务在定时器与检查之间注册时竞态依旧。

**改从会话日志回读 spill 而非文件存储。** 本次否决:持久日志是权威数据源、`sourceEventSeqs` 是重建路径,但文件存储保持读取 O(1) 且工具简单;日志回读留作后续泛化。相关 [recallable-compaction 提议](../../proposed/feature/2026-07-06-recallable-compaction.md) 是不同机制(索引 stub + 基于日志的 `history_read`),保持独立。

## 后果

base bundle 默认配置(窗口化工具结果与推理)现在拥有可解析的指针链:注册无竞态,spill 根跨重启存续。spill 文件在 `~/.dsh/spill` 持续累积,尚无保留策略;会话目录由持久会话 id 派生,同一 id 空间跨重启保持有效。文件保持 `0700` 根下的 `0600`,仅所有者可读。两个新测试——晚到 tools 的单元回归与按 base bundle 真实声明顺序运行的 Loader 组合用例——在旧的一次性检查代码下均失败,修复后通过。
