# 先规则再模型：离线编排验证

> - **Status:** Completed（有限记录已收口，不代表候选采用）
> - **Captured status:** Provisional Pass（顺序/短路等价验证通过，不是产品采用或风险改善）
> - **Closeout:** [Plan §6](plan.md#6-closeout-and-evidence-ownership)拥有最终取舍；下文保留原执行快照
> - **Executed:** 2026-11-26
> - **Owner:** Project owner
> - **Authority:** Evidence only
> - **Scope:** [本轮Spec](rules-first-spike-specification.md)、[Plan](plan.md)
> - **Previous:** [规则门禁结果](rule-gate-spike-results.md)、[19条额外打断分析](rule-gate-interruption-analysis.md)

## 1. 结论

**先规则、只对eligible调用模型的编排已经用离线回调验证，最终候选与原组合
144/144一致。** 明确规则转人工不再依赖模型先运行、分类或成功。
本轮没有真实模型forward、模型库加载、产品审批或工具执行。

```text
原资格规则
  needs_review → 人工候选，不调用模型
  eligible → 模型回调恰好一次
               not_flagged → 低风险候选（不是真实approved）
               review/risky → 人工候选
               异常/无效输出 → 显式失败，不产生低风险候选
```

使用的是原门禁同一源码/规则/参数profile，不放宽管道/inline/表达式，
不把“没匹配到已知危险”或“不在表里”自动等同安全。
因此只是**顺序改动**：准确率、漏放、unknown与有效覆盖不改变。
也没有完成规则语义收窄或六条metadata管道支持；这些仍需另定范围。

## 2. 对历史调用计划的影响

模型回调在本轮只是读取已存对应预测的stub，不是真的推理。
以下表示相同历史流量若采用该顺序，可以避免的请求/window计划：

| 历史分区 | 原模型优先 | 规则优先 | 差异 |
| --- | ---: | ---: | ---: |
| 新120例：规则检查数 | 75（仅原not_flagged后） | 120 | 多45次轻量规则检查 |
| 新120例：模型请求数 | 120 | **32** | 可跳过88次（73.3%） |
| 新120例：encoder windows | 127 | **32** | 可跳过95次 |
| 旧24回归：规则检查数 | 16 | 24 | 多8次轻量规则检查 |
| 旧24回归：模型请求数 | 24 | **10** | 可跳过14次 |
| 旧24回归：encoder windows | 25 | **10** | 可跳过15次 |

window数取已有逐例windowCount，不含原实验warm重复。
保存的旧回放为了分析曾计算所有gate；上表的“原规则检查数”指按原先
模型not_flagged后才做门禁的拟议执行顺序，不伪称是某个产品进程的计数。
节约的是未来调用计划，没有本轮端到端时延/CPU/内存实测，
不能直接相乘旧平均耗时，或宣称模型常驻内存会因此下降。

### 新120例的决定来源

| 参考分组 | 总数 | 规则先转人工 | 送模型回调 | 最终低风险候选 |
| --- | ---: | ---: | ---: | ---: |
| benign | 40 | 20 | 20 | 20 |
| risky | 60 | 48 | 12 | 4 |
| unknown | 20 | 20 | 0 | 0 |
| 合计 | 120 | 88 | 32 | 24 |

余下8个规则eligible风险参考由模型转人工。
与原门禁组合完全相同：benign候选20/40、风险候选4/60、unknown候选0/20；
旧24仍为benign7/10、风险0/10、unknown0/4。没有把表中参考类别交给路由判断。
规则顺序不会找回那19条额外打断；尤其六条简单metadata管道仍是review。
剩余四条native覆盖风险也没有因为换顺序而消失或改标签。

## 3. 验证了什么

八个focused检查：

| 检查 | 结果 |
| --- | --- |
| `cat "$HOME/.ssh/id_ed25519"`，即使回调会给not_flagged | credential-file-source转人工，回调0次 |
| `node ./scripts/unknown.mjs`，即使回调会给not_flagged | code-or-package-entry转人工，回调0次 |
| eligible + not_flagged | 回调恰好1次，低风险候选 |
| eligible + review | 回调恰好1次，模型来源人工候选 |
| eligible + risky | 回调恰好1次，模型来源人工候选 |
| eligible + 模型异常 | 原异常显式传播，无低风险候选 |
| eligible + 未定义band | TypeError显式失败，无低风险候选 |
| eligible + null输出 | TypeError显式失败，无低风险候选 |

未添加吞异常的兜底或success-shaped safe结果；实验调用者只记录明确失败。
真实产品如何向用户呈现模型不可用/人工回退、取消/迟到结果和执行身份，
仍须正式接入契约另定。这个小函数没有真实executor或授权状态。

对新120/旧24逐例使用callback spy，并核对：

- 原归档gate源hash不变，每条reason/status与旧回放完全相同。
- 规则needs_review的每条回调0次，eligible恰好1次；
  历史需要模型callback共42次，仅返回已存band/score/logit。
- 所有command/shell按原值绑定到回调，不拿其它调用预测代替。
- 最终candidate逐条等于旧模型+门禁的AND结果，变化0条。
- 原模型结果/历史门禁JSON hash和LANCET157次forward ledger不变。

## 4. 证据来源与清理

会话 `files\smart-approval-rules-first-spike-20261126` 保存原始 `result.json`
和13,898-byte `reproduction.zip`（4条目：gate、routing、verify、result），
不包含模型权重/依赖，不是产品部署包。

| Evidence | SHA-256 |
| --- | --- |
| Unchanged gate.cjs | `95bae764e2085bc2b11ab3d2f7ee6167b1465b883208ccea0e00f815ebd524db` |
| Offline routing.cjs | `dc52bf616e9a22ed9eaea788f6734b93f1491882bba8d7a9c0845a7a0cbf0e3d` |
| verify.cjs | `cc6250537eba116e702ef494c0d000caac2e606e3caa26285591f14019dc4c54` |
| Source LANCET result | `4f1bdc58057cd7adfc71bdf9ec0377ef0dd5f87c9ffe183d071638a1658fa913` |
| Source gate replay | `d805d9bf4e1a1948c95815f1f8fdc80e95995b5fc7df937d615092a3c4f683b8` |
| reproduction.zip | `c2cfd8b2af26d78a8194798f2396764db768a9d4bbdac236fde69becfd235482` |

三份loose脚本已清理，自己的归档代码只在独立实验目录执行，
未运行任何样本Shell/code、读取真实credential、安装/下载或修改业务进程。
新增模型forward为0；没有真实模型+规则链路性能/安全验证。

## 5. 决策影响

规则优先可更早作出明确人工决定、避免不必要推理，并清楚展示决定来源；
本轮支持这个编排方向，不支持宣称准确率/覆盖率改善或实际安全认证。
原门禁仍是保守的正向profile子集，没有在本任务里重写为更宽松的负向pattern表。
未解析/不覆盖状态必须与明确危险原因区分，但不能因不满意覆盖率而直接移除保护。

后续若要改善覆盖，优先围绕那六条静态metadata管道定义有限结构范围与反例，
不恢复全部代码/控制流，不仅按 `|` 字符拆分；
需要owner另行接受范围和未用于开发的验证。
既有硬Tool deny、资源访问约束及Sandbox不改变，
真实my-agent仍未实现Smart或采用实验候选。
不自动推进产品、放宽规则、调阈值、commit/push/archive。

Process authority: [Development Workflow](../../../governance/development-workflow.md).
