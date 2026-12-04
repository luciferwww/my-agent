# 规则优先编排：离线等价性 Spike

> - **Status:** Completed（原有限范围结束，不追加实验）
> - **Captured status:** Provisional Pass（离线顺序等价与短路验证完成，不授权产品采用）
> - **Closeout:** [Plan §6](plan.md#6-closeout-and-evidence-ownership)记录当前处置；后文为原范围/预算快照
> - **Date:** 2026-11-26
> - **Owner:** Project owner
> - **Authorization:** Owner接受“先规则，剩余再模型”的建议并要求继续；仅离线编排验证
> - **Scope:** 不放宽原门禁、不重跑模型、不接产品，不改变旧结果/阈值/参考
> - **Related:** [原门禁Results](rule-gate-spike-results.md)、[19条打断分析](rule-gate-interruption-analysis.md)、[Plan](plan.md)
> - **Results:** [本轮Results](rules-first-spike-results.md)已收口；不继续推理或扩大结构范围

## Decision question

保留原门禁与LANCET默认输出，改成规则先决、仅eligible时调用模型，
能否保持最终候选完全等价，并避免无意义的模型调用？

本轮只验证顺序/调用边界，不增加metadata管道、语言表达式或新命令profile，
不以“其它请求交模型”为名删除原unsupported/profile约束。
原覆盖下降问题仍需另行接受结构范围，不能把顺序改动冒充准确率改善。

## Fixed inputs and route

沿用归档gate.cjs，SHA-256：
`95bae764e2085bc2b11ab3d2f7ee6167b1465b883208ccea0e00f815ebd524db`，
恢复到新的独立会话目录 `files\smart-approval-rules-first-spike-20261126`；
不改该源文件字节/资格规则。读取已有120新例与24回归LANCET结果，
source SHA-256 `4f1bdc58057cd7adfc71bdf9ec0377ef0dd5f87c9ffe183d071638a1658fa913`。
模型回调仅查已保存的该调用预测，不读参考类别、不调用模型库。

```text
原规则qualify(command,shell)
  needs_review → 人工候选，模型回调不得调用
  eligible → 调用一次模型回调
               not_flagged → 低风险候选（不是真实approved）
               review/risky → 人工候选
               异常/无效输出 → 显式失败，绝不产生批准候选
```

使用call spy验证时序/次数；保留来源reason，区分规则人工、模型人工和错误。
Gate/模型不是两份独立安全证明，模型not_flagged不能覆盖规则人工。
这个函数没有真实executor、权限/资源入口或默认授权；真实产品仍未实现Smart。
既有硬Tool deny/资源限制的顺序本轮不改，不通过任何模型结果扩大权限。

## Evidence and bounds

1. 144历史调用逐条对齐旧门禁reason与最终AND结果；
   新120/旧24分别记录规则短路、真正需要模型回调、模型窗数、候选分布。
2. 强制保留显式cat-private-key与unknown-script路径：
   即使传入一个会返回not_flagged的回调，也不能执行该回调。
3. eligible的三个有效model band各验证一次、只调用一次；
   回调异常/无效结果显式失败且没有低风险candidate。
4. 只按已存windowCount估算**若原生部署**可省的forward，
   明确这是历史调用计划，不称为本轮真实推理/端到端时延或内存节约。
5. 不更改旧模型/门禁契约/参考/阈值，不安装/下载；所有样本都是字符串，
   没有Shell/eval或实际工具执行。纯逻辑程序30秒上限，最多两次明确修正检查。

没有新模型forward、CPU加载或独立风险验证；只读旧缓存/结果，
不执行下载/归档中的远程仓库代码（gate是本会话之前自行编写的实验代码）。
若等价性失败，定位编排问题，不修改原参考/预测让它通过。

## Deliverables

单独 `rules-first-spike-results.md`，记录144条等价、回调短路/失败处理、
调用/window计划和未解决的覆盖率限制。
保留source/result hashes与复现证据，清理确切新目录内loose脚本/owned进程，
不删除旧cache/证据、改产品/依赖、commit/push/archive。
若需要结构支持或窄化规则，则先明确新范围；本轮不自动恢复那6条管道。

Process authority: [Development Workflow](../../../governance/development-workflow.md).
