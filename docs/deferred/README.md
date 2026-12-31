# 待定方向

> 状态：未批准的候选输入，不是开发计划、排期或执行授权。

这里只保留以后选题时需要重新讨论的问题，不要求全部实现，顺序也不代表优先级。
现行行为以[Current Architecture](../architecture/README.md)和
[Stable Specifications](../specifications/README.md)为准，本页不重复记录已实现内容。

## 候选方向

| 方向 | 还要决定什么 | 必须守住的边界 |
| --- | --- | --- |
| 计划任务（Automation） | 到点或按周期发起新Agent任务；触发、时区、错过/重叠、持久化和常驻方式 | 区分Job意图与Run事实，按发生次去重；使用新Root Session及既有权限/审批，不重放副作用未知的任务，不承诺外部效果恰好一次 |
| Host自动重启 | 是否需要在配置变化或新版本可用时自动协调执行收敛、Runtime 重建和连接恢复 | 不能把动态应用失败静默当成重启，也不能把待生效配置标为已生效 |
| Mermaid渲染 | 是否实现 Mermaid 图表渲染，以及闭合判断、缓存、安全、资源上限和浏览器性能如何处理 | 未闭合保持源码，旧异步结果不能覆盖新内容；本地依赖、不走CDN，不信任消息配置/SVG；Promise超时不等于计算已停止 |
| 图片预览流式传输 | 个人助手场景暂不紧迫；若实际并发预览出现内存压力，再评估将整图缓冲改为有界分块 HTTP 传输，并测量真实负载 | 保留 10 MiB 上限、MIME 校验、取消/超时和关服排空；响应开始后的读取失败或超限只能中断传输，不能再返回 404/413；基于同一已打开文件句柄并使用 backpressure。现有 Node 24 本地合成探测不是生产负载依据 |
| 浏览器工具 | 是否做最小Playwright Extension；动作范围、网络权限和生命周期如何定义 | 复用现有Agent loop，临时Context按Session隔离；受限动作/等待，Abort和stop释放资源；不默认开放任意JS、凭据导入或上传下载，子进程不是Sandbox |
| Subagent批量与后台能力 | 是否需要显式batch/scope、后台或多Turn执行；届时明确顺序、错误/取消和资源边界 | Child原始历史不进入Parent、结果有界。恢复、运行中Child交互、team和共享预算需另定范围 |
| Built-in 模型级输出预算 | 单独评估是否移除 `config.json` 中的每模型 `outputTokenLimit` 默认值。先核对已有配置的依赖、移除后的协议默认行为和旧配置处理方案，再决定是否修订 [ADR-016](../decisions/adr-016-unified-builtin-llm-provider.md#decision) | 不把表单简化当成移除依据；单次请求的上限、Model Test 的短输出限制和 Anthropic 协议默认值不在移除范围内。不能把 `maximumOutputTokens` 自动当作请求上限 |

## 启动条件

先选定一个有实际需求的问题，重新核对源码、当前架构和现行Spec，再按
[开发流程](../governance/development-workflow.md)形成owner接受的Plan/Specification，
明确范围、验证与替代本清单的内容后再实现。本页不授权安装依赖、运行Spike或调用模型。

旧长稿保留在Git历史，不再复制为平行设计文档。
