# 上下文窗口管理实施文档

[English](context-window-management.md) | 中文

> 设计意图与实现说明。窗口化与取回的运行细节见 [context-window-management-impact.md](context-window-management-impact.md)。

## 背景与目标

DeepSeek Harness 运行在 1M token 上下文的模型上,容量不再是约束,真正的成本来自两点:

1. 每次请求重发整个上下文,陈旧的大工具结果与思考过程被反复计费;
2. 上下文越长,模型对中段内容的注意力与检索精度越低。

目标:用「窗口内保留全文、窗口外转存指针」的分层保留策略,把活跃工作集压小,把陈旧内容变成按需取回的指针;持久日志始终完整,裁剪只发生在模型可见投影。

## 现状:不改动的原版设计

- spill 能力三件套:`dsh-spill`(服务定义,`SpillRef` = locator / bytes / retrievalHint)、`dsh-spill-local`(会话私有文件)、`dsh-spill-policy`(获取时按字节溢出)。
- 字节层保持原版:结果超过 `maxInlineBytes`(当前为 50000)时在获取时刻溢出为「head/tail 预览 + 路径提示」,模型用现有 `read` / `grep` 按路径取回。**这一层不动,只在其上做扩展。**
- `dsh-compaction-tool-result-pruner` 现有 `thresholdChars` / `headChars` / `tailChars`,仅剪枝超限结果,无窗口语义、无指针。

## 设计决策

### D1 思维链窗口:保留最近 5 轮

- 轮次定义:含 reasoning 块的 `assistant/message` 计 1 轮,从表层尾部计数。
- 最近 5 轮的 reasoning 保持全文内联;更早的 reasoning 块替换为一条指针提示,完整内容经 `ctx.spillStore` 转存,**不再进入模型可见上下文**。
- 持久日志完整保留 reasoning 块;替换只发生在表层(`surfaceOp: replace`),替换事件保留 `sourceEventSeqs`,全文可从日志重建,不产生第二处维护。
- 配置:`dsh-compaction-tool-result-pruner` 的 `retainReasoningRounds`,默认 5。

### D2 工具结果窗口:保留最近 10 轮

- 轮次定义:含工具调用的 `assistant` 步计 1 轮,按表层顺序从尾部计数,取 distinct `turn:step`。
- 最近 10 轮内的工具结果保持全文内联(仍受 D4 字节层约束);更早的工具结果整条转存 spill,模型可见位置替换为「语义预览 + 指针」。
- 配置:`retainRecentToolRounds`,默认 10,base bundle 显式设定。

### D3 指针与按需取回

- 指针用不透明 ID,不给文件路径;格式:`(结果/思考已转存:<字节数>[、首行:<预览>]。read_spill id=<id> 查看全文)`。
- 新增工具 `read_spill { id, offset?, limit? }`:按 id 从 spillStore 取回,限量返回;取回内容作为普通工具结果重新进入窗口,遵守同样的字节与窗口规则。
- 语义预览按结果类型生成:退出码、错误标记、字节数 / 行数、首尾各一行摘要。目标是让模型判断「值不值得取回」,而不是靠固定字数的字符截断。
- 持久化:默认 spill 根为 `~/.dsh/spill`(0700,经 `dshHomePath`),指针跨进程重启仍可解析。

### D4 字节层不变

获取时的 `maxInlineBytes` 溢出照旧生效,不因窗口豁免 —— 即使结果在第 10 轮内,超限也在获取时刻溢出。窗口层只决定「窗口外的内容一律指针化」。

## 关键实现注意

- 投影缓存:`deriveMessages` 目前按已见节点增量投影;窗口替换意味着旧节点的投影结果会随边界移动而改变,缓存必须按表层代次失效重建(现有 `replaceGeneration` 机制),重建结果与从头 fold 恒定等价。
- 与 compaction `replace` 的交互:replace 重写表层后,轮次计数与窗口位置按重写后的表层顺序重新计算;压缩摘要内的内容不再单独计轮。
- 不计轮的步:无 reasoning 的 assistant 步不消耗思维链窗口;无工具调用的步不消耗工具结果窗口。
- 取回循环防护:spill 策略跳过 `read_spill` 自身的结果(避免「转存 → 取回 → 再转存」循环);嵌套执行不重复转存。
- 前缀缓存:窗口外内容一旦指针化即冻结,老前缀稳定,利于 KV 缓存命中;每次请求只在窗口边界处失效一小段。

## 验证计划

- 快照:指针通知的模型可见文本逐字钉死,含语义预览格式。
- 窗口边界:第 5/6、10/11 轮交界、空轮不计数、replace 后重计数、tiny / exact limit 边界。
- 经济账:真实 API 跑若干会话,用 `token-meter` 统计每次请求计费 token 与缓存命中,校准 5 / 10 默认值;偏差大时升级为按 token 预算的窗口。
- Model Experience:改动包在 README 记录 Token / KV Cache 效果。

## 不做的事

- 不改动原版字节溢出层(`maxInlineBytes` 保持当前值)。
- 窗口内内容不做窗口指针化(字节溢出除外)。
- 不删除持久日志中的任何内容;指针化只作用于模型可见表层。
- 工具描述缩减(已保留在代码中的工作)不在本方案范围内,维持现状。
