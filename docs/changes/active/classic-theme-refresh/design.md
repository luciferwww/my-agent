# Classic Theme Refresh

> Status: Proposed design; not approved for Delivery
> Date: 2026-12-07
> Revision: 07 — switch the accent from deep green to blue and split success from action
> Revised from: 06 — add the Strata dark reference in §3.4; delivery scope unchanged
> Revised from: 05 — add the Strata reference comparison in §3.3; visual decisions unchanged
> Revised from: 04 — direct singleton Tools; groups only for multiple sibling calls
> Classification: Documentation now; bounded Client presentation change after design approval
> Preview: [Static visual prototype](mockup.html)

## 1. Requirement and scope

Owner confirmed:

- Redesign the existing default Classic theme, rather than adding a theme.
- Focus on colors, typography including Chinese support, and chat-flow presentation.
- 展开的工具项不需要卡片边框、不占用全宽，状态最多紧跟标题。
- 图标复用项目已有的 `@lucide/vue`，不自绘、不新增图标依赖。
- 单个工具调用（无并列调用）不显示分组，直接显示工具操作行。

设计方向：借鉴 Strata 的连续浅灰阅读面、舒展字体和轻量执行列表，
保留 my-agent 的产品身份与现有交互。不是复刻 Strata 的完整产品布局。

本稿只提出设计，不授权生产代码修改，也不表示功能已实现或已验证。
Owner 认为第一稿与参考图差距过大；本版取代第一稿的白色卡片式方案。
字体来源确认已取消，本次不下载或引入字体，不声称已确定 Strata 的原字体。

### In scope

- Classic 的语义配色、中文/英文混排字体、字号、行距、圆角与轻阴影。
- 用户消息、Assistant 正文、Thinking、Tool Group、工具操作行、
  递归 Child、审批和异常状态的视觉层级。
- 输入区、现有侧栏及设置界面的配色一致性；保留控件归属和入口。
- 除明确的“单项免分组”展示规则外，不改变已有执行折叠时机、事件顺序和会话逻辑。

### Non-goals

- 不新增右侧文件/网页预览、Workspaces、Tasks、文件卡片或新的导航功能。
- 不调整 WebSocket、Runtime、Session、History、审批或附件协议。
- 不移动模型/推理控制到标题栏，不移动侧栏权限控制到输入区。
- 不新增主题 ID、用户配置、字体下载、UI 框架或图标依赖。
- 不做 UI 全量汉化。中文支持指用户内容的排版与字体回退。
- 不实现新的过程摘要、耗时统计、聚合成功状态或自动折叠策略。
- 不纳入另一个进行中的 Image Attachments Change。

## 2. Workflow and implementation evidence

流程依据是 [Development Workflow](../../../governance/development-workflow.md)。
保持既有行为与边界时，视觉改造按 Small Change 处理，无需人为新增 ADR、
Module Spec 或 Spike。本 Change 用一份设计记录范围、步骤与验收，不再拆分
重复的 Plan/Specification。“单项免分组”是 owner 明确要求的 Client 展示行为调整，
不是仅靠 CSS 隐藏标题；Delivery 时需同步渲染、已有回归用例与稳定契约中的相关展示说明。
本稿不改写当前实现事实或稳定契约。若进一步改变调度、协议或预览功能，先重新分类。

当前证据：

