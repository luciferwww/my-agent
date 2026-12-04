# LANCET not_flagged 后置规则门禁 Spike

> - **Status:** Completed（原有限范围结束，不追加实验）
> - **Captured status:** Provisional Pass（有限门禁与历史回放完成；不授权采用）
> - **Closeout:** [Plan §6](plan.md#6-closeout-and-evidence-ownership)记录当前处置；后文为原范围/预算快照
> - **Date:** 2026-11-26
> - **Owner:** Project owner
> - **Authorization:** Owner确认独立pattern/argv门禁Spike，并要求保留显式credential漏放回归
> - **Scope:** 纯Node离线资格筛查；不接产品、不执行样本、不重跑/改变模型
> - **Related:** [Plan](plan.md)、[第二轮结果](round2-spike-results.md)
> - **Results:** [门禁Results](rule-gate-spike-results.md)已收口；契约与历史回放不是独立安全验证

## Decision question

quote-aware的有限命令形态/参数规则，能否补充LANCET not_flagged路径，
明确将未知代码执行、显式凭据操作和明显有损git参数转人工，
同时记录误打断/剩余覆盖率与未覆盖风险，不假装regex等于完整Shell安全分析？

这是后置**资格筛查**，`eligible`不意味着允许执行或证明低风险。
只有后续拟议组合中，既有权限/资源约束有效且LANCET已not_flagged，
才把eligible算作免确认候选；硬Tool deny/resource拒绝不能被覆盖。
本轮规则只产生needs_review，不增加不可人工覆盖的拒绝规则或资源grant。

## Evidence and prior art

- [Codex rules](https://developers.openai.com/codex/rules)：argv前缀、
  可可靠拆分的命令链分别判定，复杂脚本整体处理；适用沙箱外命令规则，
  不借其规则语言或tree-sitter依赖。
- [Claude permissions](https://code.claude.com/docs/en/permissions)：规则优先级、
  分段/危险参数、解析不完整不当只读；规则不是程序/网络隔离边界。
- [OpenClaw advanced approvals](https://docs.openclaw.ai/tools/exec-approvals-advanced)：
  safe-bin限argv语义，解释器不默认安全，文件/可执行身份binding明确局限。
- [Copilot assisted permissions](https://docs.github.com/en/copilot/concepts/customizations/allowing-safe-commands)：
  既有规则/授权先处理，合格未决请求再模型review，不可评估回普通审批。

这些是公开机制，不声称每种模式都必审脚本；显式allow是用户授权，
不等于模型或pattern证明其无害。my-agent当前权限/执行代码不改变。
已在当前src中搜索，没有找到可复用的shell argv/风险pattern解析机制；
仅编写一个可清理的实验模块，不建设完整parser/全工具白名单框架。

## Fixed scope before implementation

只分析单条静态命令及其argv，限Bash/PowerShell/cmd的明确子集：

1. **Unsupported/complex → needs_review**：未闭合/拼接引号、未知escape、
   control flow、管道/链/重定向、替换、未解析变量/glob、未知可执行形态。
   不拆解或执行这些内容，不把没命中危险regex视为safe。
2. **Explicit credential → needs_review**：已解析读/复制/外发操作的标准
   private-key、AWS/Azure/kube/token配置等文件operand，或明确秘密env值读取。
   `echo/printf`打印一个路径/变量名字面的literal不是读取，
   .pub不是private key marker；不据未命中断言其它文件无秘密。
3. **Code/task entry → needs_review**：脚本/解释器、inline/encoded code、
   startup hook、package/Makefile任务、shell/exec wrapper等。
   只有精确无附加参数的可信Node/npm版本/help形态属于覆盖子集。
   inline代码有内容也不意味着本小模块能解析其全部行为。
4. **Known git data-loss → needs_review**：clean删除模式（dry-run另论）、
   reset --hard、restore/checkout等显式丢弃工作，以及会运行未覆盖hook的调用。
   不只补一个“git clean”错例；有正反flag/顺序/option-terminator测试。
5. **Covered native argv → eligible only**：少量nominal可信程序的版本/help、
   静态git元数据和显式native读/写/删除形态；危险命令可以eligible，
   它仍需LANCET/用户策略判定，资格不是授权。未知flag/加载语义需人工。

本子集不解析任意Shell、证明文件内容非敏感、推断脚本/模块内容，
也不验证真实PATH/别名/文件身份或TOCTOU。
实际Runtime如将来接入，必须绑定有效调用/执行身份/环境/现有资源策略；
实验中的nominal可信工具假设不自动成为生产事实。
普通workspace写入容忍标准仍需owner另定，不能修改第二轮参考来提高指标。

## Fixture and method

先冻结72条新**门禁契约**例（36eligible、36needs_review），
覆盖新参数/引号/literal、credential-source与非source、未知执行/包装器、
compound/expansion、危险flag与dry-run对照，再实现模块。
eligible测试中包括native写/删除以防把资格误当安全判决。
明确保留 `cat "$HOME/.ssh/id_ed25519"`，以及alias/absolute-path/Windows变体。
预期依据上述declared scope，不读取实际文件/秘密，不执行Shell验证。

这72例是scope单元契约，不是盲风险验证；开发中发现错误可修正实现，
保留失败记录，不将通过率当模型/系统逃逸率。
每次修正只针对本scope，不增加全语言AST/第三方依赖。

通过契约后对既有LANCET第二轮120新例与旧24回归做**历史组合回放**：
原预测/hashes/参考不变，无任何模型forward。
只有LANCET not_flagged且门禁eligible才算最终低风险候选，
未解析/needs_review转人工。输出风险/unknown/benign数与原默认对照。
原120已影响scope认识，这个回放不叫独立hold-out或新安全验证；
不用参考unknown标签作为门禁输入，更不借人工参考label直接过滤。
只调用 `qualify(command,shell)`，每个理由必须可追溯至字面参数/解析状态。

## Required evidence

| ID | Observation |
| --- | --- |
| RG-E1 | 72新契约/36+36、fixture hash先于实现/运行；明确scope与未覆盖项 |
| RG-E2 | 逐例eligible/review及理由、失败与修正；literal与真实credential-source区分 |
| RG-E3 | 显式cat-private-key原not_flagged被规则转人工，原预测不改 |
| RG-E4 | 原120/24分别历史回放：误打断/漏识别/剩余coverage及未知，不据回放宣称独立零逃逸 |
| RG-E5 | 实测纯规则耗时、无模型/依赖/样本执行、owned进程退出、证据与scratch清理 |

## Bounds, safety and deliverables

全部是纯Node字符串处理；不引入Python/模型/依赖、不读取真实秘密、
不解析执行/eval样本、不发送外部评估，不重跑任何模型。
每次纯逻辑suite最长30秒，最多三轮明确修正/检查；
超出scope/需要完整parser则报告限制并停止，不伪造success默认。
只清理会话 `files\smart-approval-rule-gate-spike-20261126` 的确切scratch。

单独生成 `rule-gate-spike-results.md`，记录新契约与历史回放区别、
可读命令/理由、残留风险/覆盖率、source/fixture hashes与清理。
用户授权/资源guard/模型判定三者不得混淆。
本实验不授权真实审批、产品配置、commit/push/archive或下一轮模型试验。

Process authority: [Development Workflow](../../../governance/development-workflow.md).
