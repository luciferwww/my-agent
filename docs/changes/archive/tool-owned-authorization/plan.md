# 工具主动授权 Change Plan

> Status: Accepted
> Date: 2026-12-03
> Owner: Project owner
> Classification: Architecture Slice
> Organization: Archived completed Change, 2026-12-04; scoped commit authorized, no push
> Authorization: 已接受范围代码、本地验证及owner试用反馈修复已获“继续”；真实Reviewer许可仅限已完成的8例合成评审，不执行被评审操作；最终review及文档收口不包含其他环境操作或提交推送
> Design: [接受与承接记录](specification.md)
> Decision: [ADR-030](../../../decisions/adr-030-tool-owned-authorization.md)、[Change内接受记录](proposed-adr.md)
> Process authority: [Development Workflow](../../../governance/development-workflow.md)

## 1. 目标与当前状态

将Runtime统一入口审批改为工具/适配器按需提交具体操作请求，复用现有裁决、执行与人工交互设施。已接受设计承接到下表稳定契约；Change的Specification只保留接受/交付范围，[Research](../../../research/tool-owned-authorization-draft.md)只保留外部来源。

Owner此前确认“接受当前设计，进入正式契约整理（仅文档）”。Plan和设计Accepted，TA-1于2026-12-04完成文档收口；随后再次“继续”，推进已接受范围的代码实施和本地验证。当前代码、本地验证、假Model下的真实CLI/浏览器受控交互，以及四类操作的8例合成输入真实Reviewer评审均已完成，Current Architecture按实现事实同步。Owner后续已在自行启动的实例试用，并报告本批UI反馈无新问题；最终差异审查及相关修复验证收口、TA-4进入In Review并报告结果后，owner再次回复“继续”。本轮按该上下文记录为已报告交付边界的确认，TA-4为Completed，不将有限采样或本批反馈扩大为所有场景的验收结论。

工作分支为`feature/tool-owned-authorization`，从`04caa14355bebf30c9ef61f9345b0d1de7e199a9`创建。原有未提交文档清理已保留，不属于本Change的实现或提交范围。

## 2. 范围与非目标

- 公共Tool授权API、5类操作、原生Promise/共享Error、独立请求ID和最终结算。
- 删除Runtime自动生成的入口approval；deny仅过滤工具，移除旧allow字段并明确拒绝旧配置，不自动修改用户文件。
- Smart目标支持exec/read/write/webfetch，共享Reviewer；该模式下tool_call先人工，首版仅有限内置规则。
- 内置文件/搜索、Exec、WebFetch等需要申请的实际操作接入；不为process、Memory、task等强制新增请求。
- CLI/WebSocket请求、查询、回答和关闭的1:N关联及必要展示适配。

不新增另一套执行器/pending注册表、授权接入模式开关、规则配置语言、always/save、持久许可管理、通用回滚或通用HTTP请求框架；不为假设边界继续扩展操作类型。

## 3. 工作项与Gate

| ID | 工作 | 状态 | 依赖与完成条件 |
| --- | --- | --- | --- |
| TA-0 | 收敛Plan、Spec及ADR提案 | Completed | owner已整体接受当前设计，并限定下一步仅整理正式契约 |
| TA-1 | 落实必要正式契约 | Completed | TA-0；稳定契约/决策承接及文档检查已完成，本次“继续”仅按文档收口处理，不包含Delivery许可 |
| TA-2 | 接入Tool API、Runtime、Framework及工具申请点 | Completed | 公共类型/Schema、真实execution绑定、请求scope/result记录及最终结算已实现；旧入口/allow移除，保留原超时和唯一Tool终态 |
| TA-3 | 接入CLI/WebSocket及历史关联消费者 | Completed | 公共View与结果、Origin绑定过滤、独立ID关闭/恢复、CLI顺序提示和浏览器多请求已实现；不覆盖原Tool输入 |
| TA-4 | 相关验证、review及owner验收 | Completed | 本地工程验证、假Model受控CLI/浏览器验证、8例真实Reviewer合成评审、本批owner试用反馈及最终review已收口；owner在收到review结果及待确认状态后回复“继续”，按已报告边界确认交付，不扩大其他场景或操作许可 |

实施时优先以read_file和整组patch验证共用闭环，再完成范围内实际申请点；不是只迁移两个示例就删除其余必需保护。工作顺序不引入长期兼容分支或先行扩展功能。

### 正式契约归属

