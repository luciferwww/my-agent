# Classic Theme Refresh

> Status: Approved for Delivery; implementation delivered; formal closeout pending
> Date: 2026-12-07
> Typography revision: 2026-12-16 — consolidate the prototype into four base font sizes and use 16px body text
> Scope revision: 2026-12-16 — replace Classic/Botanical with one Light/Dark design and System appearance
> Revision: 08 — record implementation delivery and focused validation; formal closeout pending
> Revised from: 07 — switch the accent from deep green to blue and split success from action
> Revised from: 06 — add the Strata dark reference in §3.4; delivery scope unchanged
> Revised from: 05 — add the Strata reference comparison in §3.3; visual decisions unchanged
> Revised from: 04 — direct singleton Tools; groups only for multiple sibling calls
> Classification: Documentation now; bounded Client presentation change after design approval
> Preview: [Static visual prototype](mockup.html)

## 1. Requirement and scope

Owner confirmed:

- Replace the Classic and Botanical visual themes with one design system that supports Light and Dark appearances.
- Replace the Theme selector with System / Light / Dark appearance selection. New users follow the system; existing `classic` and `botanical` preferences migrate to Light.
- Retain right-aligned user messages in a subtle neutral bubble in both Light and Dark appearances.
- Show the role and timestamp above user and Assistant messages; reveal the short Turn ID from the timestamp. Keep one Assistant header per Turn.
- Focus on colors, typography including Chinese support, and chat-flow presentation.
- 展开的工具项不需要卡片边框、不占用全宽，状态最多紧跟标题。
- 图标复用项目已有的 `@lucide/vue`，不自绘、不新增图标依赖。
- 单个工具调用（无并列调用）不显示分组，直接显示工具操作行。

设计方向：借鉴 Strata 的连续浅灰阅读面、舒展字体和轻量执行列表，
保留 my-agent 的产品身份与现有交互。不是复刻 Strata 的完整产品布局。

设计已获准进入 Delivery。本 Change 仍保持 active；本稿记录实现与有限验证结果，
不代替 owner 对完整验收矩阵的关闭确认。
Owner 认为第一稿与参考图差距过大；本版取代第一稿的白色卡片式方案。
字体来源确认已取消，本次不下载或引入字体，不声称已确定 Strata 的原字体。

### In scope

- Unified Light/Dark semantic colors, Chinese/English typography, font sizes, line heights, radii, and subtle shadows.
- System / Light / Dark appearance selection, persistence, system preference tracking, and migration from the retired Classic/Botanical preference.
- Remove the Classic/Botanical theme choice and the Botanical-only style overrides.
- 用户消息、Assistant 正文、Thinking、Tool Group、工具操作行、
  递归 Child、审批和异常状态的视觉层级。
- 输入区、现有侧栏及设置界面的配色一致性；保留控件归属和入口。
- 除明确的“单项免分组”展示规则外，不改变已有执行折叠时机、事件顺序和会话逻辑。

### Non-goals

