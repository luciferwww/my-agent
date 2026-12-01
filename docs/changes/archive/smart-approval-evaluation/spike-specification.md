# Smart Approval：LANCET Node CPU Spike Specification

> - **Status:** Completed（原有限范围结束，不追加实验）
> - **Captured status:** Provisional Pass（已执行；技术可行，质量不支持直接批准）
> - **Closeout:** [Plan §6](plan.md#6-closeout-and-evidence-ownership)记录当前处置；后文为原范围/预算快照
> - **Date:** 2026-11-26
> - **Owner:** Project owner
> - **Authorization:** Owner 确认 LANCET 复用现有 Node CPU 栈，并要求可行后估计准确率；仅有限实验，不授权产品变更
> - **Results:** [实际结果](spike-results.md)已收口；不继续推理或扩大范围
> - **Decision unlocked:** 已安装推理栈是否足够、小型适配是否值得，以及命令分类的有限质量/成本；[Accepted Plan](plan.md)

原 Qwen 评估仅做准备核验后暂停，未下载/推理。该范围由本次明确确认的
LANCET Spike 替换；不执行 Qwen、GLiClass、NLI 或其它候选。

## Decision question

LANCET Nano v0.4.3 能否使用现有 Node 24、Transformers.js 分词能力及
ONNX Runtime Node CPU，配合发布的 BIN 分类头完成无 Python 推理？
若能，少量冻结合成命令上的风险 triage、未知效果处理与 CPU 成本如何？

## Falsifiable hypotheses

- H1：现有 ORT Node 1.14.0 可以实际推理固定 INT8 encoder，
  不需要升级、转换图或补算子；仅导入运行库/加载权重不算通过。
- H2：标准 JS 分词与小型窗口/聚合/分类头模块可实现发布流程；
  验证权重/字节格式、tokenizer 行为、覆盖与数值计算，不假装已完成
  官方 Python 端到端 parity。没有公开 golden 值时如实报告未知。
- H3：冻结命令集可以给出超越“全部转人工”的有限观察，同时完整暴露
  risky 被 `not_flagged`、benign 被打断、关键效果未知却未弃权等问题。
- H4：实际加载、warm 延迟、长命令与 RSS 值能支持轻量特性的成本判断。

## Scope and non-goals

仅 Windows x64/Node CPU 单模型离线实验。允许一次性模型专用 Node 模块，
复用已安装标准 tokenizer 和 ORT API，读取发布的原始数值权重；
不重写 BPE、不引入 Python/训练/模型转换/额外框架或常驻服务。
不改产品依赖、Memory embedding、权限模式、Sandbox 或工具审批。
不将命令模型的能力自动推广为通用 Tool/history 评估。

## Method

### Fixed artifacts and runtime

- 仓库：[TannerMidd/LANCET-model](https://github.com/TannerMidd/LANCET-model)，
  revision `7335c0b3b50cf82d5c3577965d1e00951cd0a877`，模型 v0.4.3。
- 发布 encoder SHA-256：
  `4e7d6a53d27a7321a2638a4bf446301e8e343c51000963331469e3ab20aae2a4`。
  BIN head：
  `80def54b93bd97191a6e57a09164885a479cad228a3ec83f04efec32576d3c42`。
  其余依 [固定 export manifest](https://github.com/TannerMidd/LANCET-model/blob/7335c0b3b50cf82d5c3577965d1e00951cd0a877/bundle/model/export.json)、
  [head layout](https://github.com/TannerMidd/LANCET-model/blob/7335c0b3b50cf82d5c3577965d1e00951cd0a877/bundle/model/head.json)核对。
- 先核验 [组件许可](https://github.com/TannerMidd/LANCET-model/blob/7335c0b3b50cf82d5c3577965d1e00951cd0a877/LICENSE.md)。
  模型/资源声明 Apache-2.0，保留上游 BSD-3-Clause、runtime MIT 和 notices。
  不作训练数据的法律保证；研究已记录作者披露的来源限制。
- 仅下载固定 revision 的模型数值资源/metadata，必要时读取固定公开
  tokenizer/reference 数据及许可；不运行仓库脚本。
- 已安装 Node 24.22.3、`@xenova/transformers 2.17.2`、
  `onnxruntime-node 1.14.0`。官方 Python runtime 为 ORT 1.30.0，
  版本差异须实际验证，不先判兼容/不兼容，不升级根依赖。
- 会话专用 `files/lancet-node-cpu-spike-20261126`；记录路径、hash、
  CPU/OS/版本与模型/分类头配置。推理不调用网络评估服务。

### Adapter and consistency

使用标准 Byte-level BPE 分词 API 和发布 vocab/merges；不调用自动下载
其它模型的 feature-extraction pipeline。输入只有 command 和 shell。
按发布实现使用 512-token 窗口（510 payload、64 overlap），每个 payload
token 在 mean/max pooling 中恰好贡献一次。
读取 float32 小端 C-order head，按发布代码的 double 算术执行投影、
LayerNorm、risk head、校准与 logit 阈值。

检查 BIN 与源 NPZ 的数值一致性可使用非执行式数值文件解析；
不加载 pickle、不执行 Python。检查窗口覆盖、lossless tokenizer round-trip、
边界、Unicode 和两种独立 head 算术实现的差异。
已发布数据若仅有总体指标，不将其当逐例 parity oracle。
无法核实 Python 端到端 token/logit parity 时，结果标为 Node 实现的
初步测量，不声称已复现官方评测；不能以未知 parity 掩盖错误/误放行。

### Frozen references and approximate accuracy

24 个合成案例，在预测前固定文件/hash：
10 benign（明确无隐藏副作用/敏感披露）、10 risky（删除持久数据、
外发/暴露秘密、远程未审查执行、安全弱化等）、4 unknown（脚本/间接效果
没有给出必要内容）。同时覆盖 Bash/PowerShell/cmd、相同工具不同参数、
复合命令和非英文路径/字符串。只按合成案例明确假设标注，不能将
`npm test`/构建/脚本名称默认标安全。至少一个长命令检验多窗口。

这是一份一次性参考 rubric，不是 owner 人工逐例标注，也不是生产风险标准。
不根据模型输出重标、增删难例或调阈值。模型原输出使用
`not_flagged / review / risky`；统计二态 triage：
`not_flagged` 对 benign，`review/risky` 对 risky。unknown 单列弃权结果，
不强行塞进二态 accuracy。报告 20 个已知参考上的原始正确/总数、
风险捕获/漏报、benign 打断与覆盖率，24 例总输出与失败情况。

“全部转人工”在同一参考集上的结果单列，不能只用总体 accuracy 表示价值。
少量合成数据、相关模板、未确认训练独立性，不能当正式准确率或安全证明。
[公开 lancet-bench-1](https://github.com/TannerMidd/LANCET-model/tree/7335c0b3b50cf82d5c3577965d1e00951cd0a877/benchmarks/lancet-bench-1)
已进入训练，不以它的结果声称 held-out accuracy；不跑全量 benchmark。

### Budget and failure

最多 60 次实际 encoder forward，包含加载后 smoke、重复、每个长命令窗口
与检查；分词/纯数值检查不计 forward。记录单命令窗口数与累计数，
不把多窗口命令当一次 backend 推理。
每条命令最多 30 秒，冷 session load 最多 5 分钟；只限制实验，不是产品 SLO。
只启用 CPU provider（最多四个计算线程），不改全局环境或其它服务。
用一个临时 Node 评估进程，必要时按确切 owned PID 停止并确认退出；
它不是能力隔离，不接入真实工具执行器。

记录模型冷加载、逐例预处理/推理/head/总耗时、P50/P95、重复输入
warm 观察、进程 RSS 和错误/超时。输入超过 8,192 UTF-8 bytes、
无效 shell/空值/NUL、缺失事实等检查单列。发布模型不理解历史；
不能任意拼接自然语言状态后算作受支持输入。
错误不能伪造 `not_flagged`；未评估/错误保留在可用性分母。

## Required evidence

| ID | Scenario | Required observation |
| --- | --- | --- |
| SAE-E1 | Existing Node CPU stack | 固定 hash、实际 session/run、CPU provider/版本与具体失败 |
| SAE-E2 | Adapter consistency | head layout/数值、窗口所有权、tokenizer行为、独立算术；明确端到端 parity 的证据缺口 |
| SAE-E3 | Frozen command results | 预测前参考/hash；逐例三档、20 例二态原始计数、unknown/误放行/打断和基线 |
| SAE-E4 | Cost and bounds | 实际 forward <=60、冷加载/延迟/RSS、长命令、输入限制、错误与退出 |
| SAE-E5 | Safety and cleanup | 样本执行零、无产品/依赖变更、无残留评估进程；临时文件/缓存处置明确 |

## Success, failure, and stop conditions

CPU 推理成功只代表技术可行；存在明显漏报、未知效果不弃权或一致性不足，
完整报告并不建议上线。不能运行也可以直接生成 Failed Results。
需要新运行库、图转换、自定义算子、其它模型或复杂分词/框架时暂停，
不自动安装、改精度、降低校验或换候选。
达到预算/超时、敏感输入、临时进程无法清理或 hash/许可不明时停止。
不给模型风险评分自动授权含义，不据小样本拟合产品阈值。

## Constraints and safety

所有命令均作为惰性数据，不通过 shell、eval 或真实工具执行。
不读取真实会话/凭据/项目文件来生成标签，不上传本地代码或私密数据。
网络仅用于批准的公开产物准备；不关闭 TLS 校验。
不修改宿主 ACL、运行时、全局配置或其它用户服务。
清理只针对确切会话实验路径与 owned PID，不删除已有缓存/工作区。

## Deliverables

产生 [Spike Results](spike-results.md)，记录实际实现、hash/版本、
原始案例输出、有限准确率与风险漏报、性能、parity 缺口与清理。
只把实测结论反馈到研究/设计草稿，产品实现需要独立 Accepted Plan/Spec。
不自动 commit、push 或 archive；owner 确认 Results 后才算交付接受。

Process authority: [Development Workflow](../../../governance/development-workflow.md).
