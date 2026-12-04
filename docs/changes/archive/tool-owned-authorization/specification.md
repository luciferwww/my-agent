# 工具主动授权 Specification：接受与承接记录

> Status: Accepted
> Date: 2026-12-03
> Owner: Project owner
> Related Plan/Decision: [Accepted Plan](plan.md)、[Change内决策接受记录](proposed-adr.md)
> Implementation: 本地实现、相关验证、本批owner试用反馈及最终review已收口；owner在结果报告后回复“继续”，按Plan所述边界确认交付，TA-4 Completed
> Authorization: TA-1后推进代码及本地验证；后续按owner指定连接限8次合成输入真实Reviewer评审，边界见Plan，不含被评审操作执行、其他环境操作或提交推送
> Authority: Change接受与交付范围记录；长久契约由下表稳定文档拥有

## Acceptance and authority handoff

Owner确认：“接受当前设计，进入正式契约整理（仅文档）”。
当时许可仅覆盖文档，不隐含代码、依赖、模型调用、服务操作或提交推送。
TA-1收口后再次“继续”，本轮按[Plan](plan.md)完成已接受范围代码与本地验证。
后续owner指定模型连接并继续后，另行完成Plan记录的8例真实Reviewer合成评审，
不执行被评审操作。

原Draft已承接到稳定契约，不再在Change复制公共API、结果、生命周期和决策正文：

| 正式owner | 已接受内容 |
| --- | --- |
| [ADR-030](../../../decisions/adr-030-tool-owned-authorization.md) | 工具提交操作、Runtime裁决；部分替代旧入口、allow、exec-only及调用级许可表达 |
| [Tools and Hooks](../../../specifications/tools-and-hooks.md#tool-authorization-evaluation) | 唯一公共类型/Schema契约、原生Promise/Error、5类操作、文件粒度、read_file与整组patch |
| [Approval Lifecycle](../../../specifications/approval-lifecycle.md) | 7个非批准code、模式、完整操作审核、最终结算、并发及原执行期限 |
| [Channel](../../../specifications/channel.md#approval-protocol) | 唯一公开View/事件类型、ID关联、CLI并发接收顺序提示、WebSocket恢复/关闭 |
| [Configuration](../../../specifications/configuration.md)、[Agent Management](../../../specifications/agent-management.md) | deny-only过滤、旧allow显式报错、直接依赖的Settings与配置投影 |
| [Subagent](../../../specifications/subagent.md#smart-authorization-context) | 保留Root真实授权、Child实际Model/任务、独立历史及取消边界 |

上述变更已实现并通过本地工程验证；Stable Spec与Current Architecture已同步。
此前有限Exec Reviewer验收不直接证明新动作的语义质量。
本轮四类操作的有限采样证据见[Plan](plan.md)，不等于全面语义认证或owner验收。
Owner在本批试用反馈、最终review及验证结果报告后再次回复“继续”，本轮按该上下文
记录为已报告交付边界的确认；不补推其他未验证场景，亦不授予额外模型/环境操作或提交推送许可。
[Research](../../../research/tool-owned-authorization-draft.md)只保留外部来源。

## Delivery acceptance scope

本轮按[Plan](plan.md)完成以下本地工程边界及单独许可的有限Reviewer评审；
owner确认仅覆盖已报告交付及本批实际试用反馈，额外真实模型/环境验证仍分开授权：

| 边界 | 所需证据 |
| --- | --- |
| API与工具申请 | 类型/Schema一致，原生Promise及7个code，无额外入口审批；read与整组patch只执行获准操作 |
| 模式与Smart | 真实绑定/用户授权保留，四类共享审核、Smart中的tool_call人工，完整规则才放行，失败正确回退 |
| 生命周期 | 多请求独立ID、原执行期限、最终校验后结算、晚到响应无效，Tool实际终态不被请求结果强改 |
| Channel与配置 | CLI并发接收顺序提示，WebSocket多请求/恢复/关闭正确；共享及named旧allow明确报错 |

以现有测试为主，仅保留必要场景，不预设新增数量；删除旧入口/allow语义的过时用例。
Unit、必要Integration/Fitness、lint/build、review及owner验收遵循
[工作流](../../../governance/development-workflow.md)。额外真实模型、owner试用和环境操作另行批准。

## Implementation boundary

不增加第二套执行器/pending、授权接入开关、always/save、持久许可管理、
规则配置语言、通用HTTP/快照/回滚框架。没有授权请求的既有能力不补形式化审批。

没有新增产品选型问题。类型字段、Schema、旧结果映射及复杂工具行为在接入时核对；
若新事实改变接受边界，停止受影响部分并回到owner确认，不以预建框架或扩大范围解决。
本地实现和验证本身不替代owner确认；本轮确认仅限上文所述，不授予额外真实模型/环境操作或提交推送许可。