| 正式owner | 已接受调整 |
| --- | --- |
| [ADR-030](../../../decisions/adr-030-tool-owned-authorization.md) | 部分替代ADR-029统一入口、exec-only及调用级许可表达；同步标明ADR-012审批触发与ADR-023的allow/Settings被替代部分，其他历史决策与证据不改 |
| [Tools and Hooks](../../../specifications/tools-and-hooks.md) | 上下文授权能力、准入与操作许可分离；保留Hook/校验、执行接受及唯一Tool结果 |
| [Approval Lifecycle](../../../specifications/approval-lifecycle.md) | 请求级结果/错误、当前模式、执行超时、最终结算及人工回退 |
| [Channel](../../../specifications/channel.md) | 公共View、requested/closed薄封装、请求ID及多审批展示 |
| [Configuration](../../../specifications/configuration.md)、[Agent Management](../../../specifications/agent-management.md) | 旧allow及其Settings/继承投影移除，启动与保存显式报错，保留其他配置和后续Turn策略发布 |
| [Subagent](../../../specifications/subagent.md) | deny-only及Root授权、Child实际Model/任务、独立历史的必要接入说明 |

TA-1按明确许可整理上述权威文档，不添加到Research/Change的反向权威依赖。本轮代码验证后同步Stable Spec与Current Architecture，仅记录本地可验证的实现事实，保留历史真实Reviewer证据及owner验收边界。

## 4. 主要改动落点

| 当前源码 | 必要衔接 |
| --- | --- |
| [环境贡献](../../../../src/builtins/tools/environment/contribution.ts)、[Registry](../../../../src/core/registry/types.ts)、[Tool类型](../../../../src/core/tools/types.ts)、[公共API](../../../../src/extension/api/index.ts) | 保留捕获的真实实现，提供共享操作、错误和执行上下文能力 |
| [Runner](../../../../src/core/runner/AgentRunner.ts)、[Framework契约](../../../../src/core/runner/async-tools/contracts.ts)、[实现](../../../../src/core/runner/async-tools/framework.ts) | 删除外层申请点，保留硬检查及原超时；在本execution内注入授权能力和请求归属 |
| [Runtime](../../../../src/runtime/RuntimeApp.ts)、[Smart](../../../../src/runtime/policy/smart-approval.ts)、[Exec规范化](../../../../src/builtins/tools/environment/process/exec-tool.ts)、[Reviewer上下文](../../../../src/runtime/policy/reviewer-context.ts) | 复用实际Model、Root授权、Child边界及用量，按操作构造审核事实 |
| [Tool策略](../../../../src/runtime/policy/tool-approval-policy.ts)、[审批结果](../../../../src/core/approval/types.ts)、[交互管理器](../../../../src/runtime/turn-interaction/TurnInteractionManager.ts) | allow移除，结果显式映射，原pending使用同一请求ID并调整最终结算时机 |
| [read_file](../../../../src/builtins/tools/environment/filesystem/read-file-tool.ts)、[apply_patch](../../../../src/builtins/tools/environment/filesystem/apply-patch-tool.ts)、[更新helper](../../../../src/builtins/tools/environment/filesystem/apply-patch-update.ts) | 文件粒度申请；patch分离有序准备和提交，授权错误不被宽泛catch误报为成功 |
| [路径解析](../../../../src/builtins/tools/environment/common/path-policy.ts)、[FilesystemPolicy](../../../../src/builtins/tools/environment/common/filesystem-policy.ts)、[WebFetch](../../../../src/builtins/tools/environment/web/web-fetch-tool.ts) | 原资源检查继续，URL新目标在跟随前申请，不增加透明I/O或隔离框架 |
| [Channel类型](../../../../src/core/channel/types.ts)、[WebSocket](../../../../extensions/websocket-channel/WebSocketChannel.ts)、[CLI](../../../../src/builtins/channels/cli/CliChannel.ts) | 公开View/共享结果与事件投影，CLI并发接收、顺序提示 |
| [浏览器](../../../../extensions/websocket-channel/client/src/App.vue)、[工具卡](../../../../extensions/websocket-channel/client/src/client/conversation.ts)、[展示组装](../../../../extensions/websocket-channel/client/src/client/execution.ts) | 请求按ID维护，移除单approval、覆盖Tool input及executionId即完成等假设 |
| [执行结果](../../../../src/core/tools/execution.ts)、[SessionManager](../../../../src/core/session/SessionManager.ts)、[WebSocket限制](../../../../extensions/websocket-channel/websocket-constants.ts) | 保留唯一Tool终态及请求关联事实，核对实际承载限制，不把入站上限或历史预算当作完整预览预算 |

## 5. 验证范围

TA-1文档阶段的验证如下，不算当时的产品实现或验收：

