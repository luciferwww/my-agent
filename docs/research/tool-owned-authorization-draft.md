# 工具主动授权机制调研记录

> 状态：Research / 非权威参考
> 更新：2026-12-03
> 设计承接：[Archived Change Plan](../changes/archive/tool-owned-authorization/plan.md)、[正式契约承接表](../changes/archive/tool-owned-authorization/specification.md)

本页仅保留固定公开来源，不平行维护API、生命周期或实施步骤。设计已接受并承接到[ADR-030](../decisions/adr-030-tool-owned-authorization.md)、[Tools and Hooks](../specifications/tools-and-hooks.md)和[Approval Lifecycle](../specifications/approval-lifecycle.md)等正式owner。

以下仅用于核实机制，未运行外部Agent。公开协议/消费者不能证明所有原生请求产生端的行为，其他Agent的风险和拒绝策略也不自动属于my-agent。

## Copilot

VS Code `aaed1d59c26b612ed7495a34b0e154da910b0bcc`，SDK `e63bae851a95121cdbad62ace0a9a35e7533af37`。

| 证据 | 结论与边界 |
| --- | --- |
| [PermissionRequest](https://github.com/microsoft/copilot-sdk/blob/e63bae851a95121cdbad62ace0a9a35e7533af37/nodejs/src/generated/session-events.ts#L1516)、[Host展示](https://github.com/microsoft/vscode/blob/aaed1d59c26b612ed7495a34b0e154da910b0bcc/src/vs/platform/agentHost/node/copilot/copilotToolDisplay.ts#L1409) | 不同粒度的请求聚合，Host按kind及资源生成展示；类型本身不证明申请时机 |
| [Hook请求](https://github.com/microsoft/copilot-sdk/blob/e63bae851a95121cdbad62ace0a9a35e7533af37/nodejs/src/generated/session-events.ts#L13930)、[展示分支](https://github.com/microsoft/vscode/blob/aaed1d59c26b612ed7495a34b0e154da910b0bcc/src/vs/platform/agentHost/node/copilot/copilotToolDisplay.ts#L1489) | toolName/toolArgs及可选hookMessage，接近调用级请求；不是所有资源请求的外层包装 |
| [LM Tool确认兜底](https://github.com/microsoft/vscode/blob/aaed1d59c26b612ed7495a34b0e154da910b0bcc/src/vs/workbench/contrib/chat/browser/tools/languageModelToolsService.ts#L1120) | 该接入服务能补前置确认，不等于Copilot全工具入口；已有确认信息时不再叠加默认确认 |
| [Shell内部申请](https://github.com/microsoft/vscode/blob/aaed1d59c26b612ed7495a34b0e154da910b0bcc/src/vs/platform/agentHost/node/copilot/copilotShellTools.ts#L470)、[注册条件](https://github.com/microsoft/vscode/blob/aaed1d59c26b612ed7495a34b0e154da910b0bcc/src/vs/platform/agentHost/node/copilot/copilotSessionLauncher.ts#L1684) | 可选非Windows覆盖实现，在对应命令前申请新增权限；不能拼接成默认所有工具“入口加内部必问两次”的链路 |

## OpenCode V2

版本`8b3bb7dda472f62f0d5f5feca9db6d4799eca669`；[官方权限说明](https://opencode.ai/docs/permissions/)提醒V1字段与部分action名称不同。

| 链路 | 固定源码及结论 |
| --- | --- |
| 请求 | [Schema](https://github.com/anomalyco/opencode/blob/8b3bb7dda472f62f0d5f5feca9db6d4799eca669/packages/schema/src/permission.ts#L26)：action/resources/save/metadata/source/message。工具给动作/资源及预览，基础规则不自动理解metadata |
| 通用派发 | [Tool服务](https://github.com/anomalyco/opencode/blob/8b3bb7dda472f62f0d5f5feca9db6d4799eca669/packages/core/src/tool.ts#L167) -> [输入校验及tool.execute](https://github.com/anomalyco/opencode/blob/8b3bb7dda472f62f0d5f5feca9db6d4799eca669/packages/core/src/tool/runtime.ts#L42)；[可见性过滤](https://github.com/anomalyco/opencode/blob/8b3bb7dda472f62f0d5f5feca9db6d4799eca669/packages/core/src/tool.ts#L359)去掉全deny动作，所查普通链路没有额外固定人工询问 |
| 写入 | [WriteTool](https://github.com/anomalyco/opencode/blob/8b3bb7dda472f62f0d5f5feca9db6d4799eca669/packages/core/src/tool/plugin/write.ts#L57) -> [准备旧内容/diff](https://github.com/anomalyco/opencode/blob/8b3bb7dda472f62f0d5f5feca9db6d4799eca669/packages/core/src/file-write.ts#L91) -> [assert edit](https://github.com/anomalyco/opencode/blob/8b3bb7dda472f62f0d5f5feca9db6d4799eca669/packages/core/src/file-write.ts#L68) -> commit。准备已开始，不等于目标已变更 |
| 外部路径 | [authorizeExternal](https://github.com/anomalyco/opencode/blob/8b3bb7dda472f62f0d5f5feca9db6d4799eca669/packages/core/src/file-access.ts#L347)可在edit前独立检查；两个需求分别ask时可能两次确认，不是全局入口必问 |
| 规则与等待 | [匹配](https://github.com/anomalyco/opencode/blob/8b3bb7dda472f62f0d5f5feca9db6d4799eca669/packages/core/src/permission/policy.ts#L66)最后匹配优先、多资源deny > ask > allow；[evaluate](https://github.com/anomalyco/opencode/blob/8b3bb7dda472f62f0d5f5feca9db6d4799eca669/packages/core/src/permission.ts#L206)先配置deny，再保存许可及Hook；[assert](https://github.com/anomalyco/opencode/blob/8b3bb7dda472f62f0d5f5feca9db6d4799eca669/packages/core/src/permission.ts#L291)在ask时等待Deferred，而ask方法本身不等待最终决定 |
| 人工回复 | [TUI](https://github.com/anomalyco/opencode/blob/8b3bb7dda472f62f0d5f5feca9db6d4799eca669/packages/tui/src/routes/session/permission.tsx#L158)展示动作/资源/metadata -> [服务端](https://github.com/anomalyco/opencode/blob/8b3bb7dda472f62f0d5f5feca9db6d4799eca669/packages/server/src/handlers/permission.ts#L77)按Session及请求ID核验 -> [reply](https://github.com/anomalyco/opencode/blob/8b3bb7dda472f62f0d5f5feca9db6d4799eca669/packages/core/src/permission.ts#L329)结算。reject会连带拒绝同Session/来源消息pending；带反馈和不带反馈不同，[Session边界](https://github.com/anomalyco/opencode/blob/8b3bb7dda472f62f0d5f5feca9db6d4799eca669/packages/core/src/session/model-request.ts#L441)保留拒绝语义，本项目不照搬连带拒绝 |
| 保存范围 | always按[项目记录](https://github.com/anomalyco/opencode/blob/8b3bb7dda472f62f0d5f5feca9db6d4799eca669/packages/core/src/permission/saved.ts#L69)保存save；[FileAccess.always](https://github.com/anomalyco/opencode/blob/8b3bb7dda472f62f0d5f5feca9db6d4799eca669/packages/core/src/file-access.ts#L70)可给出通配范围，并不等于当前文件。本项目不引入此能力 |
| 其他边界 | [MCP适配器](https://github.com/anomalyco/opencode/blob/8b3bb7dda472f62f0d5f5feca9db6d4799eca669/packages/core/src/tool/mcp.ts#L61)在远程callTool前申请工具级许可，不自动拦截远端内部I/O；[WebFetch](https://github.com/anomalyco/opencode/blob/8b3bb7dda472f62f0d5f5feca9db6d4799eca669/packages/core/src/tool/plugin/webfetch.ts#L150)初始URL用assert，重定向仅assertNotDenied，不因ask每跳重问 |

## Codex

版本`d62166e0c83029d2be914c8debbaa9b9a2b37833`，main源码不等于所有已发布客户端的默认配置。

| 证据 | 结论与边界 |
| --- | --- |
| [ApprovalAction](https://github.com/openai/codex/blob/d62166e0c83029d2be914c8debbaa9b9a2b37833/codex-rs/core/src/tools/approvals.rs#L81)、[统一裁决](https://github.com/openai/codex/blob/d62166e0c83029d2be914c8debbaa9b9a2b37833/codex-rs/core/src/tools/approvals.rs#L551) | 聚合命令、补丁、MCP、网络及显式权限操作；请求入口不是所有Tool必经人工门禁 |
| [补丁准备动作](https://github.com/openai/codex/blob/d62166e0c83029d2be914c8debbaa9b9a2b37833/codex-rs/core/src/tools/runtimes/apply_patch.rs#L57)、[编排](https://github.com/openai/codex/blob/d62166e0c83029d2be914c8debbaa9b9a2b37833/codex-rs/core/src/tools/orchestrator.rs#L157) | 工具提供具体请求，再决定跳过、禁止或申请；部分重试可追加，也可条件复用许可，不是固定两次提示 |
| [网络请求](https://github.com/openai/codex/blob/d62166e0c83029d2be914c8debbaa9b9a2b37833/codex-rs/core/src/tools/network_approval.rs#L905)、[request_permissions](https://github.com/openai/codex/blob/d62166e0c83029d2be914c8debbaa9b9a2b37833/codex-rs/core/src/tools/handlers/request_permissions.rs#L102) | 可在运行时发现网络需求或先显式申请权限；不是注入任意工具、自动拦截全部I/O的方法 |
| [入口自动评审](https://github.com/openai/codex/blob/d62166e0c83029d2be914c8debbaa9b9a2b37833/codex-rs/core/src/tools/registry.rs#L970)、[注册选择](https://github.com/openai/codex/blob/d62166e0c83029d2be914c8debbaa9b9a2b37833/codex-rs/core/src/tools/spec_plan.rs#L1508)、[无人工回退](https://github.com/openai/codex/blob/d62166e0c83029d2be914c8debbaa9b9a2b37833/codex-rs/core/src/tools/native_tool_review.rs#L53) | NativeReview默认Disabled，部分配置/工具选择性开启；不能概括为纯入口或完全没有入口评审 |
