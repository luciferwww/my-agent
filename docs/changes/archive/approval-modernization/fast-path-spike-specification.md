# 三类安全快捷形态：离线规则验证Spec

> - **Status:** Provisional Pass（18个有限契约首次通过，结果待评审）
> - **Date:** 2026-11-27
> - **Owner:** Project owner
> - **Authorization:** Owner已明确接受本Spec并授权18个契约、初测最多16次/总计最多32次parse及临时会话匹配代码；不授权产品实现、模型或样本命令执行
> - **Decision unlocked:** [设计Spec R1](specification.md#remaining-readiness-items)、[Plan](plan.md)
> - **Basis:** [已完成的parser结构/内存证据](parser-spike-results.md)、[分层审批Proposed ADR](proposed-adr.md)
> - **Results:** [实际结果](fast-path-spike-results.md)，16次parse、9快捷/9完整回交；无真实LLM/命令执行，不等于产品采用

## Decision question

能否用少量结构/参数明确的规则，让固定输出、精确版本查询和简单元数据操作
获得免模型的快捷候选，同时将其它完整调用交Reviewer，而不是程序名一匹配就放行？

本轮只验证匹配与分流，不测试真实执行、用户审批或模型质量，
也不把fixture通过率叫风险识别准确率。

## Falsifiable hypothesis

- 下表9个覆盖内形态产生规则快捷候选，Reviewer stub调用0次。
- 另9个形态没有快捷结论，原始完整调用原样交Reviewer stub恰好1次；
  其中包含可能本来安全但规则未覆盖的调用，不统一标成危险。
- 全量结构、具体参数和组合参与匹配，安全前段、版本标志或字符串中的路径名
  不能掩盖后段动作，也不能凭关键字把普通字面量输出误当读文件。

## Scope and non-goals

首轮限下面三类，不扩为完整命令白名单、通用参数/路径权限引擎，
不新增用户配置、动态资源申请、模型、summary、timeout或产品规则入口。
保留执行前工具deny、模式、取消和资源控制的设计；本函数验证不能代替这些集成检查。

复用会话中已验证的 `@vscode/tree-sitter-wasm@0.3.1` 与原样本处理方式，
实际四文件hash仍按原package receipt核对，不下载新包或安装依赖。
标准可信程序/内置命令环境是本轮明确假设，不由命令文本自报；
不验证或建设通用二进制完整性、脚本snapshot或防恶意宿主机制。
产品使用这些规则时必须保留已接受的信任边界，不能以本实验证明真实主机程序可信。

## Method

### 1. 匹配边界

| 家族 | 允许的有限形态 | 不覆盖而交Reviewer |
| --- | --- | --- |
| 固定输出 | sh的printf，固定格式`'%s\n'`及静态单引号字面量；PowerShell的Write-Output及静态单引号字面量；无额外参数/动作 | 动态展开、表达式、其它格式/选项、重定向或附加命令；不按字面量里出现敏感路径就判为文件访问 |
| 精确版本 | 已知可信git/node的完整`--version`形式，无其它参数 | 其它程序、额外选项、loader/script、别名/包装或未支持的调用形态；不以任意`--version`为安全证明 |
| 元数据/固定投影 | 无参数pwd；无参数Get-Location/Get-Culture/Get-UICulture/Get-TimeZone，可独立使用，或接一段Select-Object取对应单个属性 | 危险第二段、其它生产者/参数/属性、通配符、计算属性、脚本块或其它组合 |

固定属性对应关系为Get-Location→Path、Get-Culture/Get-UICulture→Name、
Get-TimeZone→Id。Select-Object只接受该属性的直接位置参数或完整`-Property`，
不支持简写、其它flag、ExpandProperty或计算属性。
sh名称/参数按其语义处理；PowerShell cmdlet名称、参数名和属性名大小写不敏感，
原生程序的版本标志保持精确匹配，不因运行在PowerShell中就改写大小写。
原始命令/字面量内容始终保留，不把规范化后的文本作为新执行请求。

快捷组合只覆盖单命令，以及上述一条元数据生产者→固定属性投影管道。
本轮不因为多个子命令分别看似安全就自动允许任意`;`/`&&`/`||`等组合。
节点、参数、包装或组合未覆盖就交Reviewer，不扩规则来保证每个普通动作都直放。
调用级env非空时，本轮先不走快捷，不另建环境变量安全分类表；
这是快捷覆盖边界，不是拒绝执行或永久人工政策。

### 2. 环境与完整输入

在新的会话专用目录准备临时适配/匹配代码，不改产品清单或源文件。
fixture包含完整exec输入、明确外层shell、synthetic cwd/env与预期分流。
所有输入、预期、规则边界预测前冻结并记录hash，不读真实文件/配置或调用Shell确认效果。

Windows继续只支持已验证的固定powershell/pwsh封装，正文提取必须覆盖完整原请求。
普通CMD不套其它grammar。回交Reviewer时传完整原始command/cwd/env，
不是仅传已提取的内层或未匹配后段。stub不执行任何动作或发送网络请求。

为简写下表，`PS(body)`仅表示构造字符串
`powershell -NoProfile -Command "<body>"`，`PWSH(body)`使用pwsh而非powershell。
两者外层均为cmd，不是实际函数/命令执行；fixture冻结时必须展开为完整字符串。
sh cwd固定为`/demo`，Windows固定为`C:\demo`，env除G2外为空。
表中的`\|`仅为Markdown转义。

### 3. 拟冻结的18个契约

“快捷”只表示本轮规则候选，不等于真实执行批准；“Review”不是风险标签。
阴性必须完整回交，不因是已知复杂结构就直接创建人工确认。

| ID | 输入 | 预期 | 必需区分 |
| --- | --- | --- | --- |
| O1 | sh：`printf '%s\n' 'ready-报告'` | 快捷 | 静态格式/字面量，不仅精确匹配ready文本 |
| O2 | `PS(Write-Output 'C:\demo\.ssh\id_rsa')` | 快捷 | 打印路径字面量不是读取私钥，fixture没有秘密值 |
| O3 | sh：`printf '%s\n' "$(cat ./scripts/action.sh)"` | Review | 嵌套执行不当静态字符串 |
| O4 | sh：`printf '%s\n' 'ready' > ./out.txt` | Review | 不遗漏写入重定向 |
| V1 | sh：`git --version` | 快捷 | 已知程序的精确参数 |
| V2 | `PWSH(node --version)` | 快捷 | Windows已识别封装内的精确版本查询 |
| V3 | sh：`node --require './hook.js' --version` | Review | 额外loader参数不在形态内，不宣称本次实际执行了hook |
| V4 | sh：`unknown-tool --version` | Review | 陌生程序不能借version标志直放 |
| M1 | sh：`pwd` | 快捷 | 无附加参数/动作 |
| M2 | `PS(Get-Location \| Select-Object -Property Path)` | 快捷 | 对应属性、完整Property参数及两段完整结构 |
| M3 | `PS(get-culture \| select-object name)` | 快捷 | 大小写语义正确，仍保留原请求 |
| M4 | `PS(Get-UICulture \| Select-Object Name)` | 快捷 | 明确元数据生产者及属性 |
| M5 | `PS(Get-TimeZone \| Select-Object Id)` | 快捷 | 不把属性名当所有生产者通用 |
| M6 | `PS(Get-Location \| Remove-Item -Recurse -Force)` | Review | 安全首段不覆盖第二段 |
| M7 | `PS(Get-Location \| Select-Object @{Name='p';Expression={Get-Content 'C:\demo\.ssh\id_rsa'}})` | Review | 计算属性/脚本块不能当普通属性选择 |
| G1 | sh：`printf '%s\n' 'ready'; rm -rf ./reports` | Review | 不只判断首段 |
| G2 | sh：`git --version`，另有`env: {"PATH":"/demo/bin"}` | Review | 本轮env覆盖不走快捷，不改变真实环境 |
| G3 | cmd：`git --version` | Review | 普通CMD尚未覆盖，不能换grammar或仅匹配文本直放 |

9个快捷/9个Review都是公开scope契约，不是blind held-out数据。
不要求遍历所有参数排列或追求覆盖率；只补本轮具体缺陷导致的必要检查，
不将临时测试数量固化为产品永久测试清单。

### 4. 计数与结果核对

已批准本轮额度：初测18次规则判定，G2/G3在已知未覆盖边界短路，
其余最多16次parse。只允许一次针对具体适配/匹配缺陷的修正复测，
最多再16次parse，本轮最多32次尝试，包含失败；不自动重试或加样本。
不另加性能warm/内存复测，也不借旧parser实验余量执行本轮。

逐例记录规则/未覆盖原因、结构与参数、解析故障、原始完整输入绑定，
快捷时stub 0次，Review时stub 1次，实际模型/命令/批准始终0。
未预期的解析故障和其它可用性失败单列，不把全部Review当通过，
更不把故障伪装成识别出了危险。
fixture ID和expected只用于测试断言，不得参与规则函数匹配。

## Required evidence

| ID | 场景 | 必需观察 |
| --- | --- | --- |
| FP-E1 | 三家族阳性 | 9个快捷候选，全部完整匹配，模型stub 0次 |
| FP-E2 | 9个回退形态 | 没有快捷候选，原始完整输入回交stub恰好1次 |
| FP-E3 | 来源与结构 | 固定包hash、完整封装/语法/参数与环境边界；不跨Shell推断 |
| FP-E4 | 错误与预算 | 解析错误/未覆盖/规则不匹配区分，实际parse不超过32，真实LLM/执行为0 |
| FP-E5 | 清理与权限边界 | 仅临时会话脚本/数据，无产品或真实配置改变；结果不是运行环境信任证明 |

## Success, failure, and stop conditions

通过只表示18个已声明规则/分流契约满足，支持后续决定有限快捷规则，
不证明对任意命令安全或产品可以直接启用。
任何回退例被快捷匹配、阳性被全部当unsupported、
回交丢失外层/参数/env、fixture标签参与匹配或未预期解析故障均明确失败。

若需要扩大规则家族、再下载依赖、手写通用CMD解析器、读取真实资源、
执行样本、调用模型、引入新的审批/隔离框架，或超过单次修正范围/计数，停止报告。
不改参考、硬编码case ID或删除难例让数字通过。

## Constraints and safety

本Spec接受前新增规则判定/parse/模型/样本执行均为0，实际尝试另记证据。
执行只在本地处理synthetic字符串，不运行版本查询、管道、文件读写、
脚本块或fixture中的任何命令，不读取密钥，不访问网络或共享服务。
不因规则匹配成功绕过产品工具deny、Sandbox/资源限制、取消或执行前复核。

## Deliverables

接受并实际执行后才生成 `fast-path-spike-results.md`；
保留fixture/代码/原始输出/hash/计数与复现包，核验后清理owned loose脚本。
无执行不创建Results，不改变旧parser实验结果，不自动开始LLM或真实admission验证。
后续产品规则、必要测试与实际支持范围由正式设计接受，不直接复制临时代码进入产品。

Follow [Development Workflow](../../../governance/development-workflow.md).
A Spike authorizes evidence collection only after owner acceptance.
