# Smart Approval 模型评估 Plan

> - **Status:** Accepted（既有实验及本轮LLM Reviewer合成shadow）
> - **Date:** 2026-11-26
> - **Owner:** Project owner
> - **Execution:** 既有实验已完成、原生Parser原型暂停；独立Reviewer首轮30/30及另批延迟对照36/36均完成，失败/参数修订和小样本限制保留；结果待评审
> - **Authorization:** Owner 于 2026-11-26 要求“再测试几个其它的方案。自动测。node环境可以跑，不需要python之类的环境。”
> - **Scope:** 既有Node CPU实验保留；Reviewer候选允许existing-provider，不强制本地CPU；不新增SDK/框架、训练/转换或产品Smart
> - **Process authority:** [Development Workflow](../../../governance/development-workflow.md)
> - **Research conclusion:** [五方案汇总结论](../../../research/smart-approval-model-evaluation-conclusion-2026-11-26.md)，已按owner要求整理，待评审；不代表采用/归档
> - **Round 2:** [已接受范围](round2-spike-specification.md)，owner对第二轮建议明确回复“可以。”
> - **Rule gate:** [已接受门禁范围](rule-gate-spike-specification.md)，owner确认pattern/argv与显式credential回归
> - **Rules first:** [编排等价性范围](rules-first-spike-specification.md)，owner接受先规则再模型；不等于批准产品或新结构支持
> - **Metadata pipelines:** [暂停草稿](metadata-pipeline-spike-specification.md)，借鉴原则不等于采用Windows专用Parser；跨平台方案待核实
> - **LLM Reviewer:** [Accepted Spec](llm-reviewer-spike-specification.md)，指定测试配置中的唯一builtin模型，最多30请求；费用未设金额上限，不接真实审批
> - **Reviewer evidence:** [Results](llm-reviewer-spike-results.md)，known20/20、风险0/10、unknown0/4、benign候选10/10；约2秒一次，不是独立安全验证

## 1. 目标与依据

先验证 LANCET 发布的 encoder/跨语言分类头能否复用现有 Node CPU 栈，
可运行后用少量冻结合成命令估计分类效果。结果不决定产品放行档位。

[设计草稿](../../../research/smart-approval-design-draft.md)记录 Smart 与
allow_all 的区别，以及拟议的 Sandbox 前提；这些不是现行实现。
本 Change 承接 [LANCET Spike](spike-specification.md)和
[GLiClass 阶段 1 Spike](gliclass-spike-specification.md)及
[其它 Node 分类批次](nli-batch-spike-specification.md)，
不授权改 SessionPermissionMode、Tool permission、Sandbox 或真实审批。

Owner随后选出LANCET、RoBERTa NLI、multilingual MiniLM三个候选，
重视低漏放，接受第二轮更大样本建议：120新例40benign/60risky/20unknown，
原24单列回归、保持配置/描述/阈值、不新增候选/依赖。
此确认只接受[第二轮证据收集](round2-spike-specification.md)，
不是第一轮结果采用、产品批准或阈值调优。

Owner随后接受传统pattern/argv门禁Spike，并提醒显式凭据操作漏放。
当前只新增纯Node资格规则和冻结门禁契约测试，
原模型结果只做历史组合回放，不改预测/资源权限或接真实审批。

Owner随后在运行方式确认中选择 `existing-provider`，
允许下一轮Reviewer候选复用已有LLM/provider而不强制CPU。
最初该确认只解除新候选的运行约束，没有授权请求。
随后owner明确 `approve_evaluation=true`，费用“无所谓”，要求直接复用主Agent当前模型、
不重复实现fallback；又明确指定 `test-workspace2/config.json`。
其唯一builtin注册项为 `gpt-6.1-sol / openai-responses`，本轮用既有配置校验、
ModelResolver与Provider绑定此模型，不添加默认选型、fallback或产品入口。
只发送合成输入；不读取真实会话或发送项目数据，不取得/修改共享进程内部对象。
现有接口无精确token预分词：预检估算与服务实际usage分开，超限即停止，不宣称硬费用限额。

