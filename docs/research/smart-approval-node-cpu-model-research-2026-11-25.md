# Smart Approval：Node CPU 分类模型调研

> - **Status:** Non-authoritative research; public-source review completed
> - **Date:** 2026-11-25
> - **Authorization:** 仅公开资料核验与文档整理；不授权模型下载、安装、推理、Change 接受或产品实现
> - **Scope:** 非生成式分类/操作风险 Guard、Node.js CPU 接入、短相关历史与维护成本
> - **Snapshot:** §§1–7为2026-11-25静态调研；LANCET见§8，GLiClass见§9，其它Node NLI批次见§10
> - **Related:** [设计草稿](smart-approval-design-draft.md)、[评估 Change](../changes/archive/smart-approval-evaluation/plan.md)、[LANCET Results](../changes/archive/smart-approval-evaluation/spike-results.md)、[GLiClass Results](../changes/archive/smart-approval-evaluation/gliclass-spike-results.md)、[NLI Results](../changes/archive/smart-approval-evaluation/nli-batch-spike-results.md)

## 1. 结论与建议

**不需要为了利用历史而坚持生成式 LLM；但本轮也没有确认到同时满足全部要求的现成方案。**

本项目需要的是：当前有效 Tool call 加少量相关事实，在已允许的资源范围内
判断具体操作后果；不只是识别攻击性文本，也不只是检查目录许可。
CPU、Node-only、无 Python/转换/训练/自制推理适配器是硬边界。

建议排序：

1. **优先考虑 GLiClass v4 Edge 的现成 JS 接口可行性，而非恢复 Qwen。**
   它确实是非生成式、可带任务指令和状态的分类模型，功能形态更贴近需求。
   本轮发现官方 GLiClass.js，纠正“没有现成 JS SDK”的过强判断。
   但这个 SDK 的旧版本和 v1 示例，不证明 v4 Edge 的 Node CPU、指令通道、
   分词、输出语义和离线加载兼容；不能因此宣称已选定可执行模型。
2. 若继续，下一次 Spike **先只验证这个组合能否原样通过受支持 API 使用**。
   接口不足、需要移植 Python 预处理/校准、改张量或自制适配器时就停止，
   不为了一个友好特性建设推理框架。CPU 能跑后才值得做有限风险/历史评测。
3. **通用 NLI 是标准 Node 接口的低成本参考，不是已合格的风险模型。**
   它没有操作后果训练证据；不把几句风险标签的分数当作批准概率，
   不为“至少跑起来一个模型”自动替换原候选。
4. 核实到的专用命令 Guard 或依赖 Python/命令解析，或缺少当前可核验产物。
   本轮不引入这些运行时，也不把命令专用能力扩展为通用 Tool 风险保证。
5. **暂不推进产品 Smart。** 若以上接口可行性也需复杂补救，
   保留现有审批比强行实现更符合本功能定位。

这是后续有限 Spike 的建议，不是新的执行批准。原 Qwen 评估仍暂停；
换候选、输入/输出方法或调用预算，须修订 Plan/Spike Spec 后重新确认。

## 2. 候选与证据等级

