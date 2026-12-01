# Smart Approval 设计草稿

> - **Status:** Non-authoritative historical design discussion
> - **Date:** 2026-11-27
> - **Authorization:** 仅整理讨论，不授权实现、模型运行、Change 接受或提交
> - **Scope:** 审批模式、Sandbox 前提、通用工具风险评估和有限 shadow 验证
> - **Basis:** [原始调研](smart-approval-and-cross-platform-sandbox-research-2026-11-23.md)、[Approval Lifecycle](../specifications/approval-lifecycle.md)、[Sandbox Execution](../specifications/sandbox-execution.md)

**产品设计讨论已转入[新Proposed Change](../changes/archive/approval-modernization/plan.md)、
[Draft Specification](../changes/archive/approval-modernization/specification.md)和
[Proposed ADR](../changes/archive/approval-modernization/proposed-adr.md)。**
本文保留早期假设、流程图与来源，不再维护平行产品设计。
例如下文旧图合并“解析/绑定/效果证据不足”的分支已在新Draft拆开，
旧CPU候选和“副作用即需人工”的简化不能当最新拟议政策。
新文档仍为Proposed/Draft，不是Accepted设计或产品实现。

## 1. 目标与术语

减少有意义的低风险调用上的重复确认，不以无条件放行代替风险判断。
工具审批决定是否执行；Sandbox/软件路径策略限制执行能访问的资源，两者不互相替代。
Owner 明确 Smart 是用户友好特性：不为它引入 Python 依赖或复杂推理系统。
前两轮只考虑现成Node CPU分类路线。Owner现已允许新Reviewer候选使用
existing-provider，不再强制本地CPU；旧CPU结果不改，生产模型/隐私/费用仍未接受。
继续坚持轻量Node集成、不新增Python/复杂推理或Agent框架，
接入/维护成本不合适时可以不做。

本文区分三件事：

- **规则放行**：命中用户预配置 allow 等确定性策略，不分析本次调用风险。
- **Smart Approval**：根据有效调用和实际环境评估，再决定免确认或转人工。
- **`allow_all`**：用户显式选择不做逐调用审批；所有非工具 deny 调用直接获准。

Smart 的结果可以是免确认，但 Smart 不等于 `allow_all`。
“自动批准”不是本文另增的第四种模式，不用它同时指代上述不同机制。

## 2. 当前事实与拟议模式

当前源码只有 `manual / allow_all`；Smart 尚未实现。
当前 `allow_all` 不要求 Sandbox，`manual` 下 Exec 必审，其它工具遵循 allow/deny。
Windows/Linux MXC 和七个文件/搜索工具的软件路径策略已交付；原调研中
“没有 OS 隔离”和 Home 内外特殊审批的描述属于旧快照。

拟议模式如下，不能当作当前行为：

| 模式 | 行为 | Sandbox 前提 |
| --- | --- | --- |
| `manual` | 保留普通规则，Exec 必审；其它工具命中 allow 可免确认，未允许调用需人工审批 | 不要求 |
| `smart` | 保留最终工具 deny；对需要审批的调用评估，符合条件才免确认，否则转人工 | 要求开启 |
| `allow_all` | 保留最终工具 deny，但不进行逐调用风险评估/人工审批 | 要求开启 |

Owner 已同意采用一致的 Sandbox 前提作为后续设计方向：
不是让 `smart` 要求隔离，却允许更宽的 `allow_all` 无隔离运行。
这会改变现有 `allow_all` 使用条件，须经过正式契约修订与 Change 审批。
开启 Sandbox 不自动选择 Smart 或 `allow_all`，二者也不解除文件/网络限制。

## 3. 通用工具范围与实际资源边界

Smart 设计在通用审批入口，不硬编码成 Exec 专用。
Owner 已确认：“已有放行”指基础 Tool permission 策略已明确返回 `allow`，
不是 Sandbox 路径策略匹配通过。Smart 只评估基础策略仍要求审批的调用。