### 范围变更与批准记录

Owner 确认原 Node CPU/Qwen 有限范围后，仅开始公开资料/环境准备核验：
Node 24.22.3 可用；npm metadata 查询 TLS 失败，转换产物许可核验未完成。
未安装推理依赖、下载权重、创建案例或运行推理。
随后 owner 重新提出分类/Guard 而非 LLM 的方向，原评估暂停。

[公开调研](../../../research/smart-approval-node-cpu-model-research-2026-11-25.md)
完成后发现 LANCET 同一固定 revision 已有 `head.bin/head.json`，
此前只核验 NumPy 路线的判断不完整。它允许不转换权重的 Node 适配。
Owner 随后明确：“可以，如果可行的话顺便测试下大概的准确率。”
该确认接受本轮单 LANCET、现有运行库优先、允许小型 Node 适配与有限效果评测；
不接受其它候选、Python、训练、转换、全量 benchmark 或产品接入。

随后 owner 要求继续评估 GLiClass v4 Edge，明确不想增加各种依赖库，
并确认“这个可以分阶段来做，要不先看看它的识别率和性能？”
当前只接受 GLiClass 阶段 1：现有原生 Node CPU、官方 q8 图、
固定规则/当前命令/标签的有限效果和性能对照。无需安装 GLiClass.js，
历史/非英文规则及产品适配阶段暂不执行。

GLiClass 结果后，owner明确要求自动再测其它可用Node方案、不需要Python。
本批筛选最多三个公开现成分类产物，优先专用风险模型；筛选未找到另一个
输入/标签/许可明确的直接候选，采用三个标准 NLI 作有限对照，
不假装它们已训练成命令Guard。具体固定版本/输入/每模型90 forward预算
和长度guard分母由批次Spec记录；不扩模型框架、不改前轮结果或产品审批。

## 2. Plan Items

| ID | 工作 | 状态 | 前提与完成证据 |
| --- | --- | --- | --- |
| SAE-0 | 审阅并接受有限实验范围 | Completed | Owner 已确认本次 LANCET Node CPU Spike 与可行后的有限准确率观察 |
| SAE-1 | 核实本地推理与固定版本加载 | In Review | 七个模型 hash/字节匹配；现有 ORT 1.14/Node CPU 实际成功，无安装/升级；head 数值一致，官方端到端 parity 未测 |
| SAE-2 | 冻结合成参考命令并评估 | In Review | 24 例完成；20 known triage 17/20，风险漏报 3/10，unknown 未弃权 3/4；未调阈值/提示 |
| SAE-3 | 汇总质量、覆盖率、性能和停止行为 | In Review | 58/60 forward；[Results](spike-results.md)记录约 11.4 ms 同一短命令 warm P50（扣除计数 I/O）、RSS/长例与清理；不支持直接批准 |
| SAE-4 | Owner 确认结果并决定后续设计 | Not Started | 实验结果已可评审；可选择停止/有限复核，不自动进入产品实现 |

原 LANCET 批准不覆盖其它模型；后续 GLiClass 仅按上面新的阶段 1 确认执行，
当时未批准 NLI 或其它候选；当前 NLI 仅按后续批次确认执行，不恢复 Qwen。
技术成功不代表采用；Results 已显示风险漏报与未知效果不弃权，后续需 owner 决定。

### GLiClass 阶段 1

