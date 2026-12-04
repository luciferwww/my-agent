# 待定方向

> 状态：未批准的候选输入，不是开发计划、排期或执行授权。

这里只保留以后选题时需要重新讨论的问题，不要求全部实现，顺序也不代表优先级。
Sibling并行、Turn内工具监督、Child观察和保留已经交付，不再列为待办；
现行行为由[Subagent](../specifications/subagent.md)和[Tools and Hooks](../specifications/tools-and-hooks.md)负责。

## 候选方向

| 方向 | 还要决定什么 | 必须守住的边界 |
| --- | --- | --- |
| 计划任务（Automation） | 到点或按周期发起新Agent任务；触发、时区、错过/重叠、持久化和常驻方式 | 区分Job意图与Run事实，按发生次去重；使用新Root Session及既有权限/审批，不重放副作用未知的任务，不承诺外部效果恰好一次 |
| Host自动重启 | 如何等待执行收敛、关闭旧Runtime、重读配置、恢复连接和报告启动失败 | 保存与手动重启已经支持；不能把动态应用失败静默当成重启，也不能把待生效配置标为已生效 |
| 特殊Markdown渲染 | 已有KaTeX的结果复用、未支持的Mermaid；闭合判断、缓存、安全、资源上限和浏览器性能 | 未闭合保持源码，旧异步结果不能覆盖新内容；本地依赖、不走CDN，不信任消息配置/SVG；Promise超时不等于计算已停止 |
| 动态Tool使用指导 | 是否增强现有Builder、如何处理模式/能力变化及验证行为收益 | 只用可信能力和当前Turn快照，Root/Child分别生成；`none`仍为空，外部文本不获授权，不另建Prompt框架 |
| Web传输调整 | REST管理加保留Chat WebSocket，或HTTP命令加SSE，两条路线尚未选定 | 同一Runtime状态来源；先明确认证/授权、快照与增量缺口恢复、幂等和旧路径退出；断连不等于取消执行 |
| 浏览器工具 | 是否做最小Playwright Extension；动作范围、网络权限和生命周期如何定义 | 复用现有Agent loop，临时Context按Session隔离；受限动作/等待，Abort和stop释放资源；不默认开放任意JS、凭据导入或上传下载，子进程不是Sandbox |
| Memory基础设施边界 | 分离适配器创建是否有可验证收益，资源由谁创建和关闭 | 保持单一生命周期主人；不默认展开全Core/Session/Media重构或增加无收益转发层 |
| Anthropic推理状态回放 | 完整Tool loop、signature/redacted数据和模型适用的前缀/来源兼容性如何验证 | Chat/Responses采集与生成控制不是待办；合成测试和本地摘要不能证明签名或真实上游接受性，严格前缀原型不是通用存储契约 |
| Sandbox扩展 | 是否改变System32等资源规则、增加路径发现、支持新发布布局或更多平台 | 现有Windows/Linux能力见[Sandbox契约](../specifications/sandbox-execution.md)；不得自动扩大授权，不把软件路径检查或单机结果当成OS隔离/跨平台证明 |
| Subagent批量与协调 | 是否引入显式batch/scope；结果顺序、错误/取消、资源上限和共享写冲突如何处理 | 复用现有Framework，不重做sibling并行；Child原始历史不进入Parent、结果有界。后台、多Turn、恢复、运行中Child交互、team和共享预算需另定范围 |

## 启动条件

先选定一个有实际需求的问题，重新核对源码、当前架构和现行Spec，再按
[开发流程](../governance/development-workflow.md)形成owner接受的Plan/Specification，
明确范围、验证与替代本清单的内容后再实现。本页不授权安装依赖、运行Spike或调用模型。

旧长稿保留在Git历史，不再复制为平行设计文档。