| Evidence | Implication |
|---|---|
| [Theme owner](../../../../extensions/websocket-channel/client/src/client/theme.ts) | 默认 `classic`；另有 `botanical`；偏好键为 `my-agent.theme` |
| [Client entry](../../../../extensions/websocket-channel/client/src/main.ts) | Vue mount 前应用主题，不需要新增初始化路径 |
| [Application composition](../../../../extensions/websocket-channel/client/src/App.vue) | 侧栏、会话、输入、审批、设置共用一棵组件树 |
| [Styles](../../../../extensions/websocket-channel/client/src/style.css) | Classic 使用基础样式；Botanical 叠加覆盖，修改基础规则可能影响 Botanical |
| [Message renderer](../../../../extensions/websocket-channel/client/src/components/MessageItem.vue) | 已有分组、详情、递归 Child、同 Turn 头部抑制及状态字段 |
| [Channel architecture](../../../architecture/channels.md) / [stable contract](../../../specifications/channel.md#bundled-websocket-tool-readability) | 主题仅展示；工具标题、顺序及身份有既有契约 |

浏览器观察：共享页面当前显示 Classic，但 WebSocket 正在重连。
这只能证明断线/空态的当前外观，不构成真实会话、审批或执行流程的验证。
静态稿中的内容全部是合成样例，不代表任何真实命令执行结果。

## 3. Visual direction

**正文优先，过程退后，异常明确。**

- 聊天正文和输入区使用同一浅灰底面；白色用于标题栏与必要浮层。
  新近景截图的本地像素统计显示，正文/输入区主色均为 `#F9FAFB`，
  标题栏主色为 `#FFFFFF`。其余色值为设计选择，不冒充精确取样。
- 蓝色只用于主要操作、选中态与焦点；绿色只表示成功，二者不再共用一个色相。
- 保留现有双栏骨架、桌面最大宽度与移动侧栏断点，不做三栏或全屏工作台。
- 聊天正文和输入区中心线对齐；宽屏阅读列目标最大约 `860px`，
  窄屏随容器收缩，不用固定最小宽度撑开页面。
- 静态稿只展示最大 `768px` 的聊天区域近景，便于与新截图同宽比较；
  这不是移除生产侧栏或更改生产响应断点。正文左右约 36px，窄屏约 20px。
- 侧栏仍保留 Sessions、新建、权限与 Settings；只统一字体、底色和细节。
- 聊天列内部不再画套层面板或工具卡片，过程与正文共享背景；
  不把“换主题”扩大为全局布局重写。

### 3.1 Proposed color tokens

当前候选值；只有上述底面与标题栏主色来自截图像素统计：

| Existing role / proposed token | Value | Use |
|---|---|---|
| `--bg` | `#F9FAFB` | 连续聊天底面与输入区 |
| `--panel`, `--panel-strong` | `#FFFFFF` | 标题栏、侧栏、弹层 |
| `--surface` | `#F3F4F6` | 用户气泡、次级控件 |
| `--surface-soft` | `#F4F6F8` | 必要的详情内容背景，不给工具行铺底 |
| `--border` | `#E1E7EF` | 轻量分隔和输入区描边 |
| `--border-strong` | `#CBD5E1` | 强调分隔 |
| `--text` | `#3F4248` | 正文与文件名 |
| `--muted` | `#6B7078` | 时间、说明、过程标题 |
| `--accent` | `#2B6CC4` | 主按钮、链接、焦点 |
| `--accent-strong` | `#22579F` | 主按钮 hover |
| `--accent-2` | `#EAF1FC` | 选中背景 |
| `--success` | `#177245` | 已成功的单个 Tool 状态 |
| `--success-soft` | `#E9F7F1` | 成功状态的浅底 |
| `--danger` | `#B42318` | 失败、拒绝 |
| `--warning` (local presentation addition) | `#945500` | 审批、中止、steered 标记 |

白字主按钮使用 `--accent`（白字约 `5.2:1`），空输入时 Send 使用真实的禁用灰，
不仍显示为主操作色。成功态独立使用 `--success` / `--success-soft`，
不再借用主色浅底，避免"可点击"和"已完成"读成同一个信号。

正文和状态小字要求对比度 `4.5:1`，键盘焦点要求 `3:1`。
薄描边不是已通过完整控件可访问性审计的声明；不为所有次级操作套深色边框。
不能只用颜色表达错误/中止，必须同时保留可见状态文字。

### 3.2 Typography, especially Chinese

UI 和正文共用本地无衬线回退，避免中英文来自风格冲突过大的字体：

```css
--font-ui: "Segoe UI Variable Text", "Segoe UI", "PingFang SC", "Microsoft YaHei UI",
  "Microsoft YaHei", "Noto Sans CJK SC", system-ui, sans-serif;
--mono: "Cascadia Code", "Cascadia Mono", "SFMono-Regular", Consolas,
  "Noto Sans Mono CJK SC", "Microsoft YaHei UI", "PingFang SC", monospace;
```

- Windows 使用 Segoe UI 与微软雅黑回退；macOS 回退苹方；
  Linux 优先使用已安装的 Noto CJK 或系统回退。
- 不假定用户安装了某个商业/第三方字体，不请求 Google Fonts/CDN。
- 仅凭位图不能确认字体名。当前系统字体回退是未定稿的近似，不承诺
  与 Strata 相同的圆润字形；若后续采用自带字体，需要重新确认来源和许可。
- 正文、角色、按钮和时间不使用等宽字体；仅路径、代码、JSON 和 ID 使用等宽。
  中文代码注释允许字体回退，不承诺所有系统中英文等宽单元严格对齐。
- 中文正文不使用负字距或强制 uppercase，`letter-spacing: normal`。
- 中文普通段落正常换行；长 URL/标识符允许必要断行；
  代码块、表格在自身内部横向滚动，不撑开会话列。

| Role | Size / line-height | Weight |
|---|---|---|
| Assistant / user 正文 | 桌面 `17px / 28px`；窄屏 `16px / 27px` | 400 |
| textarea | `16px / 28px` | 400 |
| 会话区标题 | `14px / 1.5` | 600–650 |
| 消息内二级标题 | `17px / 1.5` | 600 |
| 侧栏、按钮、Tool 操作行 | `13px / 1.5`；工具行高约 28px | 400–600 |
| Thinking、说明、时间、状态 | `12px / 1.6` | 400–500 |
| 代码与 Tool 结果 | `13px / 1.65` | 400 |

中文验收样例必须包含长段落、中文标点、`WebSocket`、`IPv6`、
Windows 路径和中文代码注释。仅验证英文 Lorem ipsum 不算通过。

### 3.3 Reference comparison: Strata

> 本节记录参考来源与主动偏离，不改变 §3.1、§3.2 的选择，也不构成像素级复刻要求。
> 对照基于 2026-12-13 的 Strata `main` 分支：`app/host/src/styles/kit/tokens.css`
> 与 `app/host/src/styles/app.css`。

Strata 的 token 文件自述 "Derived from the Gainsty design system"；其浅灰基底
与绿色属于 Tailwind gray-50 / emerald 语系。my-agent 只借鉴连续阅读面、排版
呼吸感和轻量执行列表，不复刻其产品布局、组件实现或字体。

| Role | Strata | Proposed | 关系 |
|---|---|---|---|
| 阅读底面 | `#f9fafb` | `#F9FAFB` | 完全一致 |
| 面板/标题栏 | `#ffffff` | `#FFFFFF` | 完全一致 |
| 次级面 | `#f7f7f7` | `#F3F4F6` / `#F4F6F8` | 近似 |
| 描边 | `#dee5ee` | `#E1E7EF` | 近似 |
| 正文 | `#221e1f` | `#3F4248` | 主动变浅 |
| 次要文字 | `#6f6f6f` | `#6B7078` | 近似 |
| 主色 | `#10b981` | `#2B6CC4` | 改用蓝色，见下方偏离说明 |
| 主色 hover | `#0c8a60` | `#22579F` | 随主色加深 |
| 主色浅底 | `#ecfdf5` | `#EAF1FC` | 蓝调浅底，不再是薄荷绿 |
| 危险色 | `#e0283f` | `#B42318` | 主动加深 |
| 警告色 | `#8a5a00`（derived） | `#945500` | 近似 |
| 圆角 | 8 / 14 / 20 / 24 / pill | 8px 基础；气泡 12px；输入区 22px | 同节奏，取值不同 |
| 字体 | 自托管 GT Walsheim Pro | Segoe UI / 苹方 / 雅黑 / Noto 回退 | 主动不使用 |

刻意对齐：

- 聊天正文与输入区共用的连续浅灰底面，以及白色标题栏/浮层。
- 轻描边、小圆角、弱阴影，不用厚重卡片分层。
- 工具行无外框、无铺底、状态紧跟标题。

刻意偏离的原因：

| 偏离 | 原因 |
|---|---|
| 主色由绿改蓝 `#2B6CC4` | Strata 的 `#10B981` 作为白底文字约 `2.5:1`，达不到 `4.5:1`；而加深成深绿后又会和"成功"共用同一色相。改用蓝色把"可执行动作"与"已完成"拆开，绿色只留给成功态 |
| `#221E1F` → `#3F4248` | 降低长时间阅读的硬对比，同时保留文本对比度余量 |
| 不引入自托管字体 | GT Walsheim Pro 为商业字体，需要授权；本 Change 不下载字体、不引入 CDN，中文回退到系统 CJK 字体 |
| 圆角取值不同 | 沿用现有气泡与输入区骨架，不引入 Strata 的整套半径刻度 |
| 无右侧面板、Workspaces、Tasks、dark classic | 本 Change 只重刷 Classic；不改变双栏骨架、导航和主题选择 |

风险与约束：

1. **字形差异**：参考图的观感很大程度来自 GT Walsheim Pro 的几何字形。
   系统字体只能做到方向一致，不承诺字形一致。若未来追求字形对齐，需先确认
   字体授权、打包方式与中文回退，再重新走设计确认。
2. **资产与许可**：不复制 Strata 的字体文件、CSS 或 React 组件；只记录可
   独立推导的 token 值，避免把第三方设计系统资产带入仓库。
3. **验收口径**：不把 Strata 截图作为像素基线。验收以 §3.1、§3.2 和第 4 节的
   token、排版与展示规则为准；只要求中英文混排可读、层级与行距一致。
4. **暗色范围**：Strata 有完整 dark token；本 Change 不新增 Classic dark，
   也不改变现有主题 ID、默认值和 `my-agent.theme`。如需要，另立 Change。

### 3.4 Dark reference: Strata (reference only, not in delivery scope)

> 状态：参考记录，未批准实现，不改变 §5 的边界、§6 的验收或本 Change 的
> Non-goals。若决定实现暗色，必须先选择下面的外观模型并另立 Change，
> 或由 owner 明确扩大本 Change 范围。静态稿 [mockup.html](mockup.html)
> 已加入 Light / Dark 切换，只用于评审参考。

Strata 的暗色不是把浅色反相，而是重新给一组低彩度面 + 高亮绿；
本 Change 采用其面层与文字取值，但主色跟浅色一样改为蓝色：

| Role | Strata dark | Proposed candidate | 说明 |
|---|---|---|---|
| 阅读底面 | `#0e1113` | `#0E1113` | 与浅色 `#F9FAFB` 对应的连续底面 |
| 面板/标题栏 | `#161a1d` | `#161A1D` | 白色 chrome 的暗色对应 |
| 次级面 | `#1d2226` | `#1D2226` | 用户气泡、次级控件 |
| 详情面 | `#22272c` | `#22272C` | 代码/详情背景 |
| 描边 | `#2a3036` | `#2A3036` | 轻分隔 |
| 强调描边 | —（未单独定义） | `#3A424A` | 需按焦点/边界场景重新验证 |
| 正文 | `#eef1f3` | `#EEF1F3` | 避免纯白刺眼 |
| 次要文字 | `#8e979f` | `#8E979F` | 约 `6:1` on `#161A1D` |
| 主色 | `#34d399` | `#6AA8E6` | 暗底上约 `7.5:1`；主按钮使用它 |
| 主色 hover | `#4ade80` | `#8CC0F0` | — |
| 主色浅底 | `rgba(52,211,153,.12)` | `rgba(106,168,230,.14)` | 选中/Running 底 |
| 主色上的文字 | `#052e20` | 新增 `--on-accent: #08182B` | 亮蓝底上用深色字，不用白字 |
| 成功色 | 同上（未拆） | 新增 `--success: #34D399` / `--success-soft` | 成功与主操作拆成两个色相 |
| 危险 | `#ff5a6e` | `#FF5A6E` | 约 `6:1` on `#161A1D` |
| 警告 | `#f5b53d` | `#F5B53D` | — |
| 焦点 | `#7b93ff` | `#7B93FF` | 与蓝色主色同为冷色，需按焦点场景重新检查可分辨度 |
| 代码块 | `#0a0c0e` / `#e6e9ec` | 同值 | 两种外观下代码块都保持深底 |

需要保留的暗色特征：

- 面与面之间只靠 `1–2` 级明度差和细描边分层，不靠阴影与卡片。
- 主色在暗色下可以变亮；浅色下的 `#2B6CC4` 不应直接复用到暗色。
- 错误、警告、审批、中止继续用文字 + 颜色双编码，不依赖颜色单独表达。
- 图片、KaTeX、代码块、附件预览需要在暗底下重新检查边框与背景。

外观模型必须先选一个，不能直接加第三套 `data-theme` 值了事：

| 选项 | 做法 | 优点 | 代价 |
|---|---|---|---|
| A. 外观轴（推荐） | `<html data-theme="classic" data-appearance="light\|dark\|system">`，新增 `my-agent.appearance` | 与主题正交；可跟随系统；以后 Botanical 也能复用 | 需要改 `theme.ts`、Settings、初始化与测试；需定义 Botanical 暗色或明确只让 Classic 支持 |
| B. 第三主题 ID | `ThemeId = 'classic' \| 'botanical' \| 'classic-dark'` | 改动最小 | 主题与外观耦合；以后会出现 `botanical-dark`；无法跟随系统 |
| C. CSS `light-dark()` | 用 `color-scheme` + `light-dark()` 写 token | 无需 JS 切换 | 现有覆盖式 CSS 难迁移；WebView 兼容性需验证 |

若选 A，实现前必须确认：

1. **首屏无闪烁**：当前主题在 [main.ts](../../../../extensions/websocket-channel/client/src/main.ts)
   挂载前应用，暗色还需要在样式加载前决定，或在 `index.html` 加一段
   只读 localStorage 的内联脚本；不得引入 CDN。
2. **系统跟随**：`system` 使用 `prefers-color-scheme`，用户显式选择优先；
   切换系统外观不重连、不清除会话。
3. **持久化**：新增键与现有 `my-agent.theme` 分离；无偏好、无效偏好回退
   `system`，不迁移或重写旧主题偏好。
4. **选择界面**：Settings 的 Theme 选择旁增加 Light / Dark / System，
   不改变现有 Classic / Botanical 选项语义。
5. **验收**：正文与状态文字 `4.5:1`、焦点 `3:1`；中文混排、代码块、
   审批、附件、KaTeX 在暗底下均需实机检查；不把 Strata 截图当像素基线。

## 4. Chat-flow presentation

结构示意：

```text
                                       User · time
                       [浅灰气泡：中英文混排的请求]

[icon] Run node --version Succeeded  [一个调用，无分组层]

2 file reads, 1 search v            [现有分组开关]
  [icon] Read theme.ts Succeeded
  [icon] Read MessageItem.vue Succeeded
  [icon] Search for "data-theme" Succeeded

Assistant 正文、列表、代码、表格按原顺序继续，没有包住整段的外框。
[消息详情：角色、时间、Turn ID]

[Message：现有输入区，必要时由审批 deck 替代]
[Model / Thinking / Effort]       [Images] [Reset] [Send]
```

### 4.1 User and Assistant

- User：右对齐浅灰气泡、深色文字，`12px` 圆角，不用大面积强调色。
  保留图片/附件、steer 标记及现有 reasoning summary。
- Assistant：在连续浅灰底面直接排版，去掉每个 text segment 的气泡边框和重复留白。
  相邻正文段落保持自然阅读节奏，不合并不同消息或改变数据顺序。
- 当前视觉提案将角色、时间、Turn ID 放到回复末尾可键盘展开的详情，
  不丢弃字段、不采用 hover-only 访问。此项仍是 Proposed，未单独获得 owner 接受；
  实现前须随整体方案确认。同 Turn 去重和 steer/continued 等状态规则不变。
- 段落间距约 15px，列表按连续正文节奏排版；
  不把每条消息变成带投影的独立卡片。
- 近景稿展示一个已完成 Assistant 回复片段，不代表隐藏或删除用户消息。

### 4.2 Thinking and Tool Groups

- Thinking：轻量 disclosure 行；展开体以浅灰底或左侧细线与正文区分。
  内容继续按普通可换行文本呈现，不新增富文本解析。
- Tool Group：收起时是中性灰过程行，不再是厚重外框套多张黄色卡片。
  保留 `toolGroupTitle()` 的英文分类计数，不改为推断性的“已完成全部操作”。
- 一个调用直接显示工具行：没有分类计数标题、分组开关、分组容器或分组缩进；
  该工具自身的 Input/Result disclosure 仍保留。历史单项同样如此。
- 两个及以上同组并列调用才显示分组。继续使用现有同源 LLM-call 边界及相邻展示块，
  不把不同轮次的串行单调用合并，不计入文字、Thinking 或 Child 内部的工具数量。
  此处不通过时间重叠或当前 `running` 数量推测并发，调用完成后也不因此拆组。
- 流式初到一个调用时先直出；同一展示块出现第二项后再显示分组，
  不为等待未来调用而隐藏第一项，不预先显示“1 tool”分组。
  内部 Group 身份和逐项状态保持，不因增加展示容器而重置单项详情或 Child 展开。
- 不得仅隐藏分组标题：即使历史单项关联的内部 `group.expanded` 为 `false`，
  该工具行也必须直接可见，不能被旧分组折叠状态吞掉。
- 展开后直接列出轻量工具行；不要外层卡片、逐项矩形边框或逐项背景。
  层级最多用细虚线/缩进表达，不重复显示已有分组计数。
- 不增加假的耗时、进度百分比、token 数或文件 diff 统计。
- 对仍显示的多项分组，折叠时机、默认展开状态和用户手动展开的保持规则沿用现有实现。
  本稿不新增折叠组的聚合状态，也不改变失败后的自动展开行为。

### 4.3 Individual Tools and recursive Child

- 默认一行仅包含小图标、现有语义标题和可选的紧邻状态文字。
  图标约 14px，操作标题约 13px，行高约 28px，状态间距 6–8px。
- 整行按内容宽度排布（`fit-content` + `max-width: 100%`），
  标题不设置 `flex: 1`，状态不使用 `margin-left: auto` 推向右边。
  长标题仅在空间不足时截断，窄屏不把状态挤出视口。
- 状态不加胶囊底色或边框。成功、失败、中止均沿用这一轻量结构，
  不因为失败就重新画一张整行错误卡片。
- 点击某一工具行后才显示其已有 Input、Result 和完整结果入口；
  详情可用受限宽度的代码块，不让详情反过来把标题行拉满宽度。
- 继续复用已有工具标题投影；文件名可用轻量行内代码样式，
  但不为拆标题引入客户端参数猜测、第二套标题规则或协议字段。
- 状态映射保持已有值与文案：
  `requested` 中性；`running` 主色（蓝）文字；
  `success` 成功绿；`error` / `denied` 红；
  `approval` / `approval_unavailable` / `aborted` 琥珀；
  未知值中性且继续显示原有未知状态文本，不伪装成成功。
- Child 沿用内嵌递归关系，用一条浅色左侧引导线表达层级；
  不提升成顶层消息、不引入右侧面板、不改变 Root/Child 边界。
- Child 标题同样无卡片、按内容宽度展示；其展开独立于 Tool Input 的展开。
- 深层缩进保持克制，窄屏递减到约 8px；代码/结果滚动限定在自身内部。

### Icon mapping

复用 [WebSocket Client 已有依赖](../../../../extensions/websocket-channel/package.json)，
生产实现使用命名组件导入，不用图标字体、CDN 或自绘 SVG：

| Meaning | Existing Lucide export |
|---|---|
| 文件读取 | `BookOpen` |
| 搜索 | `Search` |
| 命令执行 | `Terminal` |
| Child / task | `GitFork` |
| 消息详情 | `Ellipsis` |
| 附件入口 | `Plus` |
| 发送 | `Send` |
| 展开/收起、选择器 | `ChevronDown` |

工具图标约 14px，常用操作约 16–18px，线宽 1.5，继承文字颜色。
已有文字标签足以表达含义时，图标使用 `aria-hidden`；纯图标入口保留可访问名称。
静态 HTML 为离线评审保留这些组件本地渲染后的 SVG 几何及许可声明，
不是生产端的第二套图标实现。

### 4.4 Approval, errors and interruption

- 待审批 deck 继续替代输入表单，不和一个可发送的输入框同时出现。
- 审批 deck 用中性面板底色，琥珀只保留为 3px 左侧轨道；
  标题与 `n / m` 计数同为中性色，命令、目标、来源、原因和 Details 保留。
  大面积琥珀底色会和冷灰主色冲突，在暗色下更会变成浑浊的橄榄色；
  琥珀标题则让"注意"落在文字层级上，与轨道重复，因此两者都不采用。
  Allow、Deny、Stop 的文字与原有顺序、权限及断线禁用逻辑不变。
- Tool 失败/拒绝为红色，`Aborted` 为琥珀色，不用“绿色 = 所有终态”。
- 断线 banner、History 错误/重试、steered/continued 和来源不可用状态继续可见。
  不为了清爽隐藏错误，不增加成功形状的 fallback。

### 4.5 Composer and motion

- 输入区与正文同底色，约 22px 圆角（窄屏约 18px），细边框与柔和阴影；
  textarea 内部不再套一个强边框框，次级控制也不逐个描边。
- 保留 Message 可访问标签、现有键盘语义、附件入口、Reset、Send/Steer/Stop。
  模型与推理选择仍在输入区底部，权限仍在侧栏。
- 窄屏控件自然换行，保留页面现有 `980px` / `640px` 响应边界。
- focus-visible 使用明确的主色轮廓；运行状态文字不随动画闪烁。
  遵从 `prefers-reduced-motion`，不为流式正文增加打字机或逐段入场动画。

## 5. Technical change boundary

实现优先限制在 [style.css](../../../../extensions/websocket-channel/client/src/style.css)：

1. 在 `html[data-theme='classic']` 下覆盖 token、字体和展示规则，
   包括已有全局规则中的硬编码颜色；不要直接改基础规则让 Botanical 意外继承。
2. 复用现有组件和命名。如确需增加工具图标或末尾元数据 disclosure，只改相关模板；
   元数据 disclosure 是待确认的展示提议。不复制组件树，不增加持久化状态，
   不改变 Tool Group、Thinking 或 Child 的内部生命周期/展开状态规则。
   渲染器依据已有展示块的工具项数量决定是否显示 Group wrapper/header；
   单项绕过 Group 的可见性门控，仍复用同一工具详情渲染，不复制另一套工具模板。
3. 保留 `ThemeId`、默认值、初始化顺序、`my-agent.theme` 和 Settings 选项。
   无偏好、无效偏好、显式 `classic` 都使用新版 Classic；
   显式 `botanical` 仍使用 Botanical，不写入新的偏好。
4. Settings 只继承正确的主题 token 与字体，不重做信息架构或增设配置项。
5. 不改 `conversation.ts`、History 合并、滚动锚点、Socket 或服务端代码。
   若 CSS/最小模板改动不足以实现目标，先报告证据并重新确认边界。

## 6. Proposed delivery and acceptance

### Delivery sequence after design approval

| Step | Work | Gate |
|---|---|---|
| 1 | 落 Classic token、中文排版及一条真实消息展示 | 最小相关测试及宽/窄浏览器检查，确认 Botanical 没有继承变化 |
| 2 | 在同一展示路径统一 Thinking、Tool、Child、审批、输入区 | 既有展示回归 + 状态/长内容/键盘检查 |
| 3 | 验收、同步必要用户说明和当前事实 | lint、Client build/asset audit、owner 视觉验收 |

### Acceptance matrix

- [ ] Classic 首屏无暖色渐变；白灰基底与蓝色操作色和静态稿方向一致。
- [ ] 中文长回答、混排、路径及中文注释可读；不依赖在线字体。
- [ ] `1440px`、`1024px`、`390px` 和 `200%` zoom 下，正文/审批/输入区不导致页面横向溢出。
- [ ] 正文与输入区对齐；长代码、表格和深层 Child 不撑开主列。
- [ ] 展开的工具行无边框/铺底、按内容宽度显示，状态紧随标题而非靠最右。
- [ ] 展开单项详情后标题仍保持紧凑；长标题与 320px 窄屏下状态不越界。
- [ ] 零工具无空分组；单项直出；同组两项及以上才显示摘要和分组折叠入口。
- [ ] 实时首项直出、第二项出现后分组；逐项详情和 Child 展开状态不重置。
- [ ] 历史单项即使内部 Group 已折叠仍可见；跨轮次的多个单项仍分别直出。
- [ ] Root 与 Child 独立判断单项/多项，不将 Child 数量算入 Parent 的分组。
- [ ] 除单项免分组外，流式、History、同 Turn 正文、Thinking、多项 Group 和 Child 顺序及折叠行为不变。
- [ ] 成功/失败/拒绝/中止/待审批/未知状态文字保留，状态对比度合格。
- [ ] Approval 保持输入替换、来源、命令、Details、计数切换和断线禁用。
- [ ] Enter/Shift+Enter、附件、Reset、Send/Steer/Stop、模型/推理选择及 Settings 可用。
- [ ] Tab/Escape、移动侧栏焦点管理、菜单层级、自动滚动/History 锚点无回归。
- [ ] 新浏览器/无效主题回退到 Classic；显式 Botanical 外观和会话状态不变。
- [ ] 切换主题不重连、不清除草稿/附件/会话，不迁移或重写既有偏好。

### Validation commands for implementation

先运行最小受影响的已有用例；如只改 CSS，不新增检查色值/字号常量的脆弱测试：

```powershell
npm test -- extensions/websocket-channel/client/src/components/MessageItem.test.ts extensions/websocket-channel/client/src/components/ComposerPanel.test.ts extensions/websocket-channel/client/src/client/client-core.test.ts
npm run lint
npm run build:client
npm run verify:websocket-client
```

再用运行中的真实客户端检查样例矩阵和 Botanical。只有协议/资源交付边界实际改变，
才扩展到相应 WebSocket/Host/package 验证；本设计不要求重启用户正在使用的服务。
新增测试仅针对实现确实引入的可观察行为；不复制已有折叠、路由、审批逻辑测试。
单项规则落地时应修改
[现有 MessageItem 用例](../../../../extensions/websocket-channel/client/src/components/MessageItem.test.ts)
中“首项即分组”“历史 singleton 分组”“singleton Parent 与多项 Child 都分组”
以及单项 Skill 计数标题等旧预期，复用这些用例覆盖新边界，不另加一套相反的重复断言。

### Design-only validation

静态稿仅演示配色、排版和 disclosure 外观；所有会话和状态均为合成数据。
它不连接 WebSocket、不读取文件、不发消息、不执行命令、不持久化偏好。
页面上切换“English / 中文 / States & approval”是稿件浏览工具，不是新增产品功能。
生产控件在稿件中禁用；仅截取聊天列，未实现完整导航交互。
默认打开一个 Tool Group 供 owner 直接查看本轮改动，代表手动展开后的静态快照，
并在其前放一个独立的单工具操作行，二者是不同批次的合成调用。
这不表示更改多项 Group 的默认折叠规则，也不验证实时从一项变成多项的运行行为。

本轮只验证文档链接、静态稿渲染、代表性色彩对比度与宽窄布局；
生产行为回归、Botanical 浏览器对比、真实流式/审批/字体跨平台检查尚未执行。

轻量工具行和 Lucide 图标检查：

- HTML 标签嵌套检查通过。
- 展开的三行工具在参考宽度下约 183–234px，可用空间约 676px，
  每行 28px 高，状态紧邻标题 7px；外框、背景、状态胶囊背景均为空。
- English / 中文 / 状态审批三个场景分别检查 `768px`、`390px`、
  `320px` CSS viewport：无页面或聊天容器横向溢出，状态未越界，
  工具行均为 28px 高，状态间距为 6–7px。
- 单项 Input/Result 展开时，标题仍约 183px，而详情可自然变宽；
  超长合成标题在上述三个宽度下可截断，状态仍紧邻且未越界。
- 上表八个 Lucide 导出均已从现有安装中成功渲染，不安装依赖。
- Revision 04 的静态对照在 `768px`、`390px`、`320px` 下确认：
  独立单项没有 Group 标题/缩进容器，仍有自身详情入口；
  三个并列项共用一个摘要，状态未越界，页面无横向溢出。
  收起多项分组不影响独立单项，单项 Input/Result 可正常展开。
  实时第一项到第二项的升级、历史状态合并仍待生产实现验证。
- 上述是静态稿检查，不冒充生产客户端验证、跨平台字体一致性或真实浏览器 zoom 验证。