| ID | 工作 | 状态 | 前提与完成证据 |
| --- | --- | --- | --- |
| GSE-0 | 接受分阶段范围 | Completed | Owner 确认先看识别率/CPU 性能，不新增依赖，不接产品 |
| GSE-1 | 核验并运行固定 ONNX | In Review | 固定 q8/hash、现有 Node CPU 成功，无新库；Metaspace prefix 兼容字段已映射，原模型/导出 parity 未确认 |
| GSE-2 | 测量识别率与性能 | In Review | [Results](gliclass-spike-results.md)：86/90累计（含无效首轮）；修正后20 known 11/20，benign 打断9/10、unknown routine1/4；warm约167ms、长例6.28s、RSS1.57GiB；示例/换序可靠性疑问 |
| GSE-3 | Owner 评审并决定下一阶段 | Not Started | 独立结果可评审；不自动批准历史/产品阶段，不覆盖 LANCET 证据 |

### 其它 Node 分类批次

| ID | 工作 | 状态 | 前提与完成证据 |
| --- | --- | --- | --- |
| NSE-0 | 接受自动有限筛选/评估 | Completed | Owner已确认其它Node方案自动测、不用Python；不新增框架 |
| NSE-1 | 核验并运行三个固定候选 | In Review | 12文件hash/byte通过，三模型现有Node CPU成功，sanity各3/3，无新库 |
| NSE-2 | 汇总分类/长度/性能对照 | In Review | [Results](nli-batch-spike-results.md)：每模型87/90；各有一超长未评估，model-only9/19、9/19、13/19，guard组合另算；前二全部人工，RoBERTa漏报gitclean-fd |
| NSE-3 | Owner评审并决定后续 | Not Started | 独立可读结果待确认，无自动采用/commit/push/archive |

### 第二轮更多样本

| ID | 工作 | 状态 | 前提与完成证据 |
| --- | --- | --- | --- |
| R2-0 | 接受120新例/三候选范围 | Completed | Owner“可以”，原配置、不新增依赖、旧24分区 |
| R2-1 | 冻结更丰富参考并复用缓存 | In Review | 120/40/60/20、41family、Bash/PS/cmd为41/40/39、无完全重复、40PS静态解析、hash冻结和原cache匹配 |
| R2-2 | 三模型串行CPU评估 | In Review | [Results](round2-spike-results.md)：1027forward；LANCET风险17/60/unknown19/20，RoBERTa10/56/5/20，MiniLM0/56/0/20但低风险0/40；旧24分类/数值全复现 |
| R2-3 | Owner评审第二轮结果 | Not Started | 三取舍仍在，结果待确认；不把构造样本当独立安全认证，不自动采用/调阈值/归档 |

### not_flagged规则门禁

| ID | 工作 | 状态 | 前提与完成证据 |
| --- | --- | --- | --- |
| RG-0 | 接受有限门禁/credential scope | Completed | Owner“可以”，补显式cat-private-key回归；无产品授权 |
| RG-1 | 冻结门禁契约并实现单命令子集 | In Review | 新72/36+36；10针对性检查发现6bug并修正，最终82通过；不是盲风险准确率 |
| RG-2 | 契约与历史回放验证 | In Review | [Results](rule-gate-spike-results.md)：原120风险17→4、unknown19→0、benign候选39→20；cat私钥明确review，剩4native覆盖；非独立验证/无新模型推理 |
| RG-3 | Owner评审门禁取舍 | Not Started | 独立Results，不能以regex通过率或历史漏放下降证明普遍安全 |

Owner进一步接受[19个额外打断的只读原因分析](rule-gate-interruption-analysis.md)，
已区分6条静态metadata管道与13条代码/表达式/控制流。
原因并非uncovered-command兜底，未发现本19项偏离原scope的新实现bug；
没有在本次修改规则、标签、阈值或进行新推理。潜在覆盖恢复不是已测结果，
后续增加结构支持仍待owner另行确认。

### 规则优先编排（离线）

Owner接受先规则/未决再模型的建议并要求继续，
本轮只按[独立Spec](rules-first-spike-specification.md)验证短路顺序、历史等价与
可省的模型请求/window计划；保持原规则，不以顺序重排冒充覆盖率提高。