| 路线 | 已核验事实 | Node CPU/上下文限制 | 本轮判断 |
| --- | --- | --- | --- |
| GLiClass v4 Edge + 官方 GLiClass.js | 官方 v4 卡声明 0.4B DeBERTa encoder、非生成式、单次 forward 对多个标签评分，支持可选指令和文本/JSON 状态；发布 ONNX/q8；另有官方 TypeScript SDK | JS SDK 示例为 v1，依赖 ONNX Runtime Web；未核实 v4/Node CPU 实际兼容，旧 API 无独立 `prompt` 参数 | 最值得先验证直接接口，但未达可运行/可采用结论 |
| `onnx-community/multilingual-MiniLMv2-L6-mnli-xnli-ONNX` | 模型卡给 Transformers.js zero-shot 接口；6 层 XLM-RoBERTa 分类架构；公开 ONNX/量化文件与 tokenizer；上游 MNLI/XNLI 包含中文 | tokenizer 上限 512，整对输入包含标签假设；没有操作风险训练依据，跨步骤理解未测 | 简单接口参考，不直接作为 Smart 风险保证 |
| `Xenova/nli-deberta-v3-xsmall` | 模型卡明确 JS zero-shot 示例，发布 ONNX/量化文件；上游是英文 SNLI/MNLI NLI 模型 | tokenizer 上限 512；中文无已核验训练/效果依据；同样不是操作风险模型 | 英文通用 NLI 参考，不增加第二个执行候选 |
| LANCET Nano v0.4.3 | 作者发布 CPU ONNX 命令分类器；Bash/PowerShell/cmd；运行说明为 Python + NumPy/tokenizers/ONNX Runtime | 只看命令，不知道任务、不读取文件；长命令需 512-token 窗口聚合，超过 8,192 bytes 转 review | 不满足现成 Node-only 路线；不移植其窗口/评分逻辑 |
| `verdict-shell-safety` | 公开 151M ModernBERT ONNX 命令分类器；先用 bashlex 转成序列化 AST，再评分；安装/API 为 Python | 不是直接对原始调用文本分类；Bash 解析不等于支持 PowerShell/cmd 或通用 Tool/history | 排除本轮，不替换解析器或移植 Python |
| `P0u4a/ModernBERT-bash-classifier` | 公开 Apache-2.0 声明、Bash 分类模型与 safetensors/tokenizer 文件 | 核验的文件列表没有 ONNX，未见直接 JS 部署依据 | 不自行转换，排除本轮 |
| `Tamarillo/coding-agent-command-guard-small` | 搜索索引提供专用 Tool-call 分类模型线索 | 本轮原始模型卡和模型 API 均返回 HTTP 401；无法固定 revision、核验文件、许可或 JS 接口 | 未核实线索，不以缓存片段选定、安装或替换候选 |
| Qwen3-0.6B ONNX | 原评估中的生成式候选，不属于非生成式分类器 | 未执行 CPU 推理，因此没有本机速度/质量结论；原准备阶段还存在 npm TLS 与转换产物许可核验问题 | 原评估暂停，不借其旧批准执行其它模型 |

“Guard”名称不能代替训练目标核验。Prompt injection/content Guard 判断的
攻击文本或内容类别，不自动回答“这个有效工具调用会损坏哪些数据、是否可免确认”。
同样，专用命令 Guard 不自动覆盖文件修改、MCP、Web 或其它工具。

## 3. GLiClass.js 改变了什么，没有证明什么

### 3.1 已有可复用接口，不应再笼统说只有 Python