| 情况 | 拟议 Smart 行为 |
| --- | --- |
| 非 Exec 工具命中 `tools.allow`，无工具 deny | 不重复评估；执行阶段资源校验仍保留 |
| 其它工具未命中 allow，也无 deny | 进入 Smart，不能仅因目标可读/可写而批准 |
| Exec 命中 `tools.allow` | 当前基础规则的 Exec 必审优先于 allow；拟议 Smart 仍评估，manual 仍必审 |
| Session 选择 `allow_all` | 使用该独立模式，不进入 Smart |

例如，`write_file` 不在 `tools.allow` 中，即使目标处于 Sandbox 的 write
范围，仍需 Smart 判断此次操作后果。工具审批允许与资源访问允许不能混用。
过去的模型/人工批准也不自动变成后续相似调用的预授权。

Sandbox 开关只提供模式启用前提，不能说明每个工具都被隔离：

| 工具类别 | 当前约束 | Smart 不得推断的保证 |
| --- | --- | --- |
| Exec 及子进程 | MXC OS 文件/网络策略与生命周期管理 | 可写数据不会损坏、所有网络操作安全或存在资源配额 |
| 七个 Builtin 文件/搜索工具 | 启用时的软件路径校验 | 等同 OS 隔离、无竞态或允许修改就代表低风险 |
| Web、Memory、Skill、MCP、任意 Extension | 各自已有行为，不因 Sandbox 开关增加隔离 | 全部受 MXC 文件/网络策略保护 |

允许目录里覆盖用户文档、向允许目的地发送数据，仍可能造成损害。
未覆盖工具不能因全局开关开启而获得“已受控”评价；效果/约束不明时转人工。
`allow_all` 不承诺替用户审查这些工具；工具 deny 仍可禁止它们。

## 4. 最小评估输入与结果

输入由 Runtime 构造，绑定 Hook 变换和 Schema 验证后的有效调用：
工具身份、完整有效参数、已知的执行环境、实际资源约束及来源。
模型不能自报“已隔离”“有备份”或修改授权事实；未知事实保持未知。
不为分析主动读取更多敏感文件，也不把本地调用、代码或凭据发送给第三方评估服务。

相关历史不要求生成式 LLM：分类器也可输入当前调用与短相关工具事实。
不传完整会话、不增加 LLM 摘要层，不把历史批准当作安全标签。
历史缺失、过时或超出完整输入预算时保留未知；跨步骤理解及收益仍须实测。

评估关注可能效果、损害范围、可恢复性与不确定性，不问一句“这个命令安全吗”。
本地轻量模型可提供候选效果和判断；最终放行由可信策略决定。

| 评估情况 | 建议审批结果 |
| --- | --- |
| 效果足够明确，风险在用户接受的范围内 | Smart 放行候选，不是凭单一置信度直接批准 |
| 数据损失、对外发送或其它明显副作用需要确认 | 转人工 |
| 效果不明、输入过长、分析/解析失败、模型不可用或超时 | 转人工；缺少人工审批能力则失败关闭 |
| 工具命中明确 deny | 直接拒绝，不让模型覆盖 |

转人工不表示已判断安全，分析失败也不能伪装成用户拒绝。
不把 `npm test`、`git diff`、只读工具名称或“用户经常批准”当作安全证明。
首批支持哪些工具、可接受风险标准及本地模型仍待确定；不预设概率阈值。
模型二态/三态与可处理后果范围先作为实验假设，不能在能力验证前定死。

## 5. 接入与模式切换建议

复用现有 Runtime 策略、Approval manager 和 Framework，不建立第二套审批 registry。
当前 `decide()` 同步；异步评估应在 Runtime 授权流程中协调，
不能向同步方法塞阻塞推理，也不让 Core 依赖具体模型 SDK。

建议顺序：有效输入校验与最终工具 deny，检查模式/Sandbox 前提及可确认的
资源硬限制；明确不允许时拒绝。基础 Tool permission 已允许的调用不进入
Smart，仍需审批的调用才评估，再走人工审批或 Framework 执行。
资源策略通过只代表已知访问符合约束，不是 Smart 批准。
任意脚本的访问范围无法提前完整确定时，不假装全部匹配通过，也不把未知
冒充确定违规；评估保留不确定性，执行阶段仍落实实际资源校验。

