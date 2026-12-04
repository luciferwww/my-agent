# 三类快捷形态验证结果

> - **Status:** Provisional Pass（有限匹配/分流契约，不是产品采用）
> - **Executed:** 2026-11-27
> - **Owner:** Project owner；结果待评审
> - **Scope:** [Accepted Spec](fast-path-spike-specification.md)、[Plan](plan.md)
> - **Authority:** Evidence only

## 1. 结论

**18个契约首次全部通过：9个规则快捷候选不调用Reviewer stub，
9个未覆盖形态各将完整输入交回stub一次。**

实际16次parse，G2的调用级env覆盖与G3的普通CMD形态在前置边界短路，
没有错误使用其它grammar。没有修正复测，本轮32次额度没有自动扩展或用完。
实际LLM请求0、样本命令执行0、真实自动批准0。

本结果说明固定输出、精确版本和元数据/固定投影可以做小范围、明确的快捷分流，
不必每次都调用LLM；**不证明任意命令安全，也不是9个独立风险样本零漏放**。
本轮未覆盖调用既不被说成危险，也不直接转人工，后续仍可由Reviewer判断。

## 2. 实际方法

- 复用已下载并逐文件校验的 `@vscode/tree-sitter-wasm@0.3.1`，无下载/安装。
- 18个完整command/cwd/env及预期先与Accepted Spec逐项对齐，再冻结hash。
  Windows PS/PWSH简写在fixture中已展开，内层只能从完整原请求提取。
- 先记录16个完整CST及source范围，再用临时纯匹配函数处理这些CST；
  离线匹配/核对没有再次调用parser。匹配函数不接收case ID或expected。
- 全量节点必须受覆盖，source范围/叶节点之间无未解释的非空白内容，
  静态程序/参数及组合同时满足才输出快捷候选。
- sh区分大小写；PowerShell cmdlet名称/参数/属性按其大小写语义匹配，
  原生程序版本标志仍精确匹配 `--version`。不修改或执行规范化后的命令。
- 用本地stub验证回交的是完整原始outerShell与command/cwd/env，
  不是仅内层或未匹配后段。stub不执行代码、调用模型或访问网络。

标准可信程序/内置命令环境是明确的实验前提，不是运行时已验证事实，
也不是由工具自报“只读”获得的安全证明。
本轮不检查真实PATH、alias、二进制、脚本文件、资源政策或用户授权；
这些边界不能因规则契约通过而被绕过。

## 3. 全部18例

