# Smart Approval：跨平台 Node 命令解析路线

> - **Status:** Non-authoritative primary-source research
> - **Date:** 2026-11-26
> - **Authorization:** 核验可复用路线；尚未安装/运行新parser，不授权产品依赖或权限改变
> - **Related:** [暂停的原生Parser方案](../changes/archive/smart-approval-evaluation/metadata-pipeline-spike-specification.md)、[规则优先结果](../changes/archive/smart-approval-evaluation/rules-first-spike-results.md)

## 1. 结论

**目前确认两种值得比较的Node路线：OpenCode的自包含TypeScript scanner，
以及 `@vscode/tree-sitter-wasm@0.3.1` 预编译包。**
前者不需要额外parser运行库，但约104.7KB/2586行源码仍有维护与语义适配成本，
还未在本项目运行；不能把“无runtime imports”说成拿来就能安全批准命令。
后者一个包内包含引擎与Bash/PowerShell预编译grammar。
它有望在Node进程内解析，不依赖Windows系统PowerShell，
也不需要安装Python、Rust/Go工具链或自己编译grammar。
不是零新增依赖；当前my-agent未安装该包，是否试用须由owner确认。

前提仍是：AST只识别结构，不证明命令安全。
必须按已接受的低风险形态、每段参数和完整覆盖判断；
syntax error/missing/recovery、动态内容/未覆盖节点转人工。
不是引入parser后就允许任意脚本、Shell管道或未知程序。

## 2. 从其它 Agent 能直接借鉴到什么

| 路线 | 已核验的事实 | 对本项目的实际价值 |
| --- | --- | --- |
| Codex | 当前固定源码生产路径为Rust tree-sitter；原生PS子进程parser仅cfg(test) oracle | 借鉴保守CST lowering、完整source coverage、ERROR/missing/未知节点不猜测；不能直接把Rust模块当Node库 |
| Claude Code | 官方文档明确PowerShell AST与每个子命令独立检查 | 借鉴每段约束都满足，不让安全首段覆盖危险后段；文档不是可直接复用的Node实现 |
| OpenClaw Bash路径 | 已有 `web-tree-sitter` + `tree-sitter-bash.wasm`，Node内按需加载/缓存parser，用于Bash命令解释/结构提取 | 确实采用同类WASM语法前端；不是只靠手写字符串分词，也不是解析成功就证明无害 |
| OpenClaw Windows路径 | TS分析器将未引用 `\|`、重定向等视为unsupported；argv入口接受已分词数组 | 不能把Bash WASM能力推广为已有PowerShell/CMD统一解析，复制Windows路径也不能恢复我们六条PS管道 |
| OpenCode当前权限路径 | 固定源码中ShellParse调用自带ShellScan.scan / scanPowerShell，再构造权限请求，不是把AST当安全判决 | 独立scanner无runtime imports，可能不加parser包复用；不是把整个Effect/权限框架搬来，也非完整语言安全证明 |
| VS Code预编译包 | 同一发布包提供JS/WASM引擎和Bash/PowerShell grammar，无runtime dependencies字段 | 一个潜在共享Node解析引擎，不必每种Shell再启动系统解释器或装一套SDK |