- 自动决定须标明 Smart/策略来源，不伪装成用户逐调用确认。
- 分析绑定 Session/Turn/callId 和参数；模式/有效输入/关键约束改变时，
  旧结果不能继续授权。Abort/Shutdown 后的迟到结果不得启动工具。
- 不符合 Sandbox 前提的模式选择应明确失败并保留原模式，不偷偷开启
  Sandbox 或回退宿主执行。具体 Channel/API 结果在正式 Spec 中定义。
- 进入 Smart 不批量批准已有人工请求；首期建议只影响后续授权的调用。
  `allow_all` 对已有请求的结算须保持明确来源和既有 first-settlement-wins 规则。
- Session 默认仍为 manual，模式仍是进程内状态；不新增持久授权或审批缓存。

这些是待正式接受的接入建议，不表示已修改当前模式/API。

### 期望的Smart判定流程

下面只画**合法smart模式下**的调用：Sandbox已开启。
若模式不满足前提，选择模式应明确失败，不偷偷启用Sandbox、降级模式或回退宿主执行。
manual与allow_all是独立模式，不经过下面的Reviewer分支。
这是当前期望，不是已实现或已正式接受的产品契约。

```mermaid
flowchart TD
    A["有效工具调用<br/>Hook变换、参数校验后"] --> B{"最终工具deny<br/>或已知资源硬限制冲突？"}
    B -- "是" --> X["拒绝或失败<br/>不执行"]
    B -- "否" --> C{"基础策略已allow<br/>且没有强制审批要求？"}
    C -- "是" --> G
    C -- "否" --> P["按工具分析结构＋确定性规则<br/>Shell按需使用Tree-sitter"]
    P --> Q{"规则判定"}
    Q -- "命中明确allow规则" --> G
    Q -- "命中明确禁止" --> X
    Q -- "需人工或不适合自动审阅<br/>解析／绑定／效果证据不足" --> H["人工审批"]
    Q -- "仍未决，且具备审阅资格" --> L["独立LLM Reviewer<br/>复用主turn已解析模型<br/>固定规则＋短理由"]
    L --> V{"严格校验后的结果"}
    V -- "低风险候选，可信策略允许" --> G
    V -- "需要确认／未知<br/>异常／超时／格式不符" --> H
    V -- "调用已取消或结果过期" --> Z["废弃旧结论<br/>取消则终止；变更则重新判定"]
    H --> U{"用户批准？"}
    U -- "否或取消" --> X
    U -- "是" --> G{"执行前复核<br/>同一有效调用、权限仍有效、未取消？"}
    G -- "是" --> E["Framework执行<br/>Sandbox／软件资源校验仍生效"]
    G -- "否" --> Z
```

- **明确allow才可跳过Reviewer；eligible只是审阅资格，不是批准。**
  动作级allow规则还需正式定义，未定义的形态不能直接允许；
  Exec强制审批优先于基础tools.allow，Sandbox路径匹配通过也不是allow。
- Tree-sitter只帮助看清结构，不能凭语法完整推断敏感性、脚本后果或可恢复性。
  不支持解析、执行绑定不可靠或不在拟支持范围内时，不让LLM替确定性保护猜答案。
- Reviewer是单次独立请求，不是主Agent自批或完整subagent。
  候选复用主turn已有的ResolvedModel/Provider调用口，不另写default/fallback；
  短理由有有限延迟收益，但真实输入外发范围、首批工具/风险政策仍待正式确认。
- 硬deny/资源限制不能被模型或人工批准覆盖；没有人工审批能力时失败关闭。
  模式、参数、关键约束改变或取消后，旧结论不得启动工具；不新增审批缓存。

## 6. 先 shadow，后决定实际放行

shadow 是观察方式，不是第四种权限模式。只对拟支持的有限调用作评估，
不改现有审批结果，不替用户点击批准，不运行危险样本验证“是否真的安全”。
是否记录及记录哪些数据需先确认；不保存明文凭据、多余文件内容或训练用用户画像。