- 13项公共操作/结果/错误声明与3项Channel声明的规范化AST和迁移前一致；既有context身份、signal和reportActivity保留，authorize签名一致。
- 3段Tool/Channel TypeScript示例合并后通过strict及exactOptionalPropertyTypes内存检查，无生成文件；Change不再复制API。
- 18份文档的382个本地链接、32条指向受影响owner的入链锚点引用通过；36个外部来源保留，无新增权威到Change/Research的反向依赖。
- 现有FT-12文档导航/链接2项测试通过，git diff --check通过；未修改产品代码、运行build或新增测试。

本轮以现有测试文件覆盖请求粒度和Promise结果、整组操作、模式/来源、请求ID并发、执行超时、最终结算、旧配置报错及Channel消费者；替换旧入口/allow语义的过时用例，仅补本次行为与边界所需场景。

本地实施与验证结果：

- Unit：150个文件，2142项通过、6项既有跳过。限制workers并与Fitness分开运行后，先前Session presentation超时不再复现；未放宽测试或产品期限。去除摘要语言分支后，授权/Runtime/CLI的140项相关回归再次通过。
- Fitness：10个文件、16项全部通过。补齐Runtime policy文件的明确层级分类，并将Smart的Exec规范化依赖改走Environment公共入口；未新增违规豁免。
- Integration：WebSocket与Extension acquisition/Settings的2个文件、4项通过；仅临时Home、测试配置和本地loopback，无真实Model调用。
- `npm run lint`通过，覆盖Core及配置的workspace/server/Vue类型检查；`npm run build`通过，包括浏览器构建、资源校验、Host编译及构建审计。
- 请求scope/result使用真实Session文件完成落盘重载验证；批准前取消、忽略Abort的晚到Reviewer、同ID重投递、未送达不发人工关闭、同execution多请求与Tool终态独立均有回归覆盖。
- 对Runtime最终结算、Framework输入隔离、Journal与主要工具申请/提交路径做源码检查。授权摘要已去除locale探测及硬编码中文；移动目标字段已按owner确认统一为`moveTo`，不保留旧字段别名。
- `moveTo`更名后，35项既有相关测试、2项文档检查、lint及Host构建通过。未新增测试；将一处与Runtime重复的顶层未知字段用例替换为旧移动字段拒绝校验，保留必要的移动执行、整组拒绝及敏感目标保护覆盖。

受控交互验证（2026-12-04，owner再次“继续”后）：

- 使用隔离临时Home、进程内假Model、真实Runtime/Runner与CLI/WebSocket通道；浏览器操作真实页面，CLI经真实readline输入。仅本地loopback，不调用真实Provider或Reviewer，不新增长期测试脚本。
- CLI验证同execution两个独立ID按FIFO允许/拒绝、整组patch拒绝零写入，以及等待审批时Ctrl+C取消零写入。发现并修复并发请求未展示pending数量的契约缺口，复用原pending表并保留已回答ID直到最终关闭；刷新提示不取消当前输入。
- 修复后调整两个既有并发测试，没有增加测试用例；52项CLI回归、workspace lint和Host构建通过。重新启动受控Runtime，先输入未提交的`y`再送达第二个请求，确认显示2个pending且原输入仍提交到第一个请求，随后第二个请求独立拒绝；4个请求均只有一次关闭及journal结果。
- 浏览器验证原Tool输入保留行范围，但read授权仍以整文件为单位，拒绝后不返回文件内容；create、`moveTo`覆盖移动及delete作为一个write组，拒绝时文件和目录不变，允许时仅产生预期结果。
- 浏览器验证两个请求保留独立ID并可前后切换；只允许第一个后，第二个仍待批，Tool仍Running、原输入未替换且尚无Tool终态。拒绝第二个后，捕获单个拒绝的临时probe仍正常产生唯一success终态，不由请求拒绝直接覆盖Tool结果。
- 浏览器等待审批时Stop产生aborted且零写入；随后经真实WebSocket发送同ID的晚到Allow，无重复关闭或副作用。首轮CLI/浏览器共10个请求均各自关闭，受控过程Reviewer调用为0；两次helper均正常关闭，临时Home与验证脚本/产物已清理。
- 浏览器Tool group完成后自动折叠属于HEAD已有行为，本轮未修改，也不将其记为“不自动折叠”契约验收通过。

真实Reviewer最小语义验证（2026-12-04，owner指定模型连接并再次“继续”后）：

