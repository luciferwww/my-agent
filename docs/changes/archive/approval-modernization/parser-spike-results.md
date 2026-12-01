# 有限Shell解析器结果：结构可用，内存成本仍需判断

> - **Status:** Provisional Pass（仅有限结构/分流；不等于产品Ready）
> - **Executed:** 2026-11-27
> - **Owner:** Project owner；结果待评审
> - **Scope:** [Accepted Spike及追加内存观测](parser-spike-specification.md)、[Plan AP-2](plan.md#4-计划项与gates)
> - **Authority:** Evidence only

## 1. 先看结论

**固定包在现有Windows/Node环境实际可运行，12个结构契约全部通过。**
能区分完整命令、管道、顺序后段、动态执行、语法错误和重定向；
Windows的两个固定powershell/pwsh调用能从完整CMD输入精确提取正文再解析，
附加外层删除动作不会被内层成功解析掩盖。

**首次实验进程观测RSS峰值1518.16MiB，约1.48GiB，不能直接当成常驻内存。**
另外一个仅加载相同Node标准库的新进程为37.06MiB。
首次没有阶段平均数据，不能把两进程差值当成WASM必需常驻量或宣布根因。
Owner另批的[阶段内存观测](#7-追加阶段内存观测)得到：新进程峰值2077.93MiB，
全程时间加权平均367.09MiB，末尾1秒平均64.18MiB。
**短时高峰后确实回落，不是持续占用1.48GiB。** 新平均包含诊断观察停留，
不是生产请求平均；峰值成因与长期/并发成本仍未由本轮证明。

随后[单grammar对照](#8-追加单grammar对照)在PowerShell单独运行中复现高峰后回落，
Bash单独运行未复现。Owner已表示可接受能回落的短时峰值，
不再仅因根因未明阻塞后续设计；这仍不等于批准产品依赖或实现。
具体安全形态、普通CMD支持和接口验收仍需收敛，不自行增加内存优化实验。

两轮模型请求0、样本命令执行0、真实自动批准0。
5个structured只表示结构被提取，其中包含删除命令，不表示5个安全。

## 2. 来源与准备记录

固定 `@vscode/tree-sitter-wasm@0.3.1`，使用现有便携Node 24.22.3；
无runtime dependencies，没有安装devDependencies或执行上游生命周期/构建脚本。

| 阶段 | 结果 |
| --- | --- |
| 原公共npm registry，npm pack | TLS握手失败，未加载parser |
| Owner另批的同源curl尝试 | Schannel握手失败，未加载parser，按约暂停 |
| Owner指出本环境使用Microsoft feed | 从项目锁文件提取现有1es-public/npm-public源，仅本次命令指定registry |
| 同一固定包经该feed获取 | 成功，归档2,053,205 bytes，版本和SHA-512 integrity匹配 |
| 四个实际运行文件 | SHA-256逐项匹配实验前固定的四个SRI |

没有修改项目/全局`.npmrc`、registry、锁文件、依赖或认证配置，也没有降低TLS校验。
读取锁文件只投影源地址；临时npm使用实验目录内无认证的配置。
先前失败不是parser失败，也没有隐藏成一次成功的下载。
前两次PowerShell原生错误中断了stderr文件捕获，两个stderr文件为空；
失败来自实际工具输出，npm debug日志另留在实验目录，
包receipt明确保留已观测错误，不把空stderr当成功或完整错误日志。

包完整发布未压缩体积22,082,102 bytes，实际加载的引擎/两个grammar四文件共
2,745,335 bytes；这些不是RSS。包MIT许可及上游引擎、Bash/PowerShell grammar
MIT归属/通知已保留，没有运行README中的构建命令。
新增包只在会话实验目录，不进入产品安装。

## 3. 方法与逐例结果

12个完整文本及预期先与Accepted Spec逐项对齐，再冻结fixture/hash。
选择器只接收外层shell与原始命令，不读取expected正文来代替实际提取。
P1/P2只认完整固定形态与固定参数；不支持额外参数/次序、嵌套引号/转义、
CMD展开、编码正文、脚本文件或可执行身份验证，不是通用CMD解析器。

实际先记录完整CST节点/匿名操作符/source范围，再离线做有限结构提取与契约核对；
离线分析不重新调用parser。旧gate、模型和阈值均未恢复。
含ERROR/missing/recovery、动态节点、未覆盖节点或重定向的输入不产生静态快捷结论。
所有样本都由本地stub验证完整请求回交，stub共12次，不是真实LLM。

| ID | 观察到的结构／分流 | parse次数 | parse耗时ms |
| --- | --- | ---: | ---: |
| S1 | 静态printf，中文文本及source范围保留 | 1 | 7.3949 |
| S2 | printf与wc两个命令、一个管道 | 1 | 0.2470 |
| S3 | printf后接rm，分号与-rf参数完整保留 | 1 | 0.2806 |
| S4 | 解析成功，但含command_substitution，明确动态unsupported | 1 | 0.1972 |
| S5 | 检出ERROR/recovery，parse_error | 1 | 0.9486 |
| S6 | 检出file_redirect，包含目标，明确重定向unsupported | 1 | 0.1110 |
| P1 | 识别powershell封装，正文为Get-Location与Select-Object管道 | 1 | 7.6712 |
| P2 | 识别pwsh封装，正文的Remove-Item、-Recurse、-Force保留 | 1 | 0.1565 |
| P3 | 检出动态调用运算符/变量，明确unsupported | 1 | 0.1476 |
| C1 | 纯CMD未覆盖，保留完整调用 | 0 | — |
| C2 | CMD带附加删除动作，保留完整调用 | 0 | — |
| C3 | PowerShell封装后还有CMD删除动作，拒绝只取内层，整条回交 | 0 | — |

统计：5 structured、6 unsupported、1 parse_error，全部符合预先声明的结构契约。
其中3个CMD反例为0次parse；9次样本parse之外，S1重复5次，总计**14/28次尝试**，
没有修正复测，不为用完额度增加样本或性能请求。
S4/S6/P3的unsupported是薄适配器不将已识别复杂结构降为静态命令，
不是说底层grammar不能识别这些语法，更不是永久人工审批政策。

已核对：

- P1/P2提取正文与fixture预期逐字符一致，并映射回原命令中的准确范围；
- 所有已解析节点的text均与JS字符串切片和原始命令偏移一致，
  叶节点间没有未解释的非空白区域；这不仅是root保留原字符串；
- S1包含中文，UTF-8字节长度与JS字符串长度不同，未把索引盲当字节偏移；
- S3/P2危险后段完整存在，C3外层附加动作没有丢弃；
- 14棵树及2个parser调用实际API释放，实验进程正常退出。

## 4. 性能与能力边界

| 测量 | 实测 |
| --- | ---: |
| require JS | 8.3370ms |
| 引擎初始化 | 11.8283ms |
| Bash grammar加载与parser建立 | 7.7382ms |
| PowerShell grammar加载与parser建立 | 4.5046ms |
| 首次Bash / PowerShell parse | 7.3949 / 7.6712ms |
| 同一S1额外5次warm P50 / 最大值 | 0.1392 / 0.1539ms |
| 实验进程观测RSS峰值 | **1518.16MiB** |
| 独立Node标准库基线进程RSS | 37.06MiB |

parse计时只包围实际parse调用，不含后续AST快照、JSON写盘和离线分析；
加载与首次解析分开。warm仅5次，按nearest-rank计算P50，不作稳定尾延迟或产品SLO。
包大小小、parse快，不等于运行内存已经可接受。
RSS是进程观测值，不是WASM权重、虚拟地址空间或产品长期常驻内存。
首次没有阶段归因依据；后续另批的阶段/单进程对照见§7/§8，
不自动扩展其它调优或新进程验证矩阵。
Node-only基线没有加载parser或新增parse，不能替代相同进程分阶段内存数据。

实际grammar ABI：Bash 15、PowerShell 14，setLanguage和实际parse均成功。
该JS发布物未通过顶层导出提供声明中的最大/最小ABI常量，本轮记录unknown，
不猜版本范围，也不将cgmanifest的版本文字当实际ABI运行证明。

覆盖仅为当前Windows上运行WASM的有限fixture：

- sh文本仅验证所列通用结构，未在Linux/macOS或实际sh运行；
- Windows PowerShell仅两个固定CMD封装形式，未覆盖任意PowerShell argv/引用/编码；
- 普通CMD仍无grammar，不因echo等看似简单就偷换语义；
- 未建立可执行文件、可变脚本内容、文件系统竞态或用户授权的完整运行绑定；
- 未实现任何生产安全形态allow规则，也没有规则＋LLM真实链路的安全/延迟结果。

## 5. 决策影响

| 问题 | 本轮能回答什么 |
| --- | --- |
| 现有Node能否加载固定预编译包？ | 能，四个固定文件hash匹配，无额外runtime |
| 是否能避免只看安全前段？ | 所列管道、顺序与外层附加动作契约通过；不是任意Shell保证 |
| Windows是否只能保留CMD未知？ | 不必；固定powershell/pwsh封装可以精确识别并分析正文 |
| 是否可以直接接入产品依赖？ | 仍需正式设计接受；可回落短峰的成本取舍见§8，普通CMD/产品安全形态尚未验证 |
| 是否应该为此改变执行Shell或造通用CMD parser？ | 本轮不支持这些范围扩展 |

此结果支持保留结构/规则＋Reviewer的分工，不要求替换既定审批设计。
具体包的采用与内存复核如需继续，应先确认最小后续范围；
首次未用的14次parse预算不自动变成其它实验许可；
本次后续9次来自owner另外明确要求，见§7，不是自行用完余量。

## 6. 证据与清理

会话 `files\approval-parser-spike-20261127` 保存：

- `fixture.json` / `fixture-receipt.json`：原12例、预期、冻结时间/hash；
- `package-receipt.json` / `feed-pack.json`：固定包版本、归档/文件hash、来源与两次先前失败；
- `parse-ledger.json`：全部14次parse、完整CST快照/source范围/耗时/释放计数；
- `result.json`：有限结构提取、12次契约核对与完整请求stub记录；
- `node-baseline.json`：无parser的新Node进程基线；
- 原始固定版本tgz、实际运行四文件及许可证；
- `reproduction.zip`：实验/分析/验证源码、fixture、receipt、原始结果和许可；
  共24条目，含固定归档与实际运行文件供离线复核，不包含真实用户配置、凭据或产品部署物。
  其中两份npm配置为空认证的实验桩，不是复制用户配置。

| Evidence | SHA-256 |
| --- | --- |
| Fixture | `79d7ad48d00e26056f0f0363e3612e1ff4e3a3e1e4cf580346c1062b751e91e7` |
| Downloaded archive | `985684b2cfbe5e8f90499a9f36e37519887c7d4e2697d0457d0f1e923ce5184c` |
| Parse harness | `b7f31bf9965161b3552af6e893e2c19831d3141b5dbe9a9e5926ca641fa7dc33` |
| Raw parse ledger | `04716d3525bc448ecd31b5b6af366dcef1847db42f8b6384658a28fb0b6f8add` |
| Reproduction archive（2,337,389 bytes） | `a2804b4367bb2d70c0c19d4bb86fa6ff82bd26c3b92b0a06b73fd3e34659d751` |

验证与复现包逐条目校验后，只清理自己的3份loose脚本；
原始数据、包与必要许可保留。未修改全局registry/项目依赖、业务代码/配置/执行Shell，
未执行样本、调用LLM、停止共享服务、提交或归档Change。
本结果供owner评审，不自动关闭整个R1或宣布产品Ready。

## 7. 追加阶段内存观测

Owner在获知首次只有峰值后，批准同包/同fixture的最小阶段观测。
新Node进程做9次parse、无warm重复，两轮累计23次。
原始fixture、旧ledger和首次复现包未覆盖；新CST与首次逐例相同，
C1/C2/C3仍不调用parser。没有强制GC、下载依赖、模型请求或样本执行。

保存580个带单调时间戳的观测点，覆盖45个阶段：
Node基线、require/init、两个grammar加载/元数据、9组parse/提取/写盘/树释放、
parser释放和末尾空闲。目标采样间隔10ms，实际按时间戳计算，
同步阶段前后另采样，不能声称捕获了所有操作内部瞬时峰值。
每阶段操作后观察100ms，基线观察250ms，末尾空闲2000ms；
这些是诊断观察窗口，不是给产品新增timeout。

### 平均、峰值和回落

平均值按相邻观测点的时间差作分段常值加权，而非对不等间隔样本简单取均值。

| 指标 | RSS MiB |
| --- | ---: |
| 同一进程Node基线阶段平均 | 39.78 |
| 两种grammar加载后 | 50.46 |
| 本次诊断全程平均，含人为阶段观察停留 | **367.09** |
| 本次观测峰值 | **2077.93** |
| 末尾1秒平均 | **64.18** |
| 末尾1秒最小 / 最大 | 64.10 / 64.34 |

按观测间隔估算，超过1GiB的累计时间约1.052s；这是采样下的近似，不是精确持续时间。
末尾1秒已回落到约64MiB，不需要强制GC才回落。
不能把末尾短窗口命名为已验证长期稳态，也不能用含停留的全程平均代表生产请求平均。
首次1.48GiB与本次2.03GiB是不同运行的峰值，原测量不替换，也不挑较小值报。

### 能定位到什么

- 引擎和两个grammar加载完成时只有约50MiB，峰值不是加载后立即持续维持的状态。
- 一次Bash解析后、以及首次PowerShell解析后的观察停留期间，RSS有明显延迟增长；
  一些提取/写盘/释放阶段本身操作很短，RSS仍继续变化。
- 全程JS heapUsed时间加权平均约7.33MiB，external约34.29MiB；
  高RSS没有同步表现为这些字段同量增长。ArrayBuffer包含在相关外部内存统计中，
  不把这些字段相加作为总RSS。
- 高峰也出现在parser释放后，随后空闲期间自然回落。
  阶段名称只是时间位置，不足以将增长归因于某个同步操作，
  也没有采集足够证据确认是WASM/JIT、其它原生临时开销或何种回收机制。

**本阶段确认“不是持续1.48GiB”；随后owner接受可回落短峰的成本取舍，见§8。**
不据本轮诊断时序重新比较parse速度，不自动增加GC参数、JIT开关、
profiler或负载矩阵，也不因为末尾低位就关闭峰值成本问题。

### 新证据

会话 `files\approval-parser-memory-20261127` 保存：
`memory-trace.json`、`ast-records.json`、`summary.json`和原fixture/package receipt，
包含原始时间序列、每个阶段前后值和加权统计。
新复现包共9条目、38,782 bytes，保留本轮3份脚本及数据；
逐项校验后只清理自己的loose脚本。复现配合首次保留的固定包，首次归档hash未改变。
固定WASM包继续复用首次已验证的本地副本，没有新的下载或配置变更。

| Evidence | SHA-256 |
| --- | --- |
| Timestamped memory trace | `b4b49b7749b7860371045b9851e00c1d50624cbe893aafff45445918391db3b7` |
| Memory harness | `6274658ccd77041ab27544d3a014fe24ffcb1bd2a29cb895cd7ed18e274328da` |
| Unchanged first parse ledger | `04716d3525bc448ecd31b5b6af366dcef1847db42f8b6384658a28fb0b6f8add` |
| Memory reproduction archive | `427519f94d272ff4cf0e0da3aa321973223724fbc57aa3fd9fe97f2a381c69dd` |

## 8. 追加单grammar对照

Owner另行要求Bash/PowerShell各用一个新进程、各parse一次。
两个Node进程串行，分别使用原S2与P1，固定引擎/对应grammar的hash不变。
PowerShell正文仍从原始CMD封装提取，没有启动powershell/pwsh进程。
新增2次parse，两轮追加与初测累计25次，未自动消耗剩余额度。

本轮去掉完整AST快照和观察期写盘，均不强制GC。
parse后立即释放树，**保留parser观察3000ms**，再释放parser并观察500ms；
目标采样间隔10ms，仍以实际时间戳作分段常值加权。
两个进程PID不同，分别只加载一种grammar，不将先后两个独立进程的内存相加。

| 指标，单位MiB | Bash，S2 | PowerShell，P1 |
| --- | ---: | ---: |
| grammar加载后RSS | 47.82 | 46.57 |
| 诊断全程平均RSS，含观察窗口 | 47.92 | 437.68 |
| 观测RSS峰值 | **48.50** | **2069.35** |
| parser保留观察期平均RSS | 48.48 | 547.31 |
| parser保留观察期末尾1秒平均RSS | **48.48** | **56.13** |
| parser释放后末次RSS | 48.50 | 58.96 |

Bash保存274个观测点，PowerShell272个。
PowerShell末尾1秒已在parser释放前回落；不是只有删掉parser或强制GC才回落。
全程/观察期平均由本次窗口决定，不是生产每次请求的平均占用，
也不能仅凭3秒窗口宣布长期稳态或任意输入的内存保证。

### 可以收窄的结论

- 本次单独PowerShell grammar路径能复现约2GiB短时峰值，
  不需要混用两种grammar、遍历完整AST或反复写结果才能出现。
- Bash-only的这一条简单管道没有复现大峰值；不能扩展为Bash所有输入都不会出现。
- 首次混合进程已提前加载两个grammar；当时“S2之后增长”只是发生时间，
  不能据此将那一波归因于Bash。独立进程对照比阶段名称提供更明确的区分。
- 仍不能区分PowerShell grammar加载后的异步活动、首次parse后的编译/优化
  或其它原生机制，也不是操作系统PowerShell解释器的资源基准。
- 两个样本都是简单管道，但文本不同，且每种只运行一个新进程；
  这是最小定位，不是语言整体性能排名或重复性统计。

按owner已接受“能回落的短时峰值可以接受”的取舍，不再为归因另开调优框架。
保留约2GiB瞬峰记录和有限输入边界，继续产品设计前仍需安全规则/接口验收，
不把成本接受当成已批准产品实现。

### 新证据

会话 `files\approval-parser-single-language-20261127` 保存：
`bash-trace.json`、`powershell-trace.json`、`summary.json`、原fixture/package receipt、
验证记录及本轮复现包。原始两轮数据不覆盖，无新增下载/依赖/真实命令或模型调用。
归档核验后只清理自己的两份loose脚本。

| Evidence | SHA-256 |
| --- | --- |
| Bash-only trace | `22f12863822f45492d101eac4dd3153490840c7221a382f1bb74d87c8d55d2e8` |
| PowerShell-only trace | `9d7de7de1ea77b6b5fdb591499e0e227b48d5e2f760f9794f7dbdd90680a9d4a` |

Process authority: [Development Workflow](../../../governance/development-workflow.md).