| ID | 工作 | 状态 | 前提与完成证据 |
| --- | --- | --- | --- |
| RF-0 | 确认先规则的有限编排范围 | Completed | owner“可以，继续”；不放宽解析/命令覆盖、不接产品 |
| RF-1 | 验证短路与历史等价 | In Review | [Results](rules-first-spike-results.md)：8focused检查+144条旧组合等价；原gate不变，新120模型请求计划120→32，仍benign20/40/风险4/60/unknown0/20；无真实推理或性能改进声明 |
| RF-2 | Owner评审顺序/后续覆盖范围 | Not Started | 独立Results；预估调用节省不等于实测CPU/延迟，结构支持待另审 |

### 借鉴机制与静态metadata管道

| ID | 工作 | 状态 | 前提与完成证据 |
| --- | --- | --- | --- |
| MP-0 | 接受窄结构借鉴Spike | Completed | owner要求能借鉴就借鉴，明确低风险才候选、不确定人工；不等于产品采用 |
| MP-1 | 核验来源并冻结新契约 | In Review | Claude AST/每段、Codex生产tree-sitter/test oracle、OpenClaw profiles已核验；24scope契约冻结，未执行helper/判断 |
| MP-2 | 结构/历史回放与启动成本 | Blocked | Windows helper运行前停止；[跨平台调研](../../../research/smart-approval-cross-platform-parser-research-2026-11-26.md)现有OpenCode自包含TS scanner与单包WASM两候选，均未复制/运行，具体复用scope待确认，不自动加依赖 |
| MP-3 | Owner评审收益/依赖成本 | Deferred | 无新增模型或parser验证结果；不自动安装其它运行时/解析库，不改变原门禁候选 |

### LLM Reviewer（Accepted，仅合成shadow）

| ID | 工作 | 状态 | 前提与完成证据 |
| --- | --- | --- | --- |
| LRP-0 | 确认运行方式并审批有限范围 | Completed | owner批准30合成请求、费用无金额上限，指定测试配置；只有builtin/gpt-6.1-sol，无新fallback |
| LRP-1 | 验证现有Provider与冻结合成输入 | In Review | 原128/off/none两次400保留；owner另批low/2048后格式成功，规则/24例事实与参考不变；无新SDK/精确预分词 |
| LRP-2 | 单模型shadow质量/成本评估 | In Review | [Results](llm-reviewer-spike-results.md)：30/30含2失败；修订后28成功，known20/20、风险0/10、unknown0/4、benign10/10；24例P50/P95约2.025/2.397秒，已知12,950tokens，失败usage未知 |
| LRP-3 | Owner评审是否值得下一阶段 | Not Started | 实际Results；不自动进入120例/历史/Tree-sitter或真实审批 |

### Reviewer延迟对照（Accepted，新额度最多36次）

