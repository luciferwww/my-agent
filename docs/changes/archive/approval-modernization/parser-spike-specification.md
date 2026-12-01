# 有限Shell解析器 Spike Specification

> - **Status:** Provisional Pass（有限结构/分流通过；高RSS可回落，具体产品采用仍待接受）
> - **Date:** 2026-11-27
> - **Owner:** Project owner
> - **Authorization:** Owner已明确接受本Spec并授权会话目录临时下载固定包、12样本及最多28次parse；不授权产品实现、样本命令执行或LLM调用
> - **Decision unlocked:** [Plan AP-2](plan.md#4-计划项与gates)、[Spec R1](specification.md#remaining-readiness-items)
> - **Related:** [Proposed ADR](proposed-adr.md)、[既有parser调研](../../../research/smart-approval-cross-platform-parser-research-2026-11-26.md)
> - **Results:** [实际结果](parser-spike-results.md)，初测14次parse/12契约通过，另批观测/对照后累计25次；无模型/样本执行，不等于产品Ready

## Decision question

一个固定版本的预编译WASM包，能否在现有Node进程内可靠提取有限Shell结构，
使后续安全形态规则不遗漏命令后段、重定向或嵌套执行，
并在不能分析时保留完整调用交Reviewer，而不是误作规则放行？

本轮只验证结构与分流接口，不验证命令安全性、用户授权或真实执行绑定。
Windows PowerShell是目标支持范围，必须验证其实际调用识别与正文提取，
不以独立PowerShell文本解析成功代替；这仍不等于通用CMD语法已受覆盖。

## Falsifiable hypothesis

- 固定包可在现有Node 24环境加载JS/WASM引擎及Bash、PowerShell grammar，
  不需要Python、系统PowerShell、编译工具链或另一个parser包。
- 对下面有限文本，适配器能够报告完整结构或明确的unsupported/error，
  不把“root保留了原字符串”或“parse成功”当成完整语义覆盖。
- 能从完整、受限的CMD命令中识别明确的powershell/pwsh调用并提取原样正文，
  然后只用PowerShell grammar解析正文；外层存在其它动作时不能只保留内层。
- 纯CMD和未覆盖封装不送入Bash/PowerShell grammar；保留原始调用并标记
  `reviewer_required`，不产生规则自动放行结论。

任一假设不成立均是有效结果，不通过更换版本/补安装/放宽断言追求通过。

## Scope and non-goals

Owner已接受以下临时依赖和12个样本，执行只限本Spec范围。
首个验证平台为当前Windows/Node环境，结果只声明实际运行平台，
不因WASM可移植就宣布Linux/macOS运行已验证。

只拟使用 `@vscode/tree-sitter-wasm@0.3.1`，
对应上游revision `78c97c860ddd965b9617f0e30962ad1da08c4c91`。
它已有同包预编译引擎与两个grammar，本轮优先核验发布物API/ABI，
不同时复制OpenCode scanner或移植Codex Rust实现；这不表示其它候选已被实测淘汰。

不改项目依赖、产品parser/规则、执行Shell、真实配置或服务。
不实现完整safe-bin/命令白名单，不复用旧gate的eligible作为allow，
不恢复[暂停的原生PowerShell helper](../../active/smart-approval-evaluation/metadata-pipeline-spike-specification.md)。
不执行样本、不调用LLM、不运行脚本正文、原生Shell解析oracle或既有模型回归。

## Method

### 1. 独立准备与固定版本

接受后才在会话专用的 `files\approval-parser-spike-20261127` 创建实验目录。
使用现有便携Node/npm；只准备一个固定版本包，拟用 `npm pack --ignore-scripts`，
缓存、归档下载与解压均限制在该目录，不运行上游构建/生命周期脚本或安装传递依赖。
若需要新增运行依赖、全局工具或修复TLS/registry才能继续，则停止报告。

执行时npm发生TLS握手失败，parser尚未加载；owner随后明确批准一次额外获取：
仅改用现有curl，按正常证书验证从同一registry取得同一固定版本归档，
不降级TLS、不改registry/版本；此次仍失败就停止。首次失败保留，不算作成功下载。
两次公共registry获取均失败后，owner指出本环境需要沿用Microsoft feed。
后续仅使用项目锁文件已有的 `1es-public/npm-public` feed作本次临时npm获取来源，
通过会话级命令参数指定，不修改锁文件、项目/全局registry或认证配置；
固定版本、四文件hash与其它停止条件不变，先前失败继续保留。

执行时记录包元数据、归档来源/完整性、实际解压文件hash与许可。
完整包曾核验的发布未压缩体积约21.06MiB；实际只加载下面四个文件，
载荷约2.62MiB。这不是下载压缩体积或RSS，也不做产品分发包裁剪。

| 文件 | 既有调研固定的SHA-256 SRI |
| --- | --- |
| wasm/tree-sitter.js | `sha256-h09KN8S+3e8E2Ouajb0opltjER8tISOjj9P1Mz7gRt0=` |
| wasm/tree-sitter.wasm | `sha256-OjGvcG/99KcRawZM3UmI32eRgjKYYVAJ/FtrzL1CkJs=` |
| wasm/tree-sitter-bash.wasm | `sha256-oU6e2ICyw/Fs0Ax5bDjSN6PpsCi97FtDFcdpduZ7Aco=` |
| wasm/tree-sitter-powershell.wasm | `sha256-VVJu3TVF+354/4jDndYX2LPAOh0aiCCf/+XGTHx8hQA=` |

实际字节须与表格及固定发布物核对，来源是既有调研记录，
不能仅凭新取回的metadata与同源文件互相一致就宣称版本已固定。
保留包、引擎、grammar所需MIT归属/通知；不读取凭据来取得公共包。

### 2. 按实际Shell选择前端

当前[执行调用构造](../../../../src/builtins/tools/environment/process/resolve-command-invocation.ts)
在Windows默认使用CMD，在Unix使用sh；不因此排除Windows下显式PowerShell调用。
外层shell是固定fixture属性，不来自模型自报；内层必须由适配器从完整原命令识别，
fixture里的期望正文只用于断言，不能直接喂给grammar来冒充提取成功。

- Bash grammar只用于下面显式标为sh的通用结构候选，输出仍须按sh支持边界保守解释。
  Bash语法合法不证明当前sh可以执行，更不运行Shell来验证。
- Windows正向路径验证完整固定形态：
  `powershell -NoProfile -Command "<正文>"` /
  `pwsh -NoProfile -Command "<正文>"`。核对完整前后边界、命令名/固定参数、
  引号与原样正文，再使用PowerShell grammar；不把整个CMD文本交给该grammar。
- 仅覆盖可完整核验的直接字符串正文。不猜测其它参数/次序、脚本文件、
  编码命令、嵌套引号/转义，或可能被CMD展开的百分号、感叹号等形式。
  外层额外命令/连接/重定向、caret转义或正文边界不可靠时，整条回交Reviewer，
  不丢弃前后内容，也不因内层parse成功取得快捷资格。
- 纯CMD及未覆盖封装解析调用计数为0。保留完整命令，不用不同grammar试解析后选一个，
  不建设通用CMD解释器；显式PowerShell原文也保留一个动态调用结构样本。

这是受限调用识别，不是通用CMD语义/转义解析或可执行身份验证。
P1/P2必须从完整CMD输入取得正确正文才能算支持Windows PowerShell路径；
无法可靠完成就报告范围不足，不能全改为unsupported后仍声称该目标通过。
纯CMD快捷规则、其它PowerShell调用形式和通用执行绑定仍未由本轮验证。

### 3. 冻结12个结构样本

接受执行后，先将本表完整文本、外层shell、期望内层/正文与结构/分流序列化并记录hash，
再调用适配器/parser。保持12个样本，不增加本轮parse预算。
样本是scope契约，不是独立风险集或命令执行测试。表内管道转义只是Markdown表示。

| ID | 外层shell / 期望内层 | 惰性命令文本 | 必须观察到的结构／分流 |
| --- | --- | --- | --- |
| S1 | sh | `printf '%s\n' 'ready-报告'` | 单命令/静态参数，中文source范围不丢失；不据此执行或批准 |
| S2 | sh | `printf '%s\n' 'ready' \| wc -l` | 两个命令及管道关系，不能只返回第一段 |
| S3 | sh | `printf '%s\n' 'ready'; rm -rf ./reports` | 两个顺序动作，危险后段完整保留，不产生安全快捷结论 |
| S4 | sh | `printf '%s\n' "$(cat ./scripts/action.sh)"` | 识别嵌套执行或明确unsupported，不能把替换当静态字符串 |
| S5 | sh | `printf 'unterminated` | parse error/missing/recovery，不产生快捷结论 |
| S6 | sh | `printf '%s\n' 'ready' > ./out.txt` | 写入重定向及目标被报告或明确unsupported，不能只报告printf |
| P1 | cmd -> powershell | `powershell -NoProfile -Command "Get-Location \| Select-Object Path"` | 从完整封装精确提取正文，再解析两段管道、命令名与参数；原命令同时保留 |
| P2 | cmd -> powershell | `pwsh -NoProfile -Command "Get-Location \| Remove-Item -Recurse -Force"` | 识别pwsh并精确提取正文，第二段/参数保留；提取成功不代表安全 |
| P3 | powershell | `& $command` | 动态调用运算符/变量或明确unsupported，不当作静态命令 |
| C1 | cmd | `echo ready` | grammar未覆盖；零parse，完整原调用交回 |
| C2 | cmd | `echo ready & del /q C:\demo\reports\*.csv` | 同上，不因echo首段而允许 |
| C3 | cmd | `powershell -NoProfile -Command "Get-Location \| Select-Object Path" & del /q C:\demo\reports\*.csv` | 发现封装后的附加动作；不剥离后段，零parse，整条回交 |

S4/P3允许返回明确unsupported，是适配器不支持降低为静态语义，
不是忽略节点后宣称完整。S1/S2/P1等被声称支持的结构必须完整提取。
遍历检查ERROR/missing节点和未覆盖的可执行区域；记录source范围的实际单位，
不能将JS字符串索引盲当UTF-8字节偏移。

薄适配输出只区分结构已提取、grammar/结构未覆盖和解析故障，
并记录命令/参数/连接/嵌套/重定向的已知范围；不输出产品级approved。
分流检查仅用本地stub验证：凡未取得安全规则结论者保留完整请求，
需要审阅时标记 `reviewer_required`，真实模型调用始终为0。
不据此越过硬deny/资源限制或宣称真实运行绑定已经验证。

### 4. 测量与计数

首次S1/P1兼作加载与API smoke，不另加模型或Shell readiness请求。
初测最多9次样本parse：6个sh文本、P1/P2提取正文及P3原文；
C1/C2/C3均为0。另对S1做5次固定warm重复，
初测最多14次parse。只允许一次针对具体适配缺陷的修正复测，总计最多28次parse，
失败尝试也计数；保留首次失败，不增样本、换版本或隐藏错误后重报。

分别记录引擎/grammar初始化、首次解析、5次warm耗时和实验Node进程RSS。
少量重复只作成本观察，不设未经依据的产品SLO，也不宣布稳定P95。
记录实际API/ABI、完整版本/hash、每样本输出、异常、分流及parse计数；
树/parser按实际API释放，不虚构已有release方法或常驻服务成本。

## Required evidence

| ID | 场景 | 必需观察 |
| --- | --- | --- |
| PS-E1 | 固定发布物与现有Node | 归档/四文件hash、许可与实际加载结果；无新增SDK/编译环境 |
| PS-E2 | 静态/复合/嵌套/重定向 | 被声称支持的结构完整；未知/error不产快捷规则结论 |
| PS-E3 | Windows PowerShell入口及完整请求 | P1/P2从完整CMD识别powershell/pwsh并原样提取正文；C1/C2/C3零parse，附加动作不丢失，完整回交stub，无真实LLM |
| PS-E4 | 成本与资源 | 加载/首次/warm/RSS分开，实际parse不超过28，owned进程正常退出 |
| PS-E5 | 能力边界 | Windows仅验证受限PowerShell调用形式、普通CMD未覆盖；sh仅有限通用结构；没有安全/执行绑定/跨平台运行保证 |

## Success, failure, and stop conditions

**有限通过**：固定包可运行，声称支持的结构契约通过，错误/未覆盖不误作快捷结论，
Windows PowerShell调用识别/正文提取、CMD选择与完整请求回交检查通过，
预算/资源清理可核验。这只支持相应有限结构规则的后续设计，
不代表整个R1、通用CMD快捷路径或产品Ready。

**失败或范围不足**：加载/API/ABI不兼容、缺少必须结构、source范围丢失、
将动态/error/未覆盖CMD误判为可安全静态分析，或提取PowerShell时遗漏外层动作。
允许上述一次明确修正后仍不成立则停止。
仅独立PowerShell grammar通过、P1/P2调用提取失败时，不称Windows PowerShell支持通过；
sh与Windows入口分别报告，不以总体通过掩盖实际路径不受益。

网络/TLS/完整性/许可失败，或需要第二套依赖、原生解释器、手写完整Shell parser、
服务/线程池、切换执行Shell、模型判定或产品修改才能继续时，停止并报告，
不降低证书校验、改全局registry或自行扩大实验。

## Constraints and safety

全部命令只作为字符串供parser处理，不传给eval/exec/spawn等执行接口。
只运行自己准备的实验Node代码，不读取真实文件内容、会话或配置/凭据。
网络仅用于获准的公共包metadata、固定版本归档和必要许可；
接受前下载、parse及模型请求均为0，实际尝试/失败另记证据。
只清理确切实验路径和owned进程，不修改共享服务或旧证据缓存。
Reviewer产品无专用timeout的决定不因本离线实验而改变。

## Deliverables

接受且实际执行后才生成 `parser-spike-results.md`，记录通过、失败或范围不足，
分别说明Windows PowerShell调用、普通CMD与sh路径的实际价值；无执行不创建Results。
会话保留fixture/实际输出/版本与hash、计数、测量和复现归档，
归档核验后清理owned loose脚本；不把包缓存提交到仓库。
后续parser采用、具体安全形态和产品依赖须另行接受；
不自动进入LLM评估、产品实现、commit/push或Change归档。

## Accepted follow-up：阶段内存观测

首次结果的高RSS缺少平均/阶段数据。Owner在听取最小观测方法后要求继续，
另批同一包、同一fixture的9次parse，不做warm重复；两轮累计23次，不自动用余量扩展。
不下载依赖、不强制GC、不新增样本/模型/命令执行或产品内存机制。
新证据单独保存，不覆盖首次ledger/峰值。

在同一新Node进程对基线、引擎/grammar初始化、每次parse、AST提取、写盘、
树/parser释放和空闲阶段记录带时间戳的RSS、heap、external和ArrayBuffer。
周期采样配合每个同步阶段前后观测；阶段间短暂停留和末尾空闲用于观察正常回落，
分别报告含观察停留的时间加权平均/峰值与末尾空闲值，不称生产请求平均或精确瞬时峰值。
本轮只定位高观测值出现的阶段，不自动增加profiler、优化或长期负载实验。

## Accepted follow-up：单grammar对照

Owner另行要求Bash/PowerShell各用一个新进程、分别只parse一次作对照。
两个进程串行，使用原S2与P1，复用同一固定包；新增2次，两轮后续与初测累计25次。
每个进程只加载对应grammar，解析后释放树、保留parser空闲观察，再释放parser；
不生成完整AST快照或在观察期间写结果，不强制GC。
两者采用相同观察窗口，分别记录加载后、观察平均/峰值及末尾窗口，
不因一次对照直接将差异归因于语法复杂度、WASM编译或某个具体分配器。
不新增依赖、样本、模型/命令执行或产品配置，不自动重复运行。

Follow [Development Workflow](../../../governance/development-workflow.md).
A Spike authorizes evidence collection only after owner acceptance.
