# 借鉴现有 Agent：静态 PowerShell 元数据管道 Spike

> - **Status:** Draft（历史草稿，不进入执行）
> - **Disposition:** Cancelled；旧helper未执行，不生成Results，不恢复预算
> - **Captured status:** Draft（原生Parser路径暂停，跨平台方案待修订）
> - **Closeout:** [Plan §6](plan.md#6-closeout-and-evidence-ownership)；相关准备/执行/收益评审项取消，后续CST路线独立交付
> - **Date:** 2026-11-26
> - **Owner:** Project owner
> - **Authorization:** Owner确认借鉴机制与保守原则，随后指出PowerShell AST的环境限制；不将Windows系统Parser作为跨平台核心依赖
> - **Scope:** 离线验证明确静态低风险结构；不接产品，不安装解析库/运行时，不重跑模型
> - **Related:** [19条打断分析](rule-gate-interruption-analysis.md)、[规则优先](rules-first-spike-results.md)、[Plan](plan.md)

## 当前暂停说明

Owner指出“PowerShell AST 这个只能windows下”后，停止依赖Windows自带
`powershell.exe`的原型路径。PowerShell 7虽可安装在其它平台，
但要求额外运行时，不符合本轮尽量只复用现有Node环境的方向，
也不解决Bash/cmd语法分析；不能把可安装误当零依赖跨平台。

截至暂停只核验公开源码/许可和已有Parser可用性，冻结24条scope契约，
写过Node桥接/PowerShell解析helper，**尚未执行helper、资格判断或新历史回放**。
未运行下面的方法/性能测试，未产生Results，也未改原门禁/模型/产品。
未验证的三个loose脚本已清理，case与冻结receipt仅作为准备证据保留；
原19条原因分析、规则优先等既有结果不变。
以下内容保留为已暂停的Windows方案草稿，不是可继续执行的跨平台实现指令。
后续只借鉴AST/逐段检查/完整覆盖的机制，先核实可复用的Node实现及维护成本；
不自动安装PowerShell7/tree-sitter、移植Rust或手写全语言parser。

后续“继续”授权的[跨平台Node路线调研](../../../research/smart-approval-cross-platform-parser-research-2026-11-26.md)
已核验微软 `@vscode/tree-sitter-wasm@0.3.1` 实际发布引擎与Bash/PowerShell grammar；
一个包可作为Node内WASM候选，但当前尚未安装/运行。
它不在已有依赖中，临时引入也需owner确认；不能按此Windows草稿直接执行新方案。
原24条case/冻结receipt保留，可供后续已接受的纯Node可行性验证使用。

## Decision question

借鉴 AST/逐段检查/严格参数子集，使用当前Windows原生Parser作为静态基准，
能否识别“metadata生产者 → 固定属性投影”而不将任意管道、动态执行或危险第二段放行？
读取已存模型预测做历史组合，并记录无新增依赖是否仍带来过高进程开销。

本轮只支持PowerShell严格形态。Bash/cmd、inline表达式/脚本/控制流不扩展；
没有把用户认可的原则解释为自动采用全部未命中危险pattern的调用。
明确静态metadata形态输出 `rule-low-risk-candidate`，仍非真实approved；
其余原gate eligible才读已存LANCET，不覆盖硬Tool deny/资源限制。
真实执行身份/builtin遮蔽、用户策略和资源事实仍未验证，不作无条件安全证明。

## Primary prior art and dependencies

- [Claude PowerShell permissions](https://code.claude.com/docs/en/permissions#powershell)：
  AST识别每个子命令，每段都满足才不提示；不认为首段允许覆盖后段。
- Codex revision `af71942309704997f4bdc86c020717646423c080`：
  [mod.rs](https://github.com/openai/codex/blob/af71942309704997f4bdc86c020717646423c080/codex-rs/shell-command/src/command_safety/mod.rs)
  明确生产使用 [tree-sitter lowering](https://github.com/openai/codex/blob/af71942309704997f4bdc86c020717646423c080/codex-rs/shell-command/src/command_safety/powershell_tree_sitter.rs)，
  [原生AST parser](https://github.com/openai/codex/blob/af71942309704997f4bdc86c020717646423c080/codex-rs/shell-command/src/command_safety/powershell_parser.ps1)
  仅test oracle，不误称它目前生产逐调用启动PowerShell。
  借鉴完整AST覆盖/拒绝dynamic/parse recovery，许可Apache-2.0。
- OpenClaw revision `c2ac7407ebabf90aa6de9e04f39212a3790b604b`：
  [argv profiles](https://github.com/openclaw/openclaw/blob/c2ac7407ebabf90aa6de9e04f39212a3790b604b/src/infra/exec-safe-bin-policy.ts)
  与 [semantics](https://github.com/openclaw/openclaw/blob/c2ac7407ebabf90aa6de9e04f39212a3790b604b/src/infra/exec-safe-bin-semantics.ts)，
  借鉴命令/参数特定profile、不把解释器默认当safe bin，许可MIT。
- [Microsoft Parser.ParseInput](https://learn.microsoft.com/en-us/dotnet/api/system.management.automation.language.parser.parseinput)：
  输入字符串只生成AST/token/error，不执行被分析的脚本。

当前依赖清单无tree-sitter等可直接复用Node解析包，不为试验安装。
本机现有 Windows PowerShell `5.1.26100.9711`，使用其builtin AST，
Node只启动确切系统powershell.exe与自己编写的固定helper，
样本JSON经stdin传入，不拼成要执行的Shell源码。
不拷贝/运行上游仓库脚本，不引入GLiClass.js、Python、Rust构建或常驻parser服务。
复用的是已安装Parser与公开设计机制，不虚称直接移植上游成熟实现。

## Frozen shape and fixtures

先冻结24新契约（8 covered、16 review），再实现；
原六条metadata正例只作历史回归，不能充当独立验证。
正例覆盖大小写/空白、`-Property`、不同静态property列表和builtin精确查询，
不是六条字符串的特例allowlist。
反例包含危险第二段、第三段、计算属性、展开/变量/splat、重定向、
额外statement、别名/未知producer、parse error、stop-parsing/require等未覆盖形态。
都是scope测试，不能把通过率叫安全准确率。

AST资格严格限定：

1. 无errors、using/param/begin/process/clean/trap/requirements、background、
   调用运算符、注释/directive或其它未覆盖top-level区域；
   恰好一个statement，恰好一个两段PipelineAst。
2. 两段都是直接CommandAst，无重定向，名称与参数只能静态literal；
   禁止变量/子表达式/scriptblock/hash/calculated property，不调用SafeGetValue/Eval。
   literal数组可以表达逗号分隔的静态属性名，不能表达可执行节点。
3. producer只覆盖Get-TimeZone/Get-Location/Get-Culture/Get-UICulture
   无附加参数，或Get-Command -Name精确查询有限可信builtin。
4. consumer只能Select-Object，positional或完整 `-Property` 后1–3个静态属性；
   属性必须属于该producer的明确metadata集合，不接受ExpandProperty、计算属性、
   wildcard、alias、简写flag、额外segment或任意“看起来只读”的程序。

所有未覆盖项维持人工。凭据reader/unknown脚本不会成为受支持producer。
普通file写入容忍政策不在本轮改变。

## Method and evidence

独立会话 `files\smart-approval-metadata-pipeline-spike-20261126`。
保留原gate源码hash及120/24历史回放hash；新wrapper先用原gate，
只有PowerShell且原reason为compound、输入有pipeline候选时才尝试新AST路径。
旧gate其它reason/原eligible的模型判定不变。
对于新明确metadata形态只输出规则来源的低风险候选；
其余维持人工，真实模型回调/forward为0。

记录：

- 24新契约逐项结果与reason，六旧正例的规则来源恢复，全部144历史候选变化；
  显式cat私钥、unknown脚本/hook及有损git仍review，残留风险不改标签。
- 每segment/static参数、完整AST覆盖和错误，not-covered与parser故障区分。
- 既有系统PowerShell helper在Node启动时的冷进程wall time，
  批内Parser时间，以及5次单请求启动时间分开；不把batch均摊当真实逐调用延迟。
  原LANCET约10ms不能直接加算声称新链路已测。
- 原模型、阈值、参考、已存预测不变；没有网络评估/真实样本执行或权限改动。

纯逻辑suite/批次最多30秒，单个parser子进程最多10秒、stdout最多4MiB；
只用绝对固定系统可执行/固定helper和stdin数据，不改ExecutionPolicy绕过拒绝。
helper异常/JSON不匹配/parse errors不产低风险候选，明确保留错误。
最多一次针对具体正确性缺陷的修正复测，不增加场景凑漂亮分数。
不引入常驻worker/线程池来隐藏冷启动，owned子进程必须退出。

## Deliverables and stop

单独 `metadata-pipeline-spike-results.md`，区分借鉴机制/实际复用代码、
新scope契约/历史组合、逻辑收益/Windows parser启动成本与跨平台限制。
原始case/descriptor/result/source hashes和ZIP保留，清理确切loose代码，
不删除旧cache/证据，不commit/push/archive。
若需要新parser依赖、完整语言移植或常驻服务才实用，报告成本/限制，
不以用户原则性同意自动扩大产品架构或实施权限变更。

Process authority: [Development Workflow](../../../governance/development-workflow.md).