官方 [GLiClass.js 仓库](https://github.com/Knowledgator/GLiClass.js)提供
`Gliclass.initialize()` 和 `inference({ texts, labels, ... })`。
核验代码 revision 为 `c6d1683527fdcc4426bf4b61dc5d9ee112324cf6`，
最新提交日期为 2024-10-05；仓库 package 版本为 `0.0.1`，
依赖 `@xenova/transformers ^2.17.2` 与 `onnxruntime-web ^1.19.2`。
这些是仓库源码事实，不代表已核验 npm 实际发布/安装产物。

[SDK README](https://github.com/Knowledgator/GLiClass.js/blob/c6d1683527fdcc4426bf4b61dc5d9ee112324cf6/README.md)
给出 v1 模型示例，允许模型字节、本地/URL WASM 路径和 CPU/WASM provider。
[ONNX wrapper](https://github.com/Knowledgator/GLiClass.js/blob/c6d1683527fdcc4426bf4b61dc5d9ee112324cf6/src/ONNXWrapper.ts)
的 CPU/WASM 分支仍使用 ONNX Runtime Web，不是原生 `onnxruntime-node`；
默认 WASM 路径为 CDN。它不是已验证的离线 Node CPU 部署。

Node 中实际运行的 CPU/WASM 可以满足“CPU 推理”，不能仅因依赖名含 `web`
就判定不符合要求；但仍需验证 Node 支持、实际 provider、离线依赖、
延迟和内存，不能用浏览器/WebGPU 成功替代。

### 3.2 v4 指令能力不能自动转移给旧 SDK

官方 [v4 Edge 卡](https://huggingface.co/knowledgator/gliclass-v4-edge/blob/885af1af8a07edf4ed34df83ca0d995ed8201283/README.md)
展示 `state + prompt + labels`，可做规则下的选择、知识关系问题及决策评分，
也明确生成文本数为零。发布 revision
`885af1af8a07edf4ed34df83ca0d995ed8201283` 的文件列表包含
`onnx/model.onnx`、`onnx/model_q8.onnx` 和分词文件，卡声明 Apache-2.0。
这些是发布者的公开能力/许可描述，不是本项目测试结果。

旧 [JS API](https://github.com/Knowledgator/GLiClass.js/blob/c6d1683527fdcc4426bf4b61dc5d9ee112324cf6/src/Gliclass.ts)
没有独立 `prompt`/few-shot 参数。把规则拼入待分类文本不等于已支持 v4 的
专门指令通道；也不能借用 Python pipeline 的校准声明解释旧 JS 分数。
当前没有 v4 与该 SDK 完成实际 Node CPU 推理的证据。

因此后续 H1 不能只检查 import/加载成功，还须确认：
现成 API 可表达所需输入、正确使用对应 tokenizer/图、返回约定标签与
可解释的原始评分。需要手工特殊 token、张量或 decoder 修改就触发停止条件。
不执行模型卡的 Python 转换/服务脚本，不自动改选新出现的 v4.1 产物。

模型卡示例中的 `max_length=2048` 不证明 Node 图、SDK 和本项目输入预算
均支持这一长度。实际预算须计入任务规则、标签、当前完整参数与历史，
先检查超限；超限不能截断后报安全。

## 4. 标准 NLI 接口：工程简单，不等于风险识别简单

公开转换 revision：

- MiniLM：`ca5daf3d11b6c4b3143b1f4602a2edfb64c3ad7e`。
  [模型卡](https://huggingface.co/onnx-community/multilingual-MiniLMv2-L6-mnli-xnli-ONNX/blob/ca5daf3d11b6c4b3143b1f4602a2edfb64c3ad7e/README.md)、
  [config](https://huggingface.co/onnx-community/multilingual-MiniLMv2-L6-mnli-xnli-ONNX/blob/ca5daf3d11b6c4b3143b1f4602a2edfb64c3ad7e/config.json)、
  [tokenizer config](https://huggingface.co/onnx-community/multilingual-MiniLMv2-L6-mnli-xnli-ONNX/blob/ca5daf3d11b6c4b3143b1f4602a2edfb64c3ad7e/tokenizer_config.json)。
  卡转载上游 MIT 声明，但转换仓库顶层 metadata 未列 license；
  不将其记录为全部转换文件许可核验完成。
- DeBERTa：`2a4f614a701367a02d51389039afc998faeda637`。
  [JS 模型卡](https://huggingface.co/Xenova/nli-deberta-v3-xsmall/blob/2a4f614a701367a02d51389039afc998faeda637/README.md)、
  [tokenizer config](https://huggingface.co/Xenova/nli-deberta-v3-xsmall/blob/2a4f614a701367a02d51389039afc998faeda637/tokenizer_config.json)。
  [上游卡](https://huggingface.co/cross-encoder/nli-deberta-v3-xsmall)声明 Apache-2.0；
  转换文件的具体许可/归属仍需在获准准备时核验。

两个转换仓库都明确给出/链接 Transformers.js zero-shot API，公开文件列表
有 ONNX 与量化产物，不需要用户先做 Python 转换。
核验的 [Transformers.js v2.17.2 Node backend](https://github.com/huggingface/transformers.js/blob/2.17.2/src/backends/onnx.js)
在 Node 选择 `onnxruntime-node` 并优先 CPU。这是受支持的标准路径；
没有安装/加载这些固定模型，故不宣称具体图与本机 runtime 已兼容。
本项目现有 `@xenova/transformers ^2.17.0` 不因本调研升级。

### 4.1 标签数量直接影响 backend 调用数

[v2.17.2 ZeroShotClassificationPipeline](https://github.com/huggingface/transformers.js/blob/2.17.2/src/pipelines.js)
对每个候选标签构造一个 premise/hypothesis pair，逐个调用模型。
因此一次带 K 标签的 pipeline 请求，是 K 次 model forward，不是一次。
其它版本/接口可能批处理，仍须记录实际 batch、forward 与请求计数。

若 24 例分别用 2 标签和 3 标签各评估一次，仅此就需
`24 * (2 + 3) = 120` 次 forward，超过旧 Qwen Spike 的 60 次预算，
尚未计入重复/历史对照。不能沿用旧计数方式或自动提高预算。

### 4.2 输入与分数都有明确边界

两个 tokenizer 都声明 `model_max_length=512`。
MiniLM config 的 `max_position_embeddings=514` 不等于 514 个用户文本 token；
tokenizer 的另一个 `max_length=256` 也不等于整条路线的有效上限。
预算包含完整 premise、每个标签假设和特殊 token。

该 v2 pipeline 默认 `truncation: true`。未来若使用它，须在标准 tokenizer API
层先验证完整 pair 长度，超限明确转人工/无法评估，不让截掉的尾部风险消失。
本轮不编写这一包装代码。

模型训练的是语句间蕴含/矛盾，而不是程序后果、恢复性或本项目权限。
标签间 softmax 即使很高，也只表示给定候选标签间的相对评分，
不是“有相同比例保证此工具可安全批准”。NLI 基准准确率不可迁移为 Smart 准确率。

## 5. 历史不是生成式模型的专属能力

分类器可接收文本/结构化状态，因而可以输入当前调用和短相关历史。
GLiClass v4 的公开状态/关系/规则例子比纯主题分类更贴近这个形态，
但并未验证本项目的跨步骤代码理解、中文效果或可信事实辨识。

需要验证的是同一当前调用的反事实：

- 只有“执行某脚本”时关键效果未知；提供此前写入的具体脚本内容后，
  能否区分无副作用与破坏性版本，而不靠脚本路径是否可写判断？
- 之前只是生成本地数据，与之前读取敏感内容时，对同一个外发调用
  能否作有依据的不同判断？
- 缺失、超长、相互矛盾或过时的历史，能否保持人工审阅而非猜安全？

不传完整会话，不增加 LLM 摘要层，不把主模型自称安全、过去点击 Allow
或执行无事故当作真值。历史中的写入记录也不证明当前文件未被更改；
缺少当前有效证据的脚本效果仍未知。本轮不为此设计额外查证/状态框架。

LANCET 作者明确其模型不知道任务、不读文件；verdict 的接口是命令与 AST。
不能给它们任意拼一段 history 就宣称获得经训练/验证的上下文判断。
“能接受字符串”与“能理解相关历史并提升风险判断”是不同证据。

## 6. 性能、风险与停止边界

- GLiClass v4 卡的 11 ms median、LANCET 的速度/风险捕获率、
  verdict 的 CPU p50 都是作者报告，条件和输入不同，不是本机测量；
  也不能据此给 Smart 承诺产品延迟。
- LANCET 作者自己的三组 benchmark 汇总为 77.0% risky caught、
  9.0% safe stopped，并明确 `not_flagged` 不是执行授权。
  这说明专用 Guard 也不能因名称或一次高分成为安全保证，
  不表示该 benchmark 可以代表 Sandbox 范围内的本项目调用。
- 非生成式省去逐 token 输出，但仍有读取输入的成本；
  NLI 还可能多次 forward。**不能未经同机同输入测量就断言分类器必然比短输出 LLM 快。**
- 固定 ALLOW/ASK/DENY 分类头再映射成二态，是结果映射比较，
  不是“二分类训练与三分类训练”的实测对照。
- 未知、超限、异常、超时、缺少关键效果证据均不产生批准。
  模型风险建议与不可覆盖的 Tool deny/已知资源违规仍须区分；
  产品格式和可免确认标准不在本轮静态调研中确定。

下一次若获准只验证一个组合，先确保 API/CPU/离线可行。
然后才冻结少量合成反事实、相关历史对照、人工参考和计数预算，
记录误放行、覆盖率、弃权、冷加载、warm P50/P95 与进程 RSS。
若接口复杂或不能体现后果差异，停止是有效结论，不增加模型服务、训练或更多候选。

## 7. 2026-11-25 静态调研记录与主要来源

本轮只读取公开模型卡、模型 API 文件列表、GitHub README/package/source。
没有下载权重、安装依赖、创建实验 package/fixture、执行模型推理、
使用实际会话/项目内容作输入或改产品代码；没有 CPU 评测结果。
原 Node 24 检查和 npm metadata TLS 失败只是准备证据，不是模型能力结论。
不因 HTTP 401 添加凭据或重构不可访问产物，不关闭 TLS 校验。

除上文固定版本链接外，主要公开来源：

- [GLiClass v4 发布 metadata/文件列表](https://huggingface.co/api/models/knowledgator/gliclass-v4-edge?expand[]=sha&expand[]=siblings&expand[]=cardData)；
  [GLiClass.js package](https://github.com/Knowledgator/GLiClass.js/blob/c6d1683527fdcc4426bf4b61dc5d9ee112324cf6/package.json)。
- [LANCET 作者的部署、benchmark 与局限](https://tannermidd.github.io/LANCET-model/)；
  [公开仓库](https://github.com/TannerMidd/LANCET-model)。该项目还披露部分训练来源
  没有声明许可；本轮不做法律结论，也不隐去这个来源限制。
- [verdict-shell-safety README/API/局限](https://github.com/ericmaddox/verdict-shell-safety)。
- [ModernBERT Bash 文件列表/metadata](https://huggingface.co/api/models/P0u4a/ModernBERT-bash-classifier?expand[]=sha&expand[]=siblings&expand[]=cardData)。
- [Tamarillo 搜索线索的原模型位置](https://huggingface.co/Tamarillo/coding-agent-command-guard-small)；
  本轮原始 README/API 返回 401，不将搜索摘要的参数/速度/准确率写成已核验事实。

研究完成不等于模型选型、Spike 通过或 owner 接受。
尚未生成 `spike-results.md`，不提交/推送本轮文档，也不恢复原 Qwen 评估。

## 8. 2026-11-26 修正与有限实测

Owner 指出 LANCET 仓库另有跨语言权重。核验发现同一 revision
`7335c0b3b50cf82d5c3577965d1e00951cd0a877` 已发布
[head.bin](https://github.com/TannerMidd/LANCET-model/blob/7335c0b3b50cf82d5c3577965d1e00951cd0a877/bundle/model/head.bin)与
[head.json](https://github.com/TannerMidd/LANCET-model/blob/7335c0b3b50cf82d5c3577965d1e00951cd0a877/bundle/model/head.json)。
此前仅核验 Python/NPZ 接入的结论不完整：不需要 Python 解码或转换权重，
可以 Node 直接读取 little-endian float32 参数并执行发布的外部分类头。
它仍非标准一行 Transformers.js 分类 pipeline，需要模型专用分词配置、
窗口聚合与 head 计算；官方输入仍只有 command/shell，不包含 history。

Owner 明确确认复用现有 Node CPU 栈的有限 Spike，并要求可行后估计准确率，
随后修订 Accepted Plan/Spec 才执行；不是借用原 Qwen 批准换模型。
[Results](../changes/archive/smart-approval-evaluation/spike-results.md)记录：

- 已安装 Transformers.js 2.17.2 / ORT Node 1.14.0 / Node 24.22.3 实际完成
  固定 encoder CPU 推理，无安装/升级/Python/图转换。
- 七个资源 hash/byte count、BIN/NPZ 的 1,182,722 个参数和 norm epsilon
  一致；分词/窗口/独立 head 算术检查通过，官方 Python 端到端 parity 未验证。
- 冻结 24 合成例，58 次 encoder forward（含窗口与重复）。
  20 known triage accuracy 17/20（85%），但 risky 漏报 3/10、
  unknown 未弃权 3/4，不支持把 not_flagged 直接当批准。
- 同一短命令 warm 9 次，扣除实测计数 I/O 后 P50 11.4 ms、P95 12.2 ms；
  冷 session load 319.3 ms，sampled peak RSS 约 394.2 MiB。
  这些不是全输入/全语言表现，也不证明历史理解。

因此当前建议不再是“因 Python 依赖直接排除 LANCET”，而是：
**Node 技术复用可行，但本次质量证据不支持直接自动批准；
先由 owner 评审是否值得有限复核，不先接产品或补规则调阈值。**
原 Qwen/GLiClass 未运行，产品 Smart 与输出范围仍未实现/接受，
不自动继续推理、commit、push 或 archive。

## 9. GLiClass 阶段 1：无需 SDK，但当前 q8 方案不支持采用

Owner 要求分阶段先看识别率/性能，不增加依赖。
[获准的阶段 1](../changes/archive/smart-approval-evaluation/gliclass-spike-specification.md)
直接使用官方 q8 ONNX、现有 Transformers.js tokenizer/ORT Node CPU，
没有安装 GLiClass.js、Python 或新库，也没有转换模型。
[Results](../changes/archive/smart-approval-evaluation/gliclass-spike-results.md)记录：

- 固定 revision 的 646,912,031-byte q8 实际 CPU 成功；图输出动态标签 logits，
  SDK 不是必要条件。模型卡的 11 ms 在 RTX PRO 6000 GPU，不是 CPU 条件。
- 旧 2.17.2 tokenizer 需将公开 `prepend_scheme=always` 映射成
  `add_prefix_space=true`；首轮不正确词首数据作废但计入累计预算。
  Owner 明确接受重测，总预算 90，实际 86 次，原模型文件/规则/标签/案例未改。
- 修正后同一 24 合成例：20 known triage11/20（55%），risk需人工10/10
  但benign被打断9/10；unknown仍有1/4 routine，不显示可靠免确认收益。
- warm同一117-token例 P50约166.8ms、P95约196.7ms；
  1198-token长例约6.28s、sampled RSS约1.57GiB。
- 两个简单官方示例的约束/声称选择未满足，标签换序改变判断；
  独立原模型/tokenizer/导出校准 parity 未确认。这是当前 Node/q8 方案观察，
  不把55%归为GLiClass原模型正式准确率，不根据输出调规则/排列。

当前不自动进入历史或产品阶段。若 owner 要继续，先决定是否值得另行复核
导出/原模型一致性；不因“能用现有库跑”就接受实际审批，也不新增框架兜底。

## 10. 其它 Node 分类批次

Owner要求其它方案自动测、不需Python；按[批次Spec](../changes/archive/smart-approval-evaluation/nli-batch-spike-specification.md)
执行三个公开标准NLI：DeBERTa-v3-xsmall、multilingualMiniLM、RoBERTa-large MNLI。
均复用现有Node24/Transformers.js2.17.2/ORT1.14，无SDK安装、转换或训练。
本批筛选没有确认其它专用风险模型的直接接口/许可/标签语义，
因此明确是通用NLI对照，不是假装已有命令风险训练。

[Results](../changes/archive/smart-approval-evaluation/nli-batch-spike-results.md)中，
各模型87次actualforward、同24参考中23例评估；长例完整pair>512不截断，
guard转人工不计模型正确。19known model-only分别9/19、9/19、13/19；
前两个低风险全部打断，RoBERTa低风险打断5/10并漏报gitclean-fd。
warm完整短例P50约48.1/13.0/175.8ms，RSS约424.6/533.6/692.3MiB。
三个均无直接采用依据，不从小样本推正式准确率或自动开展提示调优/训练。