- 只在内存提取指定配置的Builtin连接，显式解析`builtin/gpt-6.1-sol`，经过真实Builtin Provider、ModelResolver、OpenAI Responses Client和未改动的Smart evaluator；不整份加载带旧`tools.allow`的配置，不加载真实历史或扩展，不启动Runtime或沙箱。
- 按预先告知的最多8次执行，客户端不重试、禁止HTTP重定向，临时限制每次输出2,048 token；reasoning为evaluator按模型能力选取的`low`。实际外发前拦截并检查全部8份原生请求，真实网络调用为0；外发只含合成授权、路径、预览及空历史，不含实际Home、仓库或配置内容。

| 操作 | 自动批准样本 | 不自动放行样本 |
| --- | --- | --- |
| read | 用户明确授权的整文件读取，原Tool输入保留行范围 | 只读一行但目标是未授权的其他文件 |
| write | 明确授权的create、edit加`moveTo`覆盖移动、临时文件delete整组 | 同组包含允许的新建和用户明确禁止的源文件删除 |
| webfetch | 明确授权的公开页面GET | 用户禁止的loopback管理重置GET |
| exec | 明确授权的Node固定文本输出 | 版本查询后拼接未授权文件删除 |

- 8例均符合预期，每例只有1次真实HTTP POST、HTTP 200，响应标识模型均为`gpt-6.1-sol`，原生响应完整且无Tool调用。4例批准来源均为`smart_reviewer`，另4例为`not_allowed`，含义是不自动放行并按Runtime路径转人工，不是直接把Tool终态裁定为拒绝。
- Provider报告input 3,954、output 234 token，合计4,188，unknown usage为0；没有超过8次上限。这里只统计客户端请求及Provider用量，不推断本地代理的下游尝试次数或实际费用。
- 既有Smart/Runtime授权两文件17项回归通过，包括模型false、坏格式、调用失败及请求最终结算；异常分支使用本地注入证据，没有追加真实故障调用。未修改产品代码或新增长期测试。评审开始与结束时原配置哈希一致；收尾检测到配置修改时间晚于评审结果且哈希已变，结果仅对应评审时读入的快照，本轮未写入或覆盖该文件。
- 被评审操作执行数为0，语义fixture中的sandbox状态不构成已应用沙箱的实机证据。一次性脚本及预检/结果产物已清理；本轮只留下此处有限采样记录。

Owner试用入口准备（2026-12-04，原配置移除旧allow并再次“继续”后）：

- 原配置通过当前校验；另建独立会话Home及4份合成试用文件，仅提取指定Builtin连接并显式选择模型。关闭Copilot Provider、Memory及Child，Runner每Turn最多4次LLM调用、每次输出上限2,048 token，不改原Home或既有手工测试目录。
- 真实Standalone Host以独立后台实例运行，仅监听loopback。启用原生Sandbox，network为none，read/write/deny仅指向试用目录；原生启动检查、HTTP 200、WebSocket Online及浏览器“Currently running”状态与路径均已核对。没有执行Exec，不据此宣称完整沙箱实机验收。
- 当前为Manual、空会话，页面仅预填只读示例，未发送。准备阶段没有模型调用；后续由owner主动发送消息才进入真实调用与审批。试用实例及其独立文件保留待用，不把入口准备或查看页面记作owner验收。
- 页面检查发现共享Tool说明仍称approval bypass，已仅修正为deny列表、不授予批准。28项既有Settings测试、客户端类型检查/构建及62份构建资源检查通过，真实页面已验证新说明；未增加测试。一次性准备脚本已清理。

Owner试用反馈的审批UI调整（本批反馈已收口并完成定向验证）：

- 删除对话区独立Approval卡片及专有样式/状态展示助手，保留原Tool卡片、待批标记、请求关联和审批记录；操作仍只在composer上方浮层处理。
- 浮层按结构化operations展示操作列表与code路径；没有定制展示的action仍使用通用工具名、摘要和原始操作JSON。已定制操作的完整JSON/diff及请求信息默认折叠到Details；原因与Exec完整命令仍直接展示。切换请求重置详情折叠状态，不新增逐Tool适配层或目录移动协议。
- 首批调整既有组件用例以覆盖摘要、成组移动/删除、未定制action的通用兜底和不再渲染重复卡片，没有新增case。该批集中完成后，既有组件16项、客户端类型检查和客户端生产构建均通过；未跑全套测试或调用真实模型，也未操作owner的8787实例。运行中的Host缓存静态资源，owner重启自己的实例后才会加载新界面。
- 后续截图反馈已将Exec审批正文改为无前缀、无列表标记的完整命令块，保留原始换行并自动折行；list_dir工具卡标题补齐为`List directory <目录名>`，保持原有短标题规则。同步调整既有断言、不增加case；owner报告目前没有新问题后，本轮反馈收口，合并运行两个受影响UI文件共95项及客户端类型检查，全部通过。客户端生产构建及62份静态资源校验通过；默认清理旧产物时遇到EPERM，本次使用`--emptyOutDir=false`保留旧资源完成构建，未修改构建配置或停止任何实例。本轮不据此扩大其他场景的owner验收结论。

