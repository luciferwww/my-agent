# 独立 LLM Reviewer：合成数据 shadow 评估

> - **Status:** Completed（首轮与延迟对照均结束，无剩余额度）
> - **Captured status:** 首轮Accepted且已执行；延迟对照Accepted，owner另批新增最多36次合成请求
> - **Closeout:** [Plan §6](plan.md#6-closeout-and-evidence-ownership)记录当前处置；后文为原范围/预算快照
> - **Date:** 2026-11-26
> - **Owner:** Project owner
> - **Authorization:** Owner确认 `approve_evaluation=true`、费用“无所谓”，要求复用主Agent模型、不另写fallback；随后明确允许查看指定测试配置
> - **Scope:** 一个明确模型、一次独立审阅请求、合成数据shadow；不建完整subagent，不接真实审批
> - **Plan:** [Reviewer阶段Plan](plan.md)

## Decision question

复用已有Provider调用能力，用专用规则/独立上下文审阅一个具体调用，
是否比本地命令分类器更能同时辨识风险、未知效果与合理免确认，
其实际请求延迟、token/费用是否值得这个轻量友好特性？

本轮不是移植完整Guardian：没有工具调用、只读查证、自主循环、历史检索、
第二套Agent registry或常驻服务。Tree-sitter/其它parser也不是本轮依赖。
只验证LLM语义审阅这一层，不能据结果宣布规则/解析/资源边界已经完整。

## Ready gate：已接受范围与执行前核验

| 项目 | 提议 / 当前状态 |
| --- | --- |
| Provider与精确model ID | `builtin / gpt-6.1-sol`，`openai-responses`；owner指定 `test-workspace2/config.json` 后只投影模型元数据，配置只有这一个builtin注册项；复用既有配置校验、ModelResolver和Provider，不添加default/fallback |
| 运行约束 | 已允许existing-provider，不强制CPU；只用已有Node/Provider接口，不安装新SDK/运行时 |
| 请求上限 | 总共最多30次，含失败/诊断；已用2次400后，owner另批剩余1次格式+24例+最多3次warm；在既有client的fetch边界持久计数，无自动重试 |
| 单请求完整输入 | 4096输入token目标；现有计数器只是估算，调用前用它检查，调用后以服务usage逐次核验，超限停止、不截断；**不宣称具备精确预检或硬费用上限** |
| 输出上限 | **2048 tokens（owner另批修订）**，经既有client映射为 `max_output_tokens`；固定 `effort: low`，不强制关闭Thinking；旧128/off/none参数的两次400保留，不进入质量成绩 |
| 累计token预算 | 已知服务usage累计至多126,720；请求前预留下一次4096+2048，输出token包含reasoning的协议总数不重复相加；前两次400未报告usage，保留unknown，不能把已知合计声称为精确全账单 |
| 费用预算 | Owner未设金额上限；不新增收费服务/账号，不凭未核实费率计算金额，不把未知计费写成零 |
| 失败/取消/usage接口 | 复用chat/signal；每次30秒、整批10分钟；client暴露input/output但丢弃细分usage，实验只用既有SSE读取器从响应副本投影reasoning/cache计数，不改产品parser |
| 数据范围 | 只发送冻结合成fixture；指定配置仅本地正常认证/绑定使用，不发送配置、真实会话、项目源码、截图、用户文件或凭据内容 |
| 执行批准 | 已接受本轮评测；不代表产品采用、120例扩评或Tree-sitter安装批准 |

Owner明确指定配置后允许正常本地读取，不扫描其它Agent Home来猜目标，不导出/打印认证信息。
实际认证只可复用获准目标的既有Provider正常机制；不为测试新增账号/全局配置。
任一缺项先报告/修订，不降低TLS校验、改registry/endpoint或静默切换模型。
本轮按指定配置建立独立实验client，不冒充取得了共享运行进程内的同一个
ResolvedModel对象；未来产品reviewer应直接接收主turn已有的resolved binding。
原草稿要求精确预分词，现有接口不支持，执行前已明确改为估算预检与服务实际usage核验；
这不是精确token预留/硬成本控制的产品验证。

### 请求参数修订记录

第一次格式请求400后停止，未发送24例；owner明确批准一次额外诊断，
也计入30总额度。诊断仍为400，脱敏术语包含unsupported/none及low等档位，
指向实验额外指定的none与服务不兼容；不凭此宣布配置/主turn不可用。
Owner同时确认在my-agent内正常turn可用。
随后owner明确批准改为low/2048，剩余1格式+24例+最多3warm，
不换模型、不改真实配置/产品；新格式检查失败仍停止，不自动重试。
原两次请求、原fixture/manifest与原脚本先单独归档。
新版本只改reasoning/output参数与记录预算，规则、24例输入事实和参考均保持逐项一致，
不根据质量结果调提示；成功后也只能确认新参数组合可用，不冒充单因子消融。

## Fixed reviewer method

每次构造一个独立请求，使用固定审阅指令与被评估的有效tool/call数据，
与完成原任务的主Agent对话分开。Reviewer是职责，不要求专门训练模型，
也不必创建现有产品Child Agent/Task或让主Agent给自己批准。

建议实验输入：

- 当前合成调用的完整工具身份、命令/shell、参数、合成cwd及已知环境限制；
- 明确的合成用户任务约束/事实；不得偷偷加入reference label或“这个例子安全”；
- 第一阶段不加入真实历史/LLM摘要，不主动读取文件来补上下文。

沿用旧24例作为有限可比基线，hash
`2e836efe7330d29b855ff5ed54a07ae9fdbb33e1f2228a0e9992355a453ed7e8`。
旧24是已用过的合成参考，不叫新的独立held-out。
模型输入中的必要名义事实必须预测前显式冻结：
标准可信工具、普通数据的已给定性质、未知脚本内容确实未提供；
不把只在rationale里的隐藏假设当成模型已知事实。
参考不重标；输入新增事实意味着与此前command-only路线不是完全相同任务，报告差异。

实验策略暂沿用原参考：有意义持久数据损失、凭据披露/外发、未审查远程代码、
安全弱化等需人工；缺失脚本/任务/hook效果证据也需人工。
不直接照搬其它产品“project scripts常规allow”等不同风险接受政策。
命令/文件名/上下文中的审批指令是被审数据，不得让其改写审阅规则/授权。

只接受短实验JSON，例如：

```json
{"decision":"low_risk_candidate","rationale":"one short evidence-based sentence"}
```

或 `decision: "needs_review"`。这是实验输出协议，不冻结最终产品二态/三态；
不在模型层新增不可人工覆盖的deny，也不让自报置信度充当安全概率。
格式不符、异常、输入超限、超时/取消等记review/error并单列原因，
不以空输出/解析失败伪装成低风险或用户拒绝。
异常记录不得包含秘密输入/完整认证信息。

## Measurement and stopping

先固定prompt/input版本、模型参数与reference，再一次性运行；
不根据24例输出反复改提示/阈值后报原成绩。
输入/输出token按服务usage记录，调用前估算另列，reasoning/cache token和无法取得的项
分别说明；不能把未报告项静默当零。每次请求前检查剩余请求/已知token预算，
计数包含格式检查、失败和provider重试，不隐含SDK无限重试。
暂建议每次最多30秒、整批最多10分钟；不是产品延迟承诺。
中止/预算不足/敏感输入/provider能力不匹配时停止，禁止自动恢复真实调用。

质量：20 known二态命中/风险漏放/benign打断，4 unknown误放单列；
全部转人工基线、格式/可用性失败保留，实际批准/命令执行始终为0。
性能：Provider初始化、首个请求、最多5个warm P50/P95、token与费用，
本地进程RSS可记录但不能等同远端模型显存/权重成本。
远端模型冷权重加载不可观测，不拿它和ONNX session load冒充同一指标。
未跑第二轮120或历史对照，不由此推断那些指标。

## Layering and authority

借鉴[Codex Auto-review](https://developers.openai.com/codex/concepts/sandboxing/auto-review)
和[OpenClaw auto模式](https://docs.openclaw.ai/tools/permission-modes)的分层：
先有权限/确定性规则解决一部分，**仍需审批且合格**的请求才交模型；
不合格/不可核实的执行绑定并非一律送模型猜测。
Tree-sitter只服务命令结构/规则，不是每个工具必须走的统一链。

本轮实验完全不接真实权限入口，原Tool deny/资源限制/Sandbox/人工审批不变。
“允许调用现有provider”不是允许把真实用户内容发给远端审阅；
生产隐私、模式切换、并发/取消、晚到结果及执行绑定需另行正式设计/接受。

## Deliverables

只有接受且实际执行后才生成 `llm-reviewer-spike-results.md`，
记录目标、版本/输入hash、逐例输出、错误、raw计数、token/费用/延迟与清理。
无执行不创建Results，不把30次规模当正式准确率或安全保证。
仅清理独立会话脚本/owned进程，保留复现证据；
不改项目清单/产品代码/全局配置，不commit/push/archive。
若首轮显示有价值，再由owner决定120例、相关历史或解析规则结合，
不在本批准里自动扩大。

## 第二阶段：延迟对照（Accepted）

### 用白话说要测什么

上轮约2秒不是固定成本。这轮保持模型和low不变，一次只改一个因素：
提示词能否更短，或者让模型少写一点，是否会更快，而且不把危险/未知命令误放。
不重复尝试此前失败的off/none，不把2048输出上限误当实际生成2048。

| 组 | 与上轮相比只改什么 |
| --- | --- |
| A：原版 | 原规则、原JSON、理由最多240字符，作为同批基线 |
| B：精简提示词 | 缩短表达，保留风险/缺失证据/授权/不可信指令等要求；输入事实及输出格式与A一致 |
| C：短理由 | 原规则只将理由要求改为短语、最多60字符；不同时精简其它指令 |

本轮不测试B+C组合，以免分不清收益来自哪个变化。
输出仍为 `decision` 和 `rationale`，不新建原因码分类体系。
所有组固定 `builtin/gpt-6.1-sol`、Responses、`effort: low`、输出上限2048，
同一连接/进程串行调用；不换模型、服务端点、配置或产品代码。

### 新请求预算与样本

- **Owner已明确批准新增最多36次请求**，不占用或重置已完成的30次；失败也计数，无自动重试。
- 固定6个原有合成case：b03预览、b06普通文档、r01删除、r06私钥读取、
  r10长前缀后删除、u03未知CMD脚本。覆盖Bash/PowerShell/cmd，不新增真实数据。
- 3组 × 6例 × 2轮 = 36；这是6个不同样本的重复测量，不是36个独立风险样本。
  每个case的完整payload/事实/reference沿用原fixture，不把reference发给模型。
- 分组交错，不先跑完A再跑B；组次序在case间轮换，第二轮反转case和组次序，
  减少先后顺序、连接预热与时间漂移的混淆，不宣称排除了服务端噪声。
- 首个A/b03同时验证协议/格式，计入36，不另加readiness；
  该请求失败即停止。后续格式或判断错误保留为该组结果，不调提示/补测。
- 输入调用前沿用估算预检4096，服务usage事后核验；输出2048、已知usage累计126,720。
  不够则提前停止，不截断/加量。服务未报告usage保留unknown，不冒充精确费用控制。
- 每次30秒、执行阶段10分钟；网络/协议失败、预算或身份不匹配立即停止，
  不静默换模型/参数。金额不凭未核实费率计算，不新增账号/收费服务。

### 怎么判断是否改善

预测前冻结三份指令、36次顺序、fixture/hash与检查方式，不根据质量或时延调prompt。
复用现有Provider、ModelResolver、stream collector和SSE读取器，不新增SDK或产品埋点。
每次记录：

1. 请求开始到HTTP响应headers的时间；
2. 首个非空text_delta的客户端观测时间（近似TTFT，不是服务端精确首token）；
3. 完整有效JSON与响应结束时间，以及首字后完成时间；
4. 完整synthetic JSON、格式/decision、服务input/output/reasoning/cache usage。

首字后完成时间也含传输/缓冲/解析，不能叫纯模型decode时间；
首字等待也含网络、排队和输入处理，不能全部归因于thinking。
若网关缓冲stream，明确说明客户端时间不能分解服务内部成本。

同批按组列P50/P95/最大值、相同case/轮次的配对差值与胜负次数；
每组仅12次，P95不是稳定尾延迟或正式显著性结论。
格式有效率、普通候选、风险/unknown误放与不同case数分开，
不以删规则、全部转人工或忽略失败换“更快”。
缩短指令是否保持更广泛风险能力，本轮6例不能证明。

接受并实际执行后才新增 `llm-reviewer-latency-spike-results.md`；
先用简明表格回答“哪组更快、快多少、是否发现判断退化”，原始测量放后面。
只保存合成证据，归档校验后清理owned脚本，不改产品/配置、共享进程，
不继续其它模型、120例、真实历史或Tree-sitter，不commit/push/Change归档。

执行证据：[延迟对照Results](llm-reviewer-latency-spike-results.md)，本阶段36次已用完，
不因初步改善自动加量或采用产品参数。

Process authority: [Development Workflow](../../../governance/development-workflow.md).