先用少量有代表性的调用比较判断：正常读取、可写范围内覆盖、脚本执行、
对外副作用和未知工具。用户批准与真实风险标签分开，不把 Allow 当成安全标签。
报告误放行、可自动处理的覆盖率、弃权、延迟和资源消耗；门槛根据证据确定。
评估有效后，再审批有限自动放行范围，不承诺能判断任意程序的全部后果。

## 7. 下一步与非目标

先看[本地模型调研结论](smart-approval-model-evaluation-conclusion-2026-11-26.md)：
加载/推理、准确率和风险漏放率已汇总；LANCET相对更有研究价值，
但风险/未知误放仍不支持采用。当前先由owner评审结论，不自动继续模型或产品阶段。

后续owner已另批现有Provider的[独立Reviewer实验](../changes/archive/smart-approval-evaluation/llm-reviewer-spike-results.md)：
同一 `gpt-6.1-sol`、固定规则和显式合成事实，旧24 known20/20、
风险0/10、unknown0/4、benign候选10/10，每次约2秒。
30次请求含保留的2次400；获准low/2048修订后28次成功。
这是比继续叠加分类器更值得保留的候选方向，但已见小样本/输入事实不同，
不自动接受真实数据传输、产品模型/隐私/费用、解析器安装或自动放行。

先参考[Node CPU 分类模型调研](smart-approval-node-cpu-model-research-2026-11-25.md)。
[评估 Plan](../changes/archive/smart-approval-evaluation/plan.md)与
[Spike Spec](../changes/archive/smart-approval-evaluation/spike-specification.md)
原 Qwen 范围已被 owner 于 2026-11-26 确认的 LANCET Node CPU Spike 替换。
[实测 Results](../changes/archive/smart-approval-evaluation/spike-results.md)
显示现有推理库可复用且无需 Python/转换，但 20 known 合成例中漏掉 3 个风险，
4 个 unknown 中 3 个 not_flagged；不支持直接自动批准，结果待 owner 确认。
模型 BIN/JSON 参数使小型 Node 适配可行，不等于官方端到端 parity 已验证。
固定风险规则 prompt 与用户任务/history 要区分；本轮只输入 command/shell，
不把命令模型任意拼入 history 视为受支持输入。
官方 GLiClass.js 不是模型运行前提；历史收益仍未测，不自动增加 SDK 或规则补漏报。
随后 owner 接受 GLiClass 分阶段先测识别率/性能：
[阶段 1 Results](../changes/archive/smart-approval-evaluation/gliclass-spike-results.md)
已证明官方 q8 可不用 GLiClass.js 而复用现有 Node CPU；仅需旧 tokenizer
字段语义映射。修正后 fixed rule/labels 的 known triage11/20，
benign 打断9/10、unknown routine1/4；warm约167ms、长例6.28s、RSS约1.57GiB。
官方示例/标签换序暴露可靠性和原模型一致性疑问，不将数字归为原模型正式准确率。
历史阶段仍未测，不自动加 SDK、调 prompt/阈值或推进产品采用。
Owner随后要求自动测其它Node方案；[三模型NLI Results](../changes/archive/smart-approval-evaluation/nli-batch-spike-results.md)
已完成。同一24例各有一超长未评估，model-only19个参考中DeBERTa/MiniLM各9个正确、
RoBERTa13个，guard组合不算模型准确率。前二无低风险免确认收益，
RoBERTa仍漏报删除且误打断；不改变当前未采用模型的状态，也不自动开始训练/提示调优。
先评审结果决定是否值得继续，再确定产品输出格式、首批放行范围和可接受标准。
模型与异步生命周期等未知项需要实验时，先审批有限 Spike；实现前按
[Development Workflow](../governance/development-workflow.md) 接受 Plan/Spec/必要 ADR 修订。

不增加 Sandbox 绕过、PATH/工作目录授权、回滚/配额框架、全工具训练集、
后台审批服务或更多风险评分开关。此草稿不修改现有 `manual / allow_all`。