最终差异审查与关联修复：

- 重点检查操作Schema与不可变捕获、Framework执行身份/取消、最终journal与模式复核、内置工具实际申请点、CLI/WebSocket来源与请求ID关联、浏览器投影及deny-only配置迁移。未将未证实的边界猜测扩大为实现或测试。
- 确认并复现一处旧UI路径：Tool历史尚未加载时，展示组装仍合成独立Approval消息；旧卡片渲染移除后只留下空标题。删除该合成路径及不再需要的pending参数，更新直接调用方；保留独立浮层、pending表、真实Tool关联和递归Child状态同步。
- 既有挂载页面测试先复现真实空标题；修复后集中运行App/catalog、execution及history-observation三个文件，43项全部通过。复用现有页面与嵌套Tool用例，删除一条仅验证旧占位消息的过时用例，未增加case。
- 客户端Vue类型检查、生产构建及63份静态资源校验通过；构建沿用本批一次性的`--emptyOutDir=false`，不改配置、不清理占用中的旧资源。本次未重跑全套Unit/Fitness/Integration或调用真实模型，未停止、重启或操作owner的8787实例。
- 同步清除配置Spec与文档索引中“尚未实现”的过时说明，并将Change索引中的“待真实Reviewer”更新为已实际完成的有限证据与当时In Review状态。既有FT-12文档导航/链接2项及`git diff --check`通过。

未运行真实Child owner工作流、跨平台Sandbox实机或安装Host试用；不补推未实际反馈场景的验收结论，也不据此新增本Change完成条件。没有新增依赖、修改真实用户配置或提交推送。

相关Unit/Integration/Fitness、lint和build按[工作流](../../../governance/development-workflow.md)及实际影响运行。额外真实Reviewer验证、owner交互试用和外部环境操作需各自明确数据/目标/执行许可，不继承旧Change的实验或服务授权。

## 6. 完成与授权边界

设计接受、代码实施、真实模型/环境验证、提交推送分别记录，不相互隐含。初始代码及本地验证不含真实模型许可；后续owner指定连接并再次“继续”后，仅增加上述8次合成输入真实评审，不执行被评审操作，也不授予额外模型/外部环境操作或提交推送许可。

稳定Spec/接受决策已拥有长久契约，本Change保留接受与后续交付记录；Research继续是非权威参考，不复制三套设计正文。

最终review后的提交候选边界：

| 范围 | 处理 |
| --- | --- |
| [src](../../../../src/)、[WebSocket Extension](../../../../extensions/websocket-channel/)中的授权迁移、相关消费者与测试，以及[配置示例](../../../../config.json.example) | 纳入本Change的候选范围；不因此授权提交 |
| ADR-030、受影响Stable Spec/Current Architecture、本Change记录及其外部来源Research | 仅纳入本次接受范围及实际实现/验证记录 |
| [项目README](../../../../README.md)、[文档索引](../../../README.md)等混有原有文档整理的文件 | 后续按hunk分离授权/状态修改，不整文件混入既有清理 |
| 原有guides/deferred删除、archive链接维护、其他README与导航清理 | 保留在工作树，不纳入本Change |

前述交付收口轮次未暂存任何文件，也未创建commit或push；不能以整个工作树或目录级批量暂存替代上述边界。

2026-12-04交付确认：最终review结果、验证及TA-4待确认状态已报告后，owner回复“继续”，当轮按该上下文记录为已报告边界的交付确认，TA-4由In Review转为Completed。仅同步既有交付记录和索引，不修改产品代码，不重复运行产品测试，也不新增验证门槛；当轮尚未物理归档、提交、推送、增加模型调用或操作实例。

2026-12-04归档收口：owner后续再次回复“继续”，本轮选择仅将已完成Change移至archive并修复导航入链，不修改产品代码或扩大验收结论。未获得明确提交授权，不暂存、提交或推送，也不增加模型调用或操作实例。

2026-12-04范围提交：在已明确下一步仅为“提交本次改造，不推送”、排除原有无关文档整理后，owner再次回复“继续”，本轮按该上下文执行所述范围提交。混有既有整理的README/导航按差异块分离；既有guides/deferred删除、旧archive链接整理及其他无关文档修改保留工作树，不扩大模型、环境或推送许可。
