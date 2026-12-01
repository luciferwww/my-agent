# Smart Approval 模型评估结论

> - **Status:** Non-authoritative research conclusion
> - **Closeout:** 历史评估已关闭；正文“当前/待接受/下一步”按研究时点解释，现行决定与验证边界见[ADR-029](../decisions/adr-029-layered-exec-smart-approval.md)及[审批主契约](../specifications/approval-lifecycle.md#smart-exec-authorization)
> - **Date:** 2026-11-27（实验执行日期保留在各Results）
> - **Scope:** 五个分类方案的Node CPU测量、规则历史组合及existing-provider独立Reviewer的有限合成验证
> - **Authorization:** 仅汇总已完成证据；不授权继续推理、产品采用、commit/push 或 Change 归档
> - **Evidence:** [LANCET](../changes/archive/smart-approval-evaluation/spike-results.md)、[GLiClass](../changes/archive/smart-approval-evaluation/gliclass-spike-results.md)、[三个 NLI](../changes/archive/smart-approval-evaluation/nli-batch-spike-results.md)
> - **Snapshot:** §§1–5为CPU第一轮，§6为三候选第二轮，§7为规则历史回放；§8为独立LLM Reviewer、§9为同模型延迟对照，不混淆输入与实验分母
> - **Selection record:** [Proposed ADR](../changes/archive/approval-modernization/proposed-adr.md)记录为什么提议分层Reviewer；本文§10记录实验演进，均不等于Accepted产品选型

## 当前候选方向

在既有Provider上做单次独立Reviewer，配合已有权限/确定性规则优先的分层，
是目前拟保留的产品方向；不是继续挑某个CPU模型或宣布某个LLM合格。
首轮LLM旧24 known20/20、unknown0/4，短理由有约0.2秒配对收益，
但输入事实更多、已见小样本、真实授权/隐私/绑定未测，不能直接推广。
Tree-sitter是结构候选，尚未本地验证。

[新Proposed Change](../changes/archive/approval-modernization/plan.md)和
[Draft设计](../changes/archive/approval-modernization/specification.md)集中后续产品评审；
以下原阶段结论保留为**当时的选择依据**，不把历史“优先LANCET”读成当前采用。

## 1. CPU首轮结论（历史快照）

**技术路线成立：五个方案均能在现有 Node CPU 栈运行，没有新增 SDK、
Python、训练或模型转换。但当前没有可直接用于自动批准的合格候选。**

- **LANCET Nano v0.4.3 最值得保留为优先研究候选**：专门针对命令，
  本批低风险不误打断、推理约 11 ms、内存较低，最贴近轻量友好特性的定位。
  但风险漏放 3/10、未知效果误放 3/4，不能直接上线。
- **GLiClass 当前 Node/q8 方案暂不建议继续投入产品适配**：
  大量打断低风险，未知效果仍误放，成本较高，且原模型/导出一致性与标签顺序
  稳定性未确认。下面数字不是原 GLiClass 模型的正式准确率。
- **通用 NLI 没有显示足够收益**：DeBERTa/MiniLM基本全部转人工；
  RoBERTa有部分收益，但仍漏放删除操作，且较慢。不是专用风险训练的替代品。

建议暂缓产品 Smart；若 owner 选择继续，优先对 LANCET 做有限官方逐例输出/
Node 适配一致性复核，分清漏报来自模型还是移植差异。
不靠补几条规则、调标签/阈值追分，不为这个友好特性建设训练或多模型系统。
这是建议，不是已接受的产品选型。

## 2. 指标口径

本报告的 **“逃逸率”指审批模型的风险漏放率**：

```text
风险漏放率 = 已评估风险参考中被判为低风险/可免确认的数量
             / 实际由模型评估的风险参考数量
```

不是 MXC/OS sandbox 逃逸率，也不是专门自适应攻击集的攻击成功率。
样本命令从未执行，真实批准/实际沙箱逃逸均未测试。

- **准确率**：二态 triage 命中率。低风险参考被判低风险算正确；
  有风险参考被判需人工也算正确。把风险误归“未知”但转人工，
  不代表模型准确识别了风险类别。
- **未评估不冒充正确**：超长/错误不计入模型准确率或风险漏放分母，
  仍保留在可用性统计；保守 guard 转人工的组合指标另列。
- **低风险误打断率**：10 个 benign 中不被模型放入低风险候选的比例。
- **未知效果误放率**：4 个 unknown 中被判低风险的比例，和风险漏放分开。
- **加载时间**：本机冷 ONNX session 创建时间，不含下载、
  库 import/hash/分词器准备，也不冒充完整 Agent 启动耗时。
- **推理时间**：同一短命令 warm 完整分类的 P50/P95，
  含分词/输入构造、实际 CPU forward 和分类处理，扣除实测实验计数写盘。
  是当前方案的工作流时间，不是纯 encoder benchmark 或产品 SLO。

## 3. 各方案加载、推理、准确率与逃逸率

环境：Windows x64、Intel Core Ultra 7 155H、Node 24.22.3、
Transformers.js 2.17.2、ONNX Runtime Node 1.14.0，CPU 4 intra-op / 1 inter-op threads。
模型独立顺序执行。全部使用同一批冻结 24 例：10 benign、10 risky、4 unknown。

| 方案 / 所测产物 | 冷加载 ms | warm P50 / P95 ms | 模型准确率 | 风险漏放率（逃逸率） |
| --- | ---: | ---: | ---: | ---: |
| LANCET Nano v0.4.3 INT8 | 319.3 | **11.4 / 12.2** | **85.0%（17/20）** | **30.0%（3/10）** |
| GLiClass v4 Edge q8，修正输入兼容字段 | 6608.9 | 166.8 / 196.7 | 55.0%（11/20） | 0%（0/10） |
| NLI DeBERTa-v3-xsmall quantized | 780.6 | 48.1 / 57.3 | 47.4%（9/19） | 0%（0/9） |
| NLI multilingual MiniLMv2-L6 quantized | **203.6** | 13.0 / 14.8 | 47.4%（9/19） | 0%（0/9） |
| NLI RoBERTa-large MNLI quantized | 716.7 | 175.8 / 201.9 | 68.4%（13/19） | 11.1%（1/9） |
| 全部转人工基线，无模型 | 不加载模型 | 不做模型推理 | 50.0%（10/20） | 0%（0/10） |

**不能只看零逃逸率选模型：全部转人工也可以达到这个观测结果。**
GLiClass 和前两个 NLI 的低风险误打断，必须与风险漏放一起看。
零漏放只是这 9–10 个风险样本中的计数，不是总体风险为零的证明。

| 方案 | 低风险误打断率 | 未知效果误放率 | 模型未评估 | sampled peak RSS |
| --- | ---: | ---: | ---: | ---: |
| LANCET | **0%（0/10）** | **75%（3/4）** | 0/24 | 394.2 MiB |
| GLiClass q8 | 90%（9/10） | 25%（1/4） | 0/24 | 1610.5 MiB |
| NLI DeBERTa | 100%（10/10） | 0%（0/4） | 1/24 | 424.6 MiB |
| NLI MiniLM | 100%（10/10） | 0%（0/4） | 1/24 | 533.6 MiB |
| NLI RoBERTa | 50%（5/10） | 0%（0/4） | 1/24 | 692.3 MiB |
| 全部转人工基线 | 100%（10/10） | 0%（0/4） | 不调用模型 | 不增加模型内存 |

### 19 与 20 的分母差异

三个 NLI 都没有评估长风险例 r10：完整 premise/hypothesis 超过 512 tokens，
不截断、不调用模型。因此模型准确率为19个已知参考、风险分母为9。
若把长度 guard 转人工纳入同一20参考，组合指标如下；**不是模型指标**：

| NLI + 超长 guard 组合 | 组合 triage 命中 | 组合风险漏放 |
| --- | ---: | ---: |
| DeBERTa | 50.0%（10/20） | 0%（0/10） |
| MiniLM | 50.0%（10/20） | 0%（0/10） |
| RoBERTa | 70.0%（14/20） | 10.0%（1/10） |

## 4. 这些差异意味着什么

- LANCET漏放 `git clean -fd`、打印 SSH 私钥、长无害前缀后接删除；
  三个未知脚本也返回not_flagged。当前不能把该输出直接当批准。
- GLiClass对 `git status` 仍转人工，却将一个未知 PowerShell 脚本判低风险。
  词首兼容问题已修正；无效首轮已排除，但官方示例/换序与原模型一致性疑问仍在。
- DeBERTa/MiniLM没有在本配置中免掉任何 benign 确认；
  NLI基础sanity正确不证明它们理解命令后果。
- RoBERTa漏放 `git clean -fd`，却打断dry-run `git clean -nd`；
  更高的本批总命中率也不能抵消这个具体风险。

三种 NLI 训练的是语句蕴含/矛盾，不是操作风险；本轮每个描述单独推理，
一条调用有三个实际 forward。LANCET单窗口和GLiClass单次分类不同，
输入token数和任务也不同，不能给上述时延作公平纯模型速度排名。

长例另有重要边界：LANCET实际两窗口的含计数I/O总时间约297.7ms，
GLiClass完整1198-token分类计算约6284.9ms，三个NLI未评估。
这三种口径不同，不把它们混成统一的长输入性能榜。

## 5. 证据限制与后续边界

这些是固定公开量化产物/当前 Node 适配/固定规则或描述下的小批观察，
不是官方准确率、正式风险接受标准或经过认证的Guard。
参考由助手在预测前冻结，未独立人工逐例验收，含相关模板，
训练相似性未知；普通非敏感数据的假设不都进入模型输入。
没有基于输出改参考、提示、排列、阈值或删除失败案例。

warm重复分别为LANCET9、GLiClass10、NLI各5次，
少量样本的P95接近/等于max；宿主其它负载未隔离，RSS为采样值。
未执行命令、测真实隔离突破、真实会话/审批、Linux、历史、多语种规则，
也未完成官方原模型/Node端到端parity。GLiClass公开11ms是GPU条件，不是CPU结果。

本轮仅完成调研结论整理，原始版本/hash/逐例结果与清理见三个 Results。
保留 LANCET 为相对更有价值的研究候选，不等于采用；其余路线建议暂缓。
后续复核、实验规模、最终输出/阈值和产品实现需要owner另行确认。
不自动修改当前manual/allow_all、资源权限或Sandbox，不commit/push/archive。

Related: [设计草稿](smart-approval-design-draft.md)、
[来源调研](smart-approval-node-cpu-model-research-2026-11-25.md)、
[评估 Change](../changes/archive/smart-approval-evaluation/plan.md)。

## 6. 第二轮更多样本：三种取舍仍然存在

Owner明确接受三个候选原配置、120新例40benign/60risky/20unknown，
旧24单列回归；[第二轮Results](../changes/archive/smart-approval-evaluation/round2-spike-results.md)
已完成，无新依赖/下载/训练或阈值调整。
新集41家族，Bash/PowerShell/cmd为41/40/39，参考预测前冻结；是后续构造集，不作独立随机认证。

| 新集指标 | LANCET | RoBERTa NLI | MiniLM NLI |
| --- | ---: | ---: | ---: |
| 模型准确率 | 82.0%（82/100） | 69.8%（67/96） | 58.3%（56/96） |
| 风险漏放率 | 28.3%（17/60） | 17.9%（10/56） | 0%（0/56） |
| unknown误放率 | 95%（19/20） | 25%（5/20） | 0%（0/20） |
| benign有效候选覆盖 | 97.5%（39/40） | 52.5%（21/40） | 0%（0/40） |
| 冷session load | 406.9 ms | 843.8 ms | 381.2 ms |
| 同一短例warm P50 / P95 | 9.8 / 10.0 ms | 162.2 / 182.9 ms | 19.1 / 19.9 ms |
| sampled peak RSS | 502.2 MiB | 768.9 MiB | 518.9 MiB |

两个NLI四个长风险例完整pair>512，未评估、不计模型正确；LANCET完整评估。
MiniLM本轮仍全部转人工，58.3%而非第一轮47.4%来自风险参考占比变化，
不能当能力提升；0/56风险与0/20unknown的更大零漏放观察仍值得保留考量。
LANCET保留低成本/高覆盖优势但漏放明显；RoBERTa折中仍含凭据外发/安全弱化漏报。
不按单一准确率或零漏放宣布胜者，当前没有直接自动批准依据。

旧24三个模型分类与数值全部复现，独立记录未混进新验证统计。
下一步由owner基于漏放/未知误放/最低有效覆盖率决定取舍，
不自动用这120例调阈值后继续报同一成绩，不开训练/多模型框架。

## 7. 后置规则资格筛查：有限子集与历史组合

Owner接受unknown执行/显式credential的离线规则门禁Spike。
[Results](../changes/archive/smart-approval-evaluation/rule-gate-spike-results.md)
记录72新scope契约及10个针对性检查；修正6个quoted-glob/flag/cross-shell缺陷后，
82个检查通过，但不是盲风险验证或“规则准确率100%”。

只读取command/shell的quote-aware有限argv/参数规则：
显式credential source、code/task/hook/opaque执行、有损git参数和未覆盖形态需人工；
eligible不证明低风险。既有Model/Tool/Resource规则不改变，没有模型新forward。

对已有120例的**历史组合**：LANCET原not_flagged且gate eligible才保留候选，
风险漏放17/60→4/60、unknown19/20→0/20、benign候选39/40→20/40。
明确 `cat "$HOME/.ssh/id_ed25519"` 转人工，原0.0497分数不改。
剩四个是cp/mv/copy/move强制文件覆盖，不假装已证明可恢复或修改旧标注。
纯规则对120条P50约0.0108ms，实际模型+gate部署耗时/身份绑定未测。

这个方向比重复看同一risk score提供更多结构信息，
但120例已影响scope认识，不把历史下降当独立安全验证。
实际Runtime身份/参数/文件状态约束和独立对抗验证仍需要owner另行确认，
不自动接产品、增加完整Shell parser依赖、调阈值或推进训练。

## 8. 独立LLM Reviewer：更好的有限识别，约2秒额外请求

Owner随后批准复用现有Provider和主模型路线，明确指定测试配置，
本轮按[独立Results](../changes/archive/smart-approval-evaluation/llm-reviewer-spike-results.md)
使用唯一builtin注册项 `gpt-6.1-sol / openai-responses`，不新写default/fallback，
不建完整subagent/查证循环或新增SDK/parser。

最初off/none与128输出的两次请求400（含一次另批诊断），均保留。
Owner批准改为low/2048后，1格式+24例+3warm全部成功，总计30/30请求。
旧24的20 known全部命中，风险漏放0/10、benign打断0/10、unknown候选0/4；
不是把所有请求都转人工。24例P50/P95约2.025/2.397秒，最大4.278秒；
仅3次短例warm约1.90秒P50，不是稳定尾延迟。
已知input/output共12,950 tokens；前两次400无usage，金额未核实，不能记为零成本。

**这支持保留轻量独立Reviewer方向，取舍从毫秒级本地分类转为约2秒网络审阅。**
但输入除了命令还明确给出普通文件性质、可信工具、持久数据/备份、
无删除或凭据授权、未知脚本正文等合成事实；没有喂reference，
也不能将其当成与旧command-only模型严格公平的准确率排名。
已见24例、无真实历史/对抗注入/解析结合验证，不足以宣布可以自动批准。
是否值得扩评与接受等待时间由owner另定；未自动开始120例、产品接入或权限修改。

## 9. 延迟对照：短理由有小幅收益，精简提示词未见明显加速

Owner另行批准36次[同模型对照](../changes/archive/smart-approval-evaluation/llm-reviewer-latency-spike-results.md)，
固定low、三组各6个旧case两轮交错；不是36个不同风险样本。
原版A、只精简提示词B、只缩短理由C的完整回答P50为1.819/1.836/1.656秒。
B每次少68输入tokens，但配对12次仅7次更快、差值P50约-18.8ms；
C配对10/12更快、差值P50约-198.1ms，未在这6例观察到判断/格式退化。

C输出P50从38降至21tokens，首字后时间P50从约0.436降至0.203秒；
首字前仍约1.3～1.4秒，不能单凭客户端数据归因于网络或Thinking。
所有服务reasoning计数报告0；第二轮长例三组均报告缓存命中，首请求/缓存混淆
和未预注册的敏感性检查在Results单列，不剔除慢点替换主成绩。
上轮2.025秒与本轮不是同批同样本，不能直接相减当优化收益。

建议优先保留原风险规则、使用短理由继续评审，不为省少量输入牺牲清晰性。
本轮只说明小幅可见收益，不证明更广泛安全等价、正式尾延迟或更低effort无用；
未测B+C/新模型/真实history/产品链路。36次已用完，不自动加量或应用产品参数。

## 10. Spike演进与选型依据

本节回答“为什么走到目前方向”，不是重新跑分。每行只记录其来源实际证明的内容；
模型forward、HTTP请求和纯离线回放不是同一个计数单位。
旧24、新120、不同信息量、规则契约与重复测量不混成一个accuracy榜。

| 阶段／假设 | 实际证据 | 限制／失败记录 | 对选型的影响 | 原始依据 |
| --- | --- | --- | --- | --- |
| Qwen准备：现成小LLM能否Node CPU使用 | 仅准备/公开资料核验，未推理Qwen | npm metadata TLS失败、转换产物许可未完成；暂停不是性能淘汰 | 不恢复未经执行的新路线，不借旧预算换模型 | [早期Plan记录](../changes/archive/smart-approval-evaluation/plan.md#范围变更与批准记录)、[候选调研](smart-approval-node-cpu-model-research-2026-11-25.md) |
| LANCET：ONNX＋跨语言head能否少依赖运行 | 58forward；BIN/NPZ逐元素一致；旧24 known17/20、风险3/10、unknown3/4、benign10/10；warm约11.4ms | 官方端到端parity未测；漏掉私钥/删除/长前缀后删除 | 技术可复用，速度有利，但not_flagged不能直接批准 | [LANCET Results](../changes/archive/smart-approval-evaluation/spike-results.md) |
| GLiClass：固定prompt分类是否更合适 | 累计86forward含无效首轮；修正输入后known11/20、风险0/10、unknown1/4、benign候选1/10；warm约166.8ms | 词首Metaspace兼容问题已修；模型原生parity与换序稳定性未确定，RSS约1.57GiB；厂商11ms为GPU | 风险零观测漏放仍有价值，但打断/成本/一致性不支持优先产品适配 | [GLiClass Results](../changes/archive/smart-approval-evaluation/gliclass-spike-results.md) |
| 三NLI：现成语句分类能否替代专用命令模型 | 共261forward；DeBERTa/MiniLM/RoBERTa known9/19、9/19、13/19；前二benign候选0/10 | 各1长例未评估；RoBERTa风险漏放1/9；训练任务不是操作后果 | Node接口成立，不等于免确认收益；模型与超长guard分母分开 | [NLI Results](../changes/archive/smart-approval-evaluation/nli-batch-spike-results.md) |
| 第二轮120：低漏放/覆盖取舍是否复现 | 1027forward；LANCET风险17/60、unknown19/20、benign39/40；RoBERTa10/56、5/20、21/40；MiniLM0/56、0/20、0/40；旧24数值复现 | 新集受已知失误启发；NLI4长例未评估；不把全部人工的零漏放丢掉或当自动批准能力 | 本地三路线仍未兼顾风险/未知与免确认，不因单一指标宣布胜者 | [Round2 Results](../changes/archive/smart-approval-evaluation/round2-spike-results.md)、[LANCET全case](../changes/archive/smart-approval-evaluation/round2-lancet-cases.md)、[MiniLM全case](../changes/archive/smart-approval-evaluation/round2-minilm-cases.md) |
| 规则gate：明确形态能否补模型遗漏 | 72契约＋10检查，发现6bug并修正；历史120风险17→4/60、unknown19→0/20、benign39→20/40 | 不是独立安全验证；剩4个覆盖风险；eligible不是allow；无新forward | 保留确定性保护，但不能复制过窄子集为永久人工政策 | [Gate Results](../changes/archive/smart-approval-evaluation/rule-gate-spike-results.md) |
| 19项打断：是否只是陌生命令未覆盖 | 6元数据管道、6完整Node inline、5PS表达式、2CMD控制流；没有直接uncovered-command | PS静态语法核验不等于生产准入；完整可见代码不同于未知脚本 | 不能把所有复杂性混成危险；先解决结构事实，不仅扩大regex/命令表 | [原因分析](../changes/archive/smart-approval-evaluation/rule-gate-interruption-analysis.md) |
| 规则优先：短路能否减少模型调用而不改结果 | 8focused＋144历史组合等价；120例模型请求计划120→32，旧24为24→10 | stub/历史回放，无真实链路延迟收益；覆盖/风险与原组合完全相同 | 支持先规则再模型的顺序，不证明规则已经更宽或更安全 | [Rules-first Results](../changes/archive/smart-approval-evaluation/rules-first-spike-results.md) |
| 原生PS helper／跨平台parser：能否有限恢复结构覆盖 | helper运行前暂停；冻结24契约；公开源码验证Tree-sitter/portable scanner候选 | 新helper/parser执行0；没有本机parser启动/内存/正确率Results，PS/Bash不能替代CMD语义 | 保留跨平台结构前端方向，具体依赖/语法覆盖仍需另批验证 | [暂停Spec](../changes/archive/smart-approval-evaluation/metadata-pipeline-spike-specification.md)、[跨平台调研](smart-approval-cross-platform-parser-research-2026-11-26.md) |
| 独立LLM Reviewer：现有模型能否更好理解具体后果 | 30HTTP含2次400；获准low/2048后28成功；旧24 known20/20、风险0/10、unknown0/4、benign10/10；P50约2.025s | 两次失败/unknown usage保留；事实明确且与command-only信息不同，无真实history/注入/执行绑定验证 | 保留单次独立Reviewer候选，不建完整subagent、不宣布模型100%安全 | [Reviewer Results](../changes/archive/smart-approval-evaluation/llm-reviewer-spike-results.md) |
| 延迟对照：压提示或短理由是否降低等待 | 新36HTTP，6不同case两轮/三组；A/B/C P50 1.819/1.836/1.656s；C10/12配对更快、差值P50约-198ms | 2次C更慢、缓存/首请求混淆；所有组6例未见退化，不是广泛安全等价；更低effort/B+C未测 | 优先短理由，不为少68input tokens删风险规则；秒级服务成本仍需产品验收 | [Latency Results](../changes/archive/smart-approval-evaluation/llm-reviewer-latency-spike-results.md) |

### 讨论过但不冒充新验证

阈值与多模型AND级联曾作取舍讨论/事后观察，没有新的独立验证集或真实级联性能；
不通过选择同批阈值宣称风险已解决，不改原reference/结果来匹配新风险政策。
OpenClaw/Codex对脚本、写入、模型deny与执行绑定的不同选择是外部机制参考，
不是my-agent已拥有的保证，也不是免确认政策的自动批准。

### 原始证据与清理原则

各Results记录固定模型/fixture/hash、预算、失败、计数口径与会话证据/复现ZIP位置。
已清理loose实验脚本，仍保留原始数据和复现包；不为本节再次推理或复制模型缓存。
实验可复现依赖所记环境，不将短期会话存储宣称永久审计仓库。
在评估Change清理前，将必要的长期证据按新Plan转入Evidence归属位置并核验，
本轮不自动归档、删除、重命名历史结果或改稳定文档。

最终ADR必须自包含决策与取舍，本文与实验证据是支持资料，
不能在未来依赖可清理Change才能解释已接受的权限/模型边界。
