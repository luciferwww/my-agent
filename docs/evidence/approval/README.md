# Smart Approval 最终验收

> 状态：有限范围验收已接受（2026-11-30）；本文是证据说明，不是当前契约。

## 结论

首版 exec Smart Approval 已交付：确定性规则先判断，未决调用交独立Reviewer，
未自动放行且可交互时走人工审批，否则不执行。已接受的是受控工程检查、六例真实Reviewer验证，
以及Windows/WebSocket Root的有限人工试用，**不是全平台或通用安全认证**。
当前规则见[ADR-029](../../decisions/adr-029-layered-exec-smart-approval.md)和[审批契约](../../specifications/approval-lifecycle.md#smart-exec-authorization)。

## 实际验证了什么

- 六例合成输入：3例允许、3例不允许，均符合独立参考；没有执行案例中的命令。
- 人工试用：规则放行、新Session的Reviewer放行、回退人工时显示原因、Stop后不执行、空闲时切回Manual。
- 理由透传修复通过177项聚焦检查及相关类型检查；隔离产物核对覆盖422个Host文件和62个客户端资源。

## 仍有哪些限制

- 第一次普通读取曾回退人工，其原始短理由未留存；后来另一Session成功不解释或覆盖这次结果。
- 未验证原生Linux Smart链路、真实Child人工试用、pending期间切模式及完整安装包的Host启动。
- 不保证零误拒、通用凭据检测覆盖、安全概率或尾延迟；人工试用快照也不是完整计费账单。

## 需要追查时看哪些数据

| 问题 | 原始记录 |
| --- | --- |
| 六例Reviewer的实际判定、用量和耗时 | [结果](results.json) |
| 人工试用是否真的放行或停止 | [规则放行](first-turn-verification.json)、[Reviewer放行](updated-reviewer-turn-verification.json)、[回退理由与Stop](fallback-reason-turn-verification.json) |
| 早先未放行发生了什么 | [原始事实与离线诊断](reviewer-path-diagnostic.json)；诊断替身不是真实Reviewer结论 |
| 输入和参考是否分离、请求范围是否冻结 | [案例](fixtures.json)、[参考](references.json)、[请求正文](request-texts.json)、[准备冻结](freeze.json)、[执行冻结](execution-freeze.json) |

交付源码为`a476a9a8b245e7fc7eef531ddc874a52940e97be`，逐次检查版本以JSON记录为准；
完整验收过程和限制见[归档交付Plan](../../changes/archive/approval-modernization/plan.md)。
十份JSON保持原始字节，[本地属性](.gitattributes)禁止Git换行转换，捕获时状态不回填。
冻结链可用于核对来源；参考和评分结果不得作为新的Reviewer输入，本目录不授权重跑请求。