- 不新增右侧文件/网页预览、Workspaces、Tasks、文件卡片或新的导航功能。
- 不调整 WebSocket、Runtime、Session、History、审批或附件协议。
- 不移动模型/推理控制到标题栏，不移动侧栏权限控制到输入区。
- 不新增主题 ID、字体下载、UI 框架或图标依赖；Appearance 是对现有视觉系统的显示模式选择。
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
| [Appearance preference](../../../../extensions/websocket-channel/client/src/client/theme.ts) | `system | light | dark` 偏好保存在 `my-agent.appearance`；旧 `classic` / `botanical` 值迁移为 Light 并移除旧键 |
| [Client bootstrap](../../../../extensions/websocket-channel/client/index.html) / [Client entry](../../../../extensions/websocket-channel/client/src/main.ts) | HTML 在首帧前解析外观；`main.ts` 在 Vue mount 前初始化系统偏好监听 |
| [Application composition](../../../../extensions/websocket-channel/client/src/App.vue) | 侧栏、会话、输入、审批、设置共用一棵组件树 |
| [Styles](../../../../extensions/websocket-channel/client/src/style.css) | Light 为基础 token，Dark 由 `data-appearance='dark'` 覆盖；不再有 Botanical 专属覆盖 |
| [Settings](../../../../extensions/websocket-channel/client/src/components/SettingsPanel.vue) | General 提供 System / Light / Dark，切换即时应用并自动保存 |
| [Message renderer](../../../../extensions/websocket-channel/client/src/components/MessageItem.vue) | 同 Turn 头部抑制保留；Turn ID disclosure 与单项免分组规则已实现 |
| [Channel architecture](../../../architecture/channels.md) / [stable contract](../../../specifications/channel.md#bundled-websocket-tool-readability) | 主题仅展示；工具标题、顺序及身份有既有契约 |

设计阶段的浏览器观察曾显示 Classic 外观和 WebSocket 重连；这只是当时断线/空态的观察，
不构成真实会话、审批或执行流程验证。静态稿中的内容全部是合成样例，
不代表任何真实命令执行结果。

## 3. Visual direction

**正文优先，过程退后，异常明确。**

- 聊天正文和输入区使用同一浅灰底面；白色用于标题栏与必要浮层。
  新近景截图的本地像素统计显示，正文/输入区主色均为 `#F9FAFB`，
  标题栏主色为 `#FFFFFF`。其余色值为设计选择，不冒充精确取样。
- 蓝色用于主要操作、选中态、运行态与焦点；红色用于失败/拒绝；成功、中止、审批和普通状态使用中性色并保留文字标签。
- 用户消息保留右对齐的浅灰/中性圆角气泡；Assistant 正文不加气泡卡片。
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
| `--accent-soft` | `#EAF1FC` | 选中和运行状态的浅底 |
| `--danger` | `#B42318` | 失败、拒绝 |
| `--danger-soft` | `#FFF4F2` | 失败、拒绝的浅底 |

白字主按钮使用 `--accent`（白字约 `5.2:1`），空输入时 Send 使用真实的禁用灰，
不仍显示为主操作色。成功、中止、审批和普通状态使用中性色；运行态使用蓝色，
失败/拒绝使用红色，避免状态仅靠颜色表达。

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
- 客户端所有滚动区域使用原型的细滚动条与透明轨道；Light 滑块为 `#cbd0d7`，
  Dark 为 `#3a424a`。
- 基础字号收敛为 `12 / 14 / 16 / 17px`；同层次通过字重、颜色和间距区分。
  行内代码继承所在文字的字号，不用相对比例另造字号；Markdown 标题按语义层级处理。

| Role | Size / line-height | Weight |
|---|---|---|
| Assistant / user 正文 | 桌面 `16px / 28px`；窄屏 `16px / 27px` | 400 |
| textarea | `16px / 28px` | 400 |
| 会话区标题 | `14px / 1.5` | 600–650 |
| 消息内二级标题 | `17px / 1.5` | 600 |
| 侧栏、按钮、Tool 操作行 | `14px / 1.5–1.6`；工具行高约 28px | 400–600 |
| Thinking、较长说明与 Tool 详情 | `14px / 1.7`（Thinking）；其他按上下文继承行高 | 400–500 |
| 时间、简短状态与辅助标签 | `12px / 1.6` | 400–500 |
| 代码块与 Tool 结果 | `14px / 1.65` | 400 |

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
| 警告色 | `#8a5a00`（derived） | 不设独立 token | 审批/中止用中性状态与文字，不额外引入黄色 |
| 圆角 | 8 / 14 / 20 / 24 / pill | 8px 基础；气泡 12px；输入区 22px | 同节奏，取值不同 |
| 字体 | 自托管 GT Walsheim Pro | Segoe UI / 苹方 / 雅黑 / Noto 回退 | 主动不使用 |

刻意对齐：

- 聊天正文与输入区共用的连续浅灰底面，以及白色标题栏/浮层。
- 轻描边、小圆角、弱阴影，不用厚重卡片分层。
- 工具行无外框、无铺底、状态紧跟标题。

刻意偏离的原因：

| 偏离 | 原因 |
|---|---|
| 主色由绿改蓝 `#2B6CC4` | Strata 的 `#10B981` 作为白底文字约 `2.5:1`，达不到 `4.5:1`；蓝色用于交互和运行状态，成功/中止/审批改用中性状态，避免用额外色相表达普通状态 |
| `#221E1F` → `#3F4248` | 降低长时间阅读的硬对比，同时保留文本对比度余量 |
| 不引入自托管字体 | GT Walsheim Pro 为商业字体，需要授权；本 Change 不下载字体、不引入 CDN，中文回退到系统 CJK 字体 |
| 圆角取值不同 | 沿用现有气泡与输入区骨架，不引入 Strata 的整套半径刻度 |
| 无右侧面板、Workspaces、Tasks | 本 Change 只统一现有客户端视觉和明暗外观；不改变双栏骨架或导航 |

风险与约束：

1. **字形差异**：参考图的观感很大程度来自 GT Walsheim Pro 的几何字形。
   系统字体只能做到方向一致，不承诺字形一致。若未来追求字形对齐，需先确认
   字体授权、打包方式与中文回退，再重新走设计确认。
2. **资产与许可**：不复制 Strata 的字体文件、CSS 或 React 组件；只记录可
   独立推导的 token 值，避免把第三方设计系统资产带入仓库。
3. **验收口径**：不把 Strata 截图作为像素基线。验收以 §3.1、§3.2 和第 4 节的
   token、排版与展示规则为准；只要求中英文混排可读、层级与行距一致。
4. **明暗外观**：Light 与 Dark 共用一套组件和语义 token；Dark 使用独立低彩度
   面色与提亮后的蓝色，不把浅色 token 直接反相，也不引入第二套主题 ID。

### 3.4 Dark appearance

暗色借鉴 Strata 的低彩度面层和文字层级，但使用本 Change 的蓝色交互色与中性状态色。
下列值为候选，必须按整套客户端组件及对比度要求验证；Strata 截图不是像素基线。

| Token | Dark value | Use |
|---|---|---|
| `--bg` | `#1B1C1E` | 连续聊天底面 |
| `--panel` | `#202124` | 标题栏、侧栏和弹层 |
| `--surface` | `#2B2D30` | 用户消息气泡、次级控件 |
| `--surface-soft` | `#22272C` | 详情、审批等次级面 |
| `--border` / `--border-strong` | `#2A3036` / `#3A424A` | 分隔、焦点及明确边界 |
| `--text` / `--prose-text` / `--muted` | `#D1D5D9` / `#BFC4CA` / `#8E979F` | 用户消息与强调、Assistant 正文、次要文字 |
| `--accent` / `--accent-strong` | `#6AA8E6` / `#8CC0F0` | 主要操作、选中、运行及 hover |
| `--accent-soft` | `rgba(106, 168, 230, .14)` | 选中/运行背景 |
| `--on-accent` | `#08182B` | 蓝色主按钮上的文字 |
| `--danger` / `--danger-soft` | `#FF5A6E` / `rgba(255, 90, 110, .12)` | 失败和拒绝 |
| 代码块 | `#0A0C0E` / `#E6E9EC` | 深色代码底与文字 |

状态不新增绿色成功或黄色警告色：成功、中止、审批使用中性文字和背景；
运行使用蓝色，失败/拒绝使用红色。用户消息在两种外观中均保留右对齐圆角气泡，
背景取对应模式的中性 `--surface`。

### 3.5 Appearance selection and preference migration

- Settings 用一个 Appearance 选择器提供 `System`、`Light`、`Dark`；不再提供 Classic/Botanical Theme 选择。
- 存储键为 `my-agent.appearance`，值为 `system`、`light` 或 `dark`。
  新用户无有效值时默认为 `system`；系统模式读取 `prefers-color-scheme`，
  并在系统外观改变时即时更新。手动 Light/Dark 覆盖系统设置。
- DOM 上的 `data-appearance` 只表示解析后的 `light` 或 `dark`；
  `system` 是偏好值，不作为 CSS 外观状态。浅色 token 位于基础样式，
  深色 token 由 `data-appearance='dark'` 覆盖，不保留 `data-theme` 层。
- 有效 `my-agent.appearance` 优先。没有有效新偏好时，若旧
  `my-agent.theme` 为 `classic` 或 `botanical`，迁移为 `light` 并写入新键；
  新值写入成功后移除旧键。无可迁移旧值或无效旧值时回退 `system`。
- 外观在 Vue mount 前解析，避免首帧闪烁；需验证目标 WebView 的
  `prefers-color-scheme` 与 `matchMedia` 变化通知。偏好切换只更新外观，
  不重载页面、不重连，也不清除草稿、附件或会话。
- Dark 验收覆盖侧栏、设置、消息（含用户气泡）、输入区、审批、工具/错误详情、
  图片、KaTeX 和代码块；正文与状态文字对比度目标为 `4.5:1`，键盘焦点 `3:1`。

## 4. Chat-flow presentation

结构示意：

```text
                                       User · time
                       [浅灰气泡：中英文混排的请求]

Assistant · time
[icon] Run node --version Succeeded  [一个调用，无分组层]

2 file reads, 1 search v            [现有分组开关]
  [icon] Read SettingsPanel.vue Succeeded
  [icon] Read style.css Succeeded
  [icon] Search for "data-appearance" Succeeded

Assistant 正文、列表、代码、表格按原顺序继续，没有包住整段的外框。

[Message：现有输入区，必要时由审批 deck 替代]
[+ / model name / reasoning values]       [Reset] [Send]
```

### 4.1 User and Assistant

- User：右对齐中性气泡、适配当前外观的文字，`12px` 圆角，不用大面积强调色。
  保留图片/附件和 steer 标记；reasoning summary 从气泡移到时间戳详情，与短 Turn ID
  一起通过悬停提示和可展开详情查看。
- Assistant：在连续浅灰底面直接排版，去掉每个 text segment 的气泡边框和重复留白。
  相邻正文段落保持自然阅读节奏，不合并不同消息或改变数据顺序。
- User 气泡上方默认只显示 `You` 和时间；每个 Turn 的首个 Assistant 项目上方同样
  只显示 `Assistant` 和该项目的时间，不在回复末尾另设详情。两种消息统一通过悬停
  时间查看短 Turn ID，也可点击、触屏轻点或用键盘展开。无 Turn ID 的独立消息
  保留角色和时间，不提供空入口。steer、continued、steered 等状态标签仍留在对应消息处。
  角色使用 600 字重，时间保持普通字重；展开的 Turn ID 浮在时间上方，不挤动消息头。
- 段落间距约 15px，列表按连续正文节奏排版；
  不把每条消息变成带投影的独立卡片。
- 近景稿展示一个已完成 Assistant 回复片段，不代表隐藏或删除用户消息。

### 4.2 Thinking and Tool Groups

- Thinking、工具组、单条工具和 Child 详情共用同一种交互：整条标题行可点击，
  键盘可用 Enter/空格切换。收起时箭头朝右，仅在鼠标悬停或键盘聚焦时出现；
  展开时箭头朝下并始终显示。无悬停能力的设备始终显示箭头。箭头显隐不改变行宽。
- Thinking：轻量 disclosure 行；展开体以浅灰底或左侧细线与正文区分。
  内容继续按普通可换行文本呈现，不新增富文本解析。
- Tool Group：收起时是中性灰过程行，不再套厚重外框和多张彩色卡片。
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
  图标约 14px，操作标题约 14px，行高约 28px，状态间距 6–8px。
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
  `success` 中性；`error` / `denied` 红；
  `approval` / `approval_unavailable` / `aborted` 中性；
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
| 附件入口 | `Plus` |
| 发送 | `Send` |
| 聊天详情（收起/展开）、选择器 | `ChevronRight`（展开时旋转向下）、`ChevronDown` |

工具图标约 14px，常用操作约 16–18px，线宽 1.5，继承文字颜色。
已有文字标签足以表达含义时，图标使用 `aria-hidden`；纯图标入口保留可访问名称。
静态 HTML 为离线评审保留这些组件本地渲染后的 SVG 几何及许可声明，
不是生产端的第二套图标实现。

### 4.4 Approval, errors and interruption

- 待审批 deck 继续替代输入表单，不和一个可发送的输入框同时出现。
- 审批状态保留输入区的圆角边框和阴影，包住内层审批卡片及操作按钮。
- 审批 deck 用中性面板底色、边框和文字；不加琥珀色轨道或警告色标题。
  命令、目标、来源、原因和 Details 保留。
  Allow、Deny、Stop 的文字与原有顺序、权限及断线禁用逻辑不变。
- Tool 失败/拒绝为红色；成功、中止和审批状态使用中性色，状态文字始终可见。
- 断线 banner、History 错误/重试、steered/continued 和来源不可用状态继续可见。
  不为了清爽隐藏错误，不增加成功形状的 fallback。

### 4.5 Composer and motion

- 输入区与正文同底色，约 22px 圆角（窄屏约 18px），细边框与柔和阴影；
  textarea 内部不再套一个强边框框，次级控制也不逐个描边。
  模型和推理控件以中性色仅显示模型名及当前推理值，不显示前缀或供应商副标题；
  保留无障碍名称、弹层与键盘行为。图片入口为左侧的 `+` 按钮。
  Send / Steer 可用时用实心蓝色，禁用时用中性细边框，不保留淡蓝底。
- 保留 Message 可访问标签、现有键盘语义、附件入口、Reset、Send/Steer/Stop。
  模型与推理选择仍在输入区底部，权限仍在侧栏。
- 窄屏控件自然换行，保留页面现有 `980px` / `640px` 响应边界。
- Composer textarea 使用 5px 圆角和单一主色 focus-visible outline，不叠加 box-shadow 焦点圈；
  运行状态文字不随动画闪烁。
  遵从 `prefers-reduced-motion`，不为流式正文增加打字机或逐段入场动画。

## 5. Technical change boundary

实现优先限制在现有 Client 样式、外观初始化和 Settings：

1. 将共享基础样式设为 Light token，并以 `html[data-appearance='dark']`
   覆盖 Dark token；移除 Botanical 专属覆盖及不再需要的双色主题选择代码。
2. 复用现有组件和命名，只调整有关图标和消息头部模板。
   保留现有同 Turn 的 Assistant 头部去重，User 与 Assistant 共用时间入口的交互；
   不复制组件树，不增加持久化状态，
   不改变 Tool Group、Thinking 或 Child 的内部生命周期/展开状态规则。
   渲染器依据已有展示块的工具项数量决定是否显示 Group wrapper/header；
   单项绕过 Group 的可见性门控，仍复用同一工具详情渲染，不复制另一套工具模板。
3. 用 `my-agent.appearance` 保存 `system | light | dark`；在 Vue mount 前解析有效偏好，
   监听系统模式变化；按 §3.5 将有效旧 `my-agent.theme` 值迁移为 Light。
4. Settings 将 Theme 选择替换为 Appearance 选择，不改变 Settings 信息架构；
   外观切换只更新样式和控件选中值，不重建会话组件树。
5. 不改 `conversation.ts`、History 合并、滚动锚点、Socket 或服务端代码。
   若 CSS/最小模板改动不足以实现目标，先报告证据并重新确认边界。

## 6. Delivery record and acceptance

### Delivery sequence after design approval

| Step | Work | Gate |
|---|---|---|
| 1 | 用统一 Light token 替换当前 Classic 基础样式和 Botanical 覆盖，保留用户气泡 | 最小相关测试及宽/窄 Light 浏览器检查 |
| 2 | 加入 Dark token 与 System / Light / Dark 偏好及旧值迁移 | 初始化/迁移测试；真实 WebView 跟随系统、无首帧闪烁 |
| 3 | 验收两种外观下的 Thinking、Tool、Child、审批、输入区及附件等组件 | 既有展示回归 + 暗色对比度、长内容和键盘检查 |
| 4 | 验收并同步必要说明，包括将 `architecture/channels.md` 和 `specifications/channel.md` 中的 Classic/Botanical 偏好描述更新为统一 Appearance 与迁移规则 | lint、Client build/asset audit、active-doc consistency、owner 视觉验收 |

### Acceptance matrix

- [ ] 单一视觉系统不再提供 Classic/Botanical Theme 切换；Light 首屏无暖色渐变，基底与蓝色操作色符合静态稿。
- [ ] Appearance 提供 System / Light / Dark；System 跟随 `prefers-color-scheme` 的变化，手动选择优先。
- [ ] `my-agent.appearance` 有效值优先；旧 `classic` / `botanical` 值迁移为 Light 并清理旧键；无有效偏好默认 System。
- [ ] Appearance 初始化发生在 Vue mount 前；切换外观不闪烁、不重连、不丢失草稿/附件/会话状态。
- [ ] 两种外观均保留右对齐用户消息气泡，气泡使用对应模式的中性表面色。
- [ ] User 气泡上方显示 `You` 和时间；每个 Turn 仅在首个 Assistant 项目上方显示 `Assistant` 和时间，回复末尾没有详情入口。
- [ ] 两种消息均可通过悬停、点击、轻点或键盘操作时间查看短 Turn ID；无 ID 时没有空入口。steer/continued/steered 标签位置不变。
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
- [ ] System / Light / Dark 在侧栏、Settings、错误详情、审批、代码、图片与 KaTeX 中一致且可读。
- [ ] `architecture/channels.md` 与 `specifications/channel.md` 不再声称 Classic/Botanical 可选；准确说明 Appearance 默认值、持久化和旧偏好迁移。

### Validation commands for implementation

先运行最小受影响的已有用例；如只改 CSS，不新增检查色值/字号常量的脆弱测试：

```powershell
npm test -- extensions/websocket-channel/client/src/components/MessageItem.test.ts extensions/websocket-channel/client/src/components/ComposerPanel.test.ts extensions/websocket-channel/client/src/components/SettingsPanel.test.ts extensions/websocket-channel/client/src/client/client-core.test.ts
npm run lint
npm run build:client
npm run verify:websocket-client
```

再用运行中的真实客户端检查样例矩阵、Light / Dark 和 System 跟随。只有协议/资源交付边界实际改变，
才扩展到相应 WebSocket/Host/package 验证；本设计不要求重启用户正在使用的服务。
新增测试仅针对实现确实引入的可观察行为；不复制已有折叠、路由、审批逻辑测试。
单项规则落地时应修改
[现有 MessageItem 用例](../../../../extensions/websocket-channel/client/src/components/MessageItem.test.ts)
中“首项即分组”“历史 singleton 分组”“singleton Parent 与多项 Child 都分组”
以及单项 Skill 计数标题等旧预期，复用这些用例覆盖新边界，不另加一套相反的重复断言。

### Focused delivery validation

- For local visual iteration without restarting my-agent, run
  `npm run serve --workspace @my-agent/websocket-channel` and open
  `http://127.0.0.1:5173/`. Vite binds to loopback, injects the default `/ws`
  client configuration, and proxies WebSocket plus local image-preview requests
  to the running Extension at `127.0.0.1:8787`. Appearance storage is
  origin-local, so this development page has a separate preference from the
  packaged Client.
- 聚焦测试通过：6 个相关测试文件，80 个测试通过；覆盖外观迁移、Settings、
  消息呈现、Composer、Client 核心和迁移契约。
- `npm run lint --workspace @my-agent/websocket-channel` 通过。
- `npm run build:client --workspace @my-agent/websocket-channel` 成功；
  当前环境 Node.js `20.16.0` 低于 Vite 要求的 `20.19+`，构建仍完成，
  并提示压缩后 JavaScript chunk 超过 `500 kB`。
- `npm run verify:client --workspace @my-agent/websocket-channel` 通过，
  验证 62 个 Client 构建资源；`git diff --check` 通过。
- 构建版本地预览中，System 随当前系统偏好显示 Dark，Settings 切换到 Light 后立即更新。
  Composer textarea 焦点样式符合 mockup：5px 圆角、单一 outline，无叠加阴影。
  预览模拟了 WebSocket 配置但未连接真实服务，因此只作为外观检查，不验证会话内容、
  附件、审批或工具执行流程。
- 2026-12-17 聊天列对齐后，使用合成会话在 `1440 / 1024 / 390 / 320px` 下分别核对
  Light / Dark：输入区底色与正文一致，次级控件默认无描边，Send 随可用状态切换；
  用户正文实测为 `16px`，Turn ID 展开不挤动消息头，单项工具不显示分组引导线，
  Running / Denied 在 Dark 下仍使用蓝 / 红。长工具标题和详情没有撑开页面，
  待审批仍替代输入表单且断线时不可操作。3 个相关测试文件的 31 个用例、
  Client 类型检查、构建和资源审计通过；未运行全量回归。
- 验收矩阵仍待 owner 完整确认；本 Change 未关闭、未归档。

### Design-only validation

静态稿仅演示配色、排版和 disclosure 外观；所有会话和状态均为合成数据。
它不连接 WebSocket、不读取文件、不发消息、不执行命令、不持久化偏好。
页面上切换“English / 中文 / States & approval”及“Preview appearance”是稿件浏览工具，
不是新增产品功能；产品中的 System / Light / Dark 选择器属于 §3.5 的 Settings 设计。
生产控件在稿件中禁用；仅截取聊天列，未实现完整导航交互。
默认打开一个 Tool Group 供 owner 直接查看本轮改动，代表手动展开后的静态快照，
并在其前放一个独立的单工具操作行，二者是不同批次的合成调用。
这不表示更改多项 Group 的默认折叠规则，也不验证实时从一项变成多项的运行行为。

此前静态稿检查覆盖文档链接、代表性色彩对比度及宽窄布局。生产行为回归、
Light / Dark 全客户端浏览器对比、真实流式/审批及字体跨平台检查尚未执行。

2026-12-16 四级字号调整后，在单一浏览器的 200% 缩放下检查 English、中文和状态审批
三个场景、亮/暗参考，以及 `1440 / 1024 / 768 / 390 / 320px` 的实际 CSS 视口宽度。
宽度由页面报告的 `innerWidth` 确认；页面和聊天容器没有横向溢出，工具状态未越界。
`320px` 下还展开了单项详情并用长工具标题替换合成标题；标题正常截断，状态仍在行内，
正文和行内代码为 `16px`，详情和代码块为 `14px`。这只验证当前单一浏览器中的静态原型，
不代表跨浏览器、跨平台字体或生产客户端验收。

随后将桌面正文从 `17px` 调整为 `16px`，在 `1024px` 和 `390px` 视口检查 English
与中文场景：正文实测均为 `16px`，行高分别为 `28px` 和 `27px`，无页面横向溢出。

以下是此前版本的轻量工具行和 Lucide 图标检查，不代表四级字号调整后的结果：

- HTML 标签嵌套检查通过。
- 展开的三行工具在参考宽度下约 183–234px，可用空间约 676px，
  每行 28px 高，状态紧邻标题 7px；外框、背景、状态胶囊背景均为空。
- English / 中文 / 状态审批三个场景分别检查 `768px`、`390px`、
  `320px` CSS viewport：无页面或聊天容器横向溢出，状态未越界，
  工具行均为 28px 高，状态间距为 6–7px。
- 单项 Input/Result 展开时，标题仍约 183px，而详情可自然变宽；
  超长合成标题在上述三个宽度下可截断，状态仍紧邻且未越界。
- 当时使用的八个 Lucide 导出均已从现有安装中成功渲染，不安装依赖。
- Revision 04 的静态对照在 `768px`、`390px`、`320px` 下确认：
  独立单项没有 Group 标题/缩进容器，仍有自身详情入口；
  三个并列项共用一个摘要，状态未越界，页面无横向溢出。
  收起多项分组不影响独立单项，单项 Input/Result 可正常展开。
  实时第一项到第二项的升级、历史状态合并仍待生产实现验证。
- 上述是静态稿检查，不冒充生产客户端验证、跨平台字体一致性或真实浏览器 zoom 验证。