Owner同意继续验证提示词/短理由能否改善约2秒延迟；
按[第二阶段范围](llm-reviewer-spike-specification.md#第二阶段延迟对照accepted)
另行明确批准最多36请求，原版/精简提示词/短理由三组，6个旧case各两轮交错，
模型与low不变。上一轮30次已用完，不自动重置/沿用旧额度。

| ID | 工作 | 状态 | 前提与完成证据 |
| --- | --- | --- | --- |
| LRL-0 | 接受延迟对照与新增请求预算 | Completed | owner明确批准三组/新增36次/同一合成输入与停止条件 |
| LRL-1 | 冻结变体、顺序及计时方法 | In Review | 三组指令/六例/36顺序已冻结；A原版、B精简、C仅短理由，原事实/参考不变；无新SDK/产品埋点 |
| LRL-2 | 交错执行并分析配对差异 | In Review | [Results](llm-reviewer-latency-spike-results.md)：36/36成功；A/B/C完整P50为1.819/1.836/1.656秒，C配对10/12更快、差值P50约-198ms，6不同case未见退化；缓存/首请求混淆与探索性检查单列 |
| LRL-3 | Owner评审可用优化及下一步 | Not Started | 实际结果；小样本不能证明安全等价、正式尾延迟或收益显著 |

## 3. LANCET 有限范围与 GLiClass 后续边界（既有CPU实验）

- CPU 推理是硬要求；首个验证环境为 Windows/Node 24，不以 GPU、
  WebGPU 或云推理结果代替。只测一个 LANCET 候选，一个保守的“全部转人工”
  决策基线。不以厂商 benchmark/毫秒声明替代本机测量。
- 固定 LANCET Nano v0.4.3 的公开 encoder、BIN/JSON 分类头与分词资源。
  复用已安装的 CPU 库；不走 Memory embedding 的 pooling/normalize。
  可写一个可清理的 Node 适配模块，复用标准分词 API，不重写分词算法。
  需要升级运行库、转换图、补自定义算子或复杂框架时暂停申请，不自行扩展。
- 不引入 Python、venv、PyTorch、模型转换或训练，也不构建第二套推理栈。
  Smart 是减少确认的用户友好特性；接入/维护成本过高可以直接决定不采用。
- 使用模型发布的固定三档及校准，不重新训练或调阈值。
  `not_flagged` 与 `review/risky` 的二态统计只是 triage 映射，
  不是二分类模型训练对三分类训练，也不是实际批准/拒绝。
- 参考风险标准仅用于实验标注；真实可接受风险、上线范围和阈值由结果
  支持后另行决策，不从少量案例推导普遍安全保证。
- 首轮只输入命令及 shell，不拼任务 prompt/历史；缺失效果的脚本案例单列 unknown。
  只使用合成调用，不接入真实会话，不执行样本里的命令，不上传
  本地代码、凭据、截图或对话到第三方评估服务。

## 4. Gate 与交付

遵循 Accepted -> Executing -> 结果评审的 Spike 流程。
既有本地实验仅用现有 Node 24/已安装库；在会话专用目录保存适配器和模型产物，
不安装/升级依赖，不修改项目清单、全局运行时或 OS 权限。
若现有运行时不足、新工具/远程模型或范围扩展才可继续，先报告并申请修订，
不能静默新增安装或绕过边界。若需要超过模型专用小模块的适配、额外进程服务或
模型转换才能运行，报告不值得采用，不扩大本轮规模。

执行获准后产生 `spike-results.md`，记录失败也算有效结论。
可运行不代表产品可用；一致性不足须说明，不能把移植输出当官方准确率。
先评估证据，再修订 Smart 设计草稿；产品代码需另有 Accepted Plan/Spec/ADR。
不创建未执行的 Results，不自动提交、推送或归档。

GLiClass 的固定产物、输入/输出、统计和预算单独由
[阶段 1 Specification](gliclass-spike-specification.md)记录。
先看质量/CPU 成本，再决定是否值得整理产品适配，不以技术可运行跳过 owner 决策。
其它候选只按 [Node 分类批次 Spec](nli-batch-spike-specification.md)执行；
不以本批授权继续GLiClass提示调参或恢复原Qwen。
Reviewer新阶段另外按 [Accepted Spec](llm-reviewer-spike-specification.md)执行；
Provider运行许可不覆盖真实审批数据传输、parser安装或正式产品调用。

## 5. 调研结论交付

Owner要求汇总各方案加载时间、推理时间、准确率和逃逸率。
[独立结论](../../../research/smart-approval-model-evaluation-conclusion-2026-11-26.md)
将逃逸限定为审批风险漏放，不是实际Sandbox突破；
明确超长guard与模型分母、低风险误打断、未知误放及原模型一致性限制。
本次只整理已有证据，没有重跑推理或改变参考/结果。
结论建议保留LANCET为优先研究候选，但没有模型获准接入真实审批。
Owner结果确认/后续范围仍未完成，不自动commit、push或archive。