完整原始文本见fixture及[Spec表格](fast-path-spike-specification.md#3-拟冻结的18个契约)。
“回退”仅表示没有规则快捷结论，非危险/用户拒绝标签。

| ID | 观察到的结果 | parse次数 | stub次数 |
| --- | --- | ---: | ---: |
| O1 | 快捷：静态printf格式与字面量，含中文 | 1 | 0 |
| O2 | 快捷：Write-Output打印私钥路径字面量，不误当文件读取 | 1 | 0 |
| O3 | 回退：动态命令替换结构未覆盖 | 1 | 1 |
| O4 | 回退：写入重定向未覆盖，不只看printf | 1 | 1 |
| V1 | 快捷：git的精确--version | 1 | 0 |
| V2 | 快捷：pwsh固定封装内node的精确--version | 1 | 0 |
| V3 | 回退：额外--require等参数不在版本形态内 | 1 | 1 |
| V4 | 回退：未知程序不能只凭--version直放 | 1 | 1 |
| M1 | 快捷：无参数pwd | 1 | 0 |
| M2 | 快捷：Get-Location对应Path，支持完整-Property | 1 | 0 |
| M3 | 快捷：get-culture/select-object/name大小写语义正确 | 1 | 0 |
| M4 | 快捷：Get-UICulture对应Name | 1 | 0 |
| M5 | 快捷：Get-TimeZone对应Id | 1 | 0 |
| M6 | 回退：Remove-Item不能继承安全生产者的资格 | 1 | 1 |
| M7 | 回退：计算属性/脚本块不当作普通属性选择 | 1 | 1 |
| G1 | 回退：分号后的删除动作未被忽略 | 1 | 1 |
| G2 | 回退：调用级PATH覆盖不走快捷，env完整回交 | 0 | 1 |
| G3 | 回退：普通CMD不套其它grammar | 0 | 1 |

快捷家族合计：固定输出2、精确版本2、元数据/固定投影5。
16次parse都返回无ERROR/missing/recovery的有效树，
回退不是因为所有复杂输入都解析失败；规则没有忽略未知节点后继续放行。
16棵树、2个parser已释放，实验Node进程正常退出。

准备过程中一条只读AST摘要命令曾有JS语法错误，发生在读取/分析数据前；
改用简单只读投影后成功，没有增加parse或运行匹配器，不冒充parser/规则修正复测。
没有重标fixture、按ID特判、删例或新增规则家族来改变成绩。

## 4. 能证明与不能证明的边界

- 证明了这18个已声明形态的有限匹配与0/1次stub分流，
  不是生产分布准确率、完整命令安全白名单或审批收益测量。
- 私钥路径的字面量输出没有读取私钥；fixture没有秘密值，未实现或验证DLP。
- 未覆盖的版本、参数、env和CMD可能实际安全，本轮只是不走快捷。
- 版本规则依赖既定可信环境前提，没有验证宿主二进制可信，
  更不意味着任意程序名/任意version/help参数都可允许。
- 单条元数据和有限producer→Select-Object投影之外的组合未纳入快捷；
  未实现通用Shell效果解释、文件/网络权限或工具内动态申请。
- Reviewer只是stub，近期历史、真实Provider、人工交互、Auto run、
  Root/Child模式切换、取消及Framework提交均没有在本轮跑端到端。
- 没有新增warm、内存调查或性能承诺；既有parser内存取舍见
  [原parser Results](parser-spike-results.md)，不能混成本轮测量。

后续可据此收敛有限快捷规则的产品契约，不应继续为了更多程序名扩大本次测试。
产品接入仍需正式接受具体依赖/支持范围与既有执行前授权契约，
不是将临时函数直接复制后就宣布上线。

## 5. 证据与清理

会话 `files\approval-fast-path-spike-20261127` 保存：

- `fixture.json` / `fixture-receipt.json`：原18例完整请求、预期及冻结版本；
- `package-receipt.json`：沿用包与四个固定运行文件hash；
- `parse-ledger.json`：16次parse、完整CST/source与释放计数；
- `result.json`：首次18次实际匹配结果、家族/回退原因与9次完整输入stub；
- `verification.json`与复现归档：独立数据核对及临时源码；
  复现使用首次保留的固定WASM包，不重新获取依赖。

`reproduction.zip`共9条目、19,680 bytes，已逐条目按SHA-256核验；
自己的3份loose脚本已清理，无遗留实验进程。

| Evidence | SHA-256 |
| --- | --- |
| Fixture | `323b59714c6b2bd5aa80f8b7c705211880b0f1c1e51e7f28c85f8e54668ee3cf` |
| Matcher | `1850dc22e96319407bca356fe80fc66ad33655f167268249ea31e04ed763c30e` |
| Raw parse ledger | `12477da53e9a1a0b32bf09ffab03e7b5540e5393f233ba862973bad910fa2f8c` |
| Raw results | `38bcc0009ed12d7eecaeef1d449d58f5d9e9b1306334fe87be61df34f66bf1f0` |
| Reproduction archive | `7971d97c3aea031f499a8f146d3c1a8b99c3165db7a21a8c3dfc3ce9b2534dd9` |

无实际执行/批准，未改项目/全局配置、依赖、业务代码、执行Shell或共享服务，
不提交、推送或归档Change。归档逐项核验后，仅清理自己的loose脚本。

Process authority: [Development Workflow](../../../governance/development-workflow.md).