OpenClaw源码：
[Windows分析器](https://github.com/openclaw/openclaw/blob/c2ac7407ebabf90aa6de9e04f39212a3790b604b/src/infra/windows-shell-command.ts)、
[argv入口](https://github.com/openclaw/openclaw/blob/c2ac7407ebabf90aa6de9e04f39212a3790b604b/src/infra/exec-argv-analysis.ts)；
MIT。这些模块还引用其normalization/command resolution，不能声称只拷一个函数就复用了完整审批。

补充核验：同一revision的
[package.json](https://github.com/openclaw/openclaw/blob/c2ac7407ebabf90aa6de9e04f39212a3790b604b/package.json)
列 `web-tree-sitter 0.27.1`，
[实际加载代码](https://github.com/openclaw/openclaw/blob/c2ac7407ebabf90aa6de9e04f39212a3790b604b/src/infra/command-explainer/tree-sitter-runtime.ts)
调用 `Parser.init()` 和 `Language.load(require.resolve("tree-sitter-bash/tree-sitter-bash.wasm"))`，
缓存parser并限制输入大小/解析时间。因此回答“OpenClaw是否也用这种技术”是
**是，Bash路径确实使用Tree-sitter/WASM**。此前只检查Windows路径不足以概括整个OpenClaw。
它使用的包不是本报告建议的微软聚合包，不能把相同技术路线说成相同依赖/同样覆盖范围；
也没有据此确认OpenClaw已用PowerShell grammar解析Windows命令。

### Copilot / Claude / Codex / OpenCode的证据边界

| 产品 / 本次核验范围 | 确认到的实现 | 不能据此推断 |
| --- | --- | --- |
| Codex固定开源快照 | Rust tree-sitter用于Bash/PowerShell静态lowering，复杂/未知保持opaque；argv规则另行处理 | 不是Node/WASM部署，也不是语法正确自动批准 |
| Claude Code官方文档 | PowerShell AST逐command检查；Bash复合/嵌套/危险flag与规则匹配 | 未核实它具体使用Tree-sitter、WASM或哪个内部库；不使用泄露/逆向文章作证据 |
| GitHub Copilot CLI/SDK | 官方确认既有权限/规则先于eligible请求的模型review；公开CLI repo主要是文档/分发反馈 | 不能据公开规则或SDK接口声称CLI内部使用Tree-sitter；也不把其它GitHub项目实现算成CLI源码 |
| OpenCode固定开源快照 | core的portable TS scanner直接供ShellParse/权限请求使用；opaque错误不能变成无条件授权 | 不能用旧版Tree-sitter文章概括当前权限路径；其它组件仍有parser依赖不等于权限判断使用 |

OpenCode revision `bcd14570020e0619aaf450bbe974898e12cadebb`（core package2.4.1快照）：
[scan.ts](https://github.com/anomalyco/opencode/blob/bcd14570020e0619aaf450bbe974898e12cadebb/packages/core/src/shell/scan.ts)、
[parse.ts](https://github.com/anomalyco/opencode/blob/bcd14570020e0619aaf450bbe974898e12cadebb/packages/core/src/shell/parse.ts)、
[permissions.ts](https://github.com/anomalyco/opencode/blob/bcd14570020e0619aaf450bbe974898e12cadebb/packages/core/src/shell/permissions.ts)。
扫描入口有Bash/Posix/Zsh dialect与PowerShell，返回scanned/opaque，不返回safe/approved。
`scan.ts` Git blob `d930faa5c8887704dad373aa4c56a7a4dba4c5b9`，
104,738 UTF-8 bytes / 2586行，无runtime import声明，仓库MIT；
上层parse/permission仍依赖Effect与项目其它模块，不能把整层声称为零依赖组件。
本轮只读源码与版本，未复制/运行此scanner，也未确认其对CMD的语义支持。

Copilot相关的另一个公开项目
[GitHub Agentic Workflows parser spec](https://github.github.com/gh-aw/specs/bash-command-parser-specification/)
是明确限定的轻量命令identifier recognizer，非完整POSIX parser；
它要求解析结果不能当安全/权限证明。它是gh-aw的SDK permission集成，
不是Copilot CLI内部实现证据，也不能代替PowerShell/CMD grammar。

Codex源码：
[production/test边界](https://github.com/openai/codex/blob/af71942309704997f4bdc86c020717646423c080/codex-rs/shell-command/src/command_safety/mod.rs)、
[PowerShell lowering](https://github.com/openai/codex/blob/af71942309704997f4bdc86c020717646423c080/codex-rs/shell-command/src/command_safety/powershell_tree_sitter.rs)；
Apache-2.0。比如明确拒绝parse recovery、未覆盖语法和不能完整覆盖输入的情形；
后续可用作检查清单，不未经测试逐行翻译为JS并声称安全等价。

[Claude PowerShell文档](https://code.claude.com/docs/en/permissions#powershell)的alias/每段行为，
不自动成为我们自己的实现能力；实际符号绑定与参数范围仍需验证。
本轮只借鉴公开机制，没有复制上游parser源码到产品，也没有执行其构建/安装脚本。

## 3. 一个包的具体证据

候选固定为：

- package `@vscode/tree-sitter-wasm` version `0.3.1`；
- [对应仓库commit](https://github.com/microsoft/vscode-tree-sitter-wasm/tree/78c97c860ddd965b9617f0e30962ad1da08c4c91)
  `78c97c860ddd965b9617f0e30962ad1da08c4c91`（tag v0.3.1）；
- [发布package.json](https://unpkg.com/@vscode/tree-sitter-wasm@0.3.1/package.json)：
  main为 `wasm/tree-sitter.js`，无runtime dependencies字段；
  devDependencies是发布者构建时使用，不是我们需要安装的Python解释器等环境；
- [实际发布文件列表/size/SRI](https://unpkg.com/@vscode/tree-sitter-wasm@0.3.1/?meta)，
  不仅是“源码能编译”；已确认两个grammar均在发布包中。

| 实际发布文件 | Bytes | SHA-256 SRI |
| --- | ---: | --- |
| wasm/tree-sitter.js | 168,729 | `sha256-h09KN8S+3e8E2Ouajb0opltjER8tISOjj9P1Mz7gRt0=` |
| wasm/tree-sitter.wasm | 206,218 | `sha256-OjGvcG/99KcRawZM3UmI32eRgjKYYVAJ/FtrzL1CkJs=` |
| wasm/tree-sitter-powershell.wasm | 989,619 | `sha256-VVJu3TVF+354/4jDndYX2LPAOh0aiCCf/+XGTHx8hQA=` |
| wasm/tree-sitter-bash.wasm | 1,380,769 | `sha256-oU6e2ICyw/Fs0Ax5bDjSN6PpsCi97FtDFcdpduZ7Aco=` |

四文件合计 **2,745,335 bytes（约2.62MiB）**，只是所需JS/引擎/两个grammar数据，
不含许可、类型和项目自己的安全分类逻辑。
整个npm包还带其它语言grammar，发布文件未压缩合计
**22,082,102 bytes（约21.06MiB）**；不能把选中载荷说成完整npm安装体积，
也不把文件体积当Node RSS或加载时间。
本轮没有下载tarball，实际压缩包大小与运行成本未测。

[构建清单](https://github.com/microsoft/vscode-tree-sitter-wasm/blob/78c97c860ddd965b9617f0e30962ad1da08c4c91/build/main.ts)
有Bash与固定PowerShell grammar来源；已发布消费者不需要执行其Rust/emsdk构建脚本。
main所用UMD包装的[构建代码](https://github.com/microsoft/vscode-tree-sitter-wasm/blob/78c97c860ddd965b9617f0e30962ad1da08c4c91/build/compileTreeSitterWasm.ts)
明确处理Node的 `__filename` / `require` 路径，支持其作为Node候选的依据；
仍未实际验证本机Node24加载API、WASM定位/ABI和parser输出。
同仓库cgmanifest/构建引用的tree-sitter版本描述存在差异，
下一次应核验实际固定发布字节和运行ABI，不仅依据某一个版本字符串推断兼容。

包/引擎为MIT，已读包许可及PowerShell grammar的
[Airbus CERT MIT许可](https://github.com/airbus-cert/tree-sitter-powershell/blob/9379c77984af1f3d3d7e3cc5e897de3496725280/LICENSE)，
Bash grammar的[MIT许可](https://github.com/tree-sitter/tree-sitter-bash/blob/v0.25.0/LICENSE)。
后续如保留/分发文件，须保留相应归属/通知，不因外层包MIT忽略各grammar许可。

## 4. 跨平台与Shell范围不是一回事

这条路线的设计是：在任意受支持Node平台进程内运行WASM，
用PowerShell grammar分析PowerShell文本，不需要本机安装PowerShell。
Bash同理，不代表会执行输入，或依赖本机Bash程序。
本轮没有运行Windows/Linux/macOS三平台测试，因此是技术路线判断而非已验证平台保证。

该包的构建/发布清单**没有CMD grammar**。
不能用Bash或PowerShell的引号、展开、控制流规则代替CMD。
CMD继续保留已有保守单命令子集，复杂/不确定时人工；
不要为了“全Shell覆盖”再加第三个语言运行时或随意解析器。

即使解析成功也不意味着效果明确；例如一个合法脚本文件调用仍不知道文件内容。
凭据source、未知脚本/hook/package、有损git、资源/Tool硬限制必须单独保留。
原支持范围没有因本轮调研自动扩大。

## 5. 其它路线为何不优先

| Candidate | 事实 / 局限 |
| --- | --- |
| 原生PowerShell Parser | 无额外环境时仅能借用Windows系统安装；外部进程成本/生命周期及跨平台依赖不合适，已停止未执行原型 |
| 裸web-tree-sitter + 单独grammars | 官方支持Node/WASM，但需单独准备兼容grammar，组合来源/ABI需要额外管理；不如先核验同包产物 |
| @questi0nm4rk/shell-ast | manifest为Node>=18、Go-WASM预构建方案，但只列Bash/POSIX/mksh，无PowerShell；MPL-2.0，不是当前六条PS管道的直接解法 |
| OpenClaw TS静态Windows lexer | 有参数/安全机制可借鉴，但本次固定版本也拒绝pipeline，不能凭其成熟项目身份宣称满足我们的缺口 |

[web-tree-sitter文档](https://github.com/tree-sitter/tree-sitter/blob/master/lib/binding_web/README.md)
明确grammar ABI与旧dynamic-linking格式的兼容风险；
[shell-ast manifest](https://github.com/Questi0nM4rk/shell-ast/blob/main/package.json)
仅作为筛选依据，不下载/执行或对其安全质量作全面结论。

## 6. 下一步建议与当前边界

补充OpenCode当前源码后，优先顺序应调整为：
先评估独立复用其portable scanner是否能保持opaque/完整输入边界，
不引入Effect/整个Agent框架；若维护/语义适配成本不合适，
再考虑下述单WASM包Spike。两条都只是候选，均未获得产品采用许可。

若owner接受**仅一项临时parser依赖**，先在独立会话目录做小Spike：

1. 固定0.3.1与实际文件hash，使用预编译包，不运行上游构建/安装脚本；
   不改my-agent依赖清单或全局registry/TLS配置。
2. 现有Node进程内加载PowerShell/Bash grammar，确认CJS/API/ABI与ERROR/missing处理，
   记录冷加载、解析时间、RSS，先不作产品包体裁剪或建设服务。
3. 先跑已冻结24条结构契约及六旧metadata正例，再确定是否值得编写
   窄范围的lowering/profile；动态/未知语法不猜安全，不泛化为任意脚本可批准。
4. Bash只核验解析可用性，CMD不扩展，真实model forward仍可为0。
   新规则支持与实际批准仍需独立验收，不把parser smoke当安全通过。

当前只完成公开源码、发布文件清单、依赖/许可核验：
**没有安装新包、下载WASM、运行parser、改规则或产品。**
官方npm metadata URL的TLS/transport请求失败；没有关闭证书校验、
改registry或伪称npm安装成功。发布文件核验使用公开版本固定的UNPKG元数据，
不以CDN元数据代替之后的实际字节/hash检查。
若owner坚持零新增依赖，本轮应停止在这个结论，保留原人工边界，
不能用手写全Shell parser或Windows-only runtime绕过要求。
