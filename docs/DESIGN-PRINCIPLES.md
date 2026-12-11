# 设计原则

Logox 开发中的所有设计都遵守这里的原则，目的是让设计前后一致。原则不是一成不变的：实践中发现更好的做法，就修改、增加或删除对应条目，并在同一次改动里更新受影响的代码和文档。

## 怎样使用

- 新设计开始前先对照本页；与某条原则冲突时，要么改设计，要么先提出修改原则，不能悄悄绕过。
- 每条原则后面的"落地"列出当前实现的位置，便于核对；具体边界和强制它的测试见各子系统的 `AGENTS.md`。
- 两条原则冲突时，按本页写明的优先级处理；没有写明的，提出来再定，并补进本页。

## 上下文管理

### 1. 缓存前缀只追加，不改写

改动历史的中间部分，就要从那里往后整段重写缓存。系统提示按变化频率排序，越固定越靠前；运行时事实（环境、日期、语言）不写进系统提示，变化时作为增量追加到历史里；压缩或折叠之前的 thinking 不再发送，因为它的签名绑定的是被替换掉的那段历史。

落地：`src/prompts/boundary.ts`（缓存边界），`src/prompts/AGENTS.md`（六段顺序、运行时事实走历史）。

### 2. 会破坏缓存的操作放在缓存快过期时做

压缩、Anamnesis 回顾、技能整理、写历史概览，都属于"借用当前上下文、但结果不留在上下文里"的操作。它们放在缓存快过期或刚过期时做，就不会多付一次重写缓存的钱。做法是从真实对话分叉一个请求，复用已缓存的前缀，产出另存，不回灌主上下文。压缩方案可以提前准备，但要等缓存真的过期才应用。

落地：`src/providers/cache.ts`（缓存寿命），`src/context/manager.ts`（`ContextManager.cliffPlan()`），`src/anamnesis/`。

### 3. 压缩要少，一次压到底，不划算就放弃

压缩只在越过高水位时触发，一次压到低水位，避免反复小压缩。压缩结果超过原来大小的 75% 就丢弃，保留原前缀。同伴只在真实任务结束时折叠，协作消息、唤醒、回复提问都不触发。例行折叠是机械操作，不调用模型，放在不花钱的位置，比如同伴历史的末尾。

落地：`src/context/manager.ts`，`src/context/round-memory.ts`。

### 4. 大内容只留路径，不留正文

- 大工具输出卸载到 scratchpad 的 `tool-results/`，上下文里只留路径和摘要。
- 图片从产生起就有文件路径，超出上限或被归档后变成 `[image: <path>]` 文本。
- 同一文件后来又读过一次，旧的那次读取缩成引用，且不会再恢复。
- 折叠后模型会"忘记"读过的文件，再把这些文件的路径挂回去一次，防止编辑时依赖已经看不到的内容。

落地：`src/kernel/scratchpad.ts`，`src/context/images.ts`，`src/context/supersession.ts`，`src/tools/file-views.ts`，`src/context/file-restore.ts`。

### 5. 账本是唯一事实，上下文只是它的一个视图

原始账本只追加，压缩永远不改、不删账本；记录引用账本里的物理行号范围。折叠和压缩只保存视图，所以可撤销（`/fold restore`），重启后也还在。

落地：`src/store/journal.ts`，`src/context/manager.ts`。

### 6. 每轮都写记忆，记录必须忠于事实

每轮结束时写一个 `<synopsis>`，标题和摘要有 token 上限，超出截断而不是拒绝；缺了就补问一次。运行时代写的记录只列账本里的事实，并标明 `[interrupted]`、`[failed]`、`[runtime]` 这类状态，绝不编造"已验证"。记忆是历史资料，不是权威：不能凭它扩大权限，也不能把假设升格为事实。

落地：`src/context/synopsis.ts`，`src/context/round-memory.ts`。

### 7. 没做完的工作不折叠

当前计划里还在进行的轮次，例行折叠不会碰。失败或中断的轮次保持完整，直到续做完成或根任务结束，续做的模型不应该需要重读。

优先级：上下文越过高水位、其他内容都已折叠仍压不下来时，作为最后手段才可以覆盖这些轮次。

落地：`src/context/round-memory.ts`，`src/context/AGENTS.md`（"Stopped rounds are pinned"）。

### 8. 只装下一步需要的，每个 token 都写到最高密度

- 一次性提示（提醒、恢复说明）只用于当次请求，不进入保存的历史，压缩后也不保留。synopsis 也不进入后续请求。
- 工具和技能按需加载（工具发现、Skill 工具），不全量注入。
- 提示词、运行时说明、工具描述都写到最高信息密度，persona 例外。

落地：`src/context/continuity.ts`，`src/prompts/AGENTS.md`。

## 界面与交互

### 1. 一种东西只有一种画法

同一个概念（汇报、消息、卡片、按钮、列表选择）无论出现在时间线、Inbox、侧栏还是页面里，都由同一个构造函数画。新出现的位置直接复用，不另写一份"差不多的"。

落地：`src/tui/timeline/peer-message.ts`（时间线与 Inbox 的汇报、消息块），`src/tui/timeline/tool-card.ts`（所有工具卡片的结构）。

### 2. 修一处，所有用到它的地方一起好

同类问题修在共享的那一层。修过的问题又出现，说明还有第二份实现：先合并实现，再修问题。

### 3. 视觉信号有唯一含义

- 悬停高亮表示"可以点"，并且只亮能点的那部分；悬停只改颜色和字重，不改背景，也不改布局。
- 折叠标记表示"展开还是折叠"：统一放在一行有效内容的末尾，折叠时 `▸`、展开时 `▾`；折叠状态下只在悬停时出现，展开后常驻。标记的位置始终预留，出现和消失不挤动其他内容。
- 有背景色表示"已展开"，折叠的东西没有背景，悬停也不加背景。
- 选中用 `❯` 加窗口色，不用背景。
- 强调色就是当前窗口的角色色：悬停、选中、窗口强调都用它。

例外：状态栏的小部件和右侧的角色胶囊属于徽章类控件，悬停时可以改变背景。

一个信号不能在不同地方表示不同的事。

落地：`src/tui/appearance/colors.ts`（展开底色、窗口强调色），`src/tui/AGENTS.md`（"Background means expanded"、选中光标规则）。

### 4. 鼠标和键盘同等完整

每个能交互的地方都支持点击、悬停、滚轮，只能用键盘的界面算没做完。绘制和点击区域来自同一份布局计算，两者不会对不上。

落地：`src/tui/terminal/mouse.ts`，`src/tui/status/statusbar.ts`（同一份计划产出绘制与点击区域）。

### 5. 同一时间只有一个焦点

点击哪个区域，哪个区域就提亮，其他区域变暗；终端失去焦点时全部变暗。打字或粘贴总是回到输入框。

落地：`src/tui/input/focus-regions.ts`。

### 6. 动效按使用频率决定

- 频繁操作的东西（卡片折叠展开）即时切换，不加动画。
- 偶尔使用、带展示性的控件（舞台角色卡、胶囊、置顶行）用约 150 ms 的淡入。
- 动画只改固定宽度格子里的字形和颜色，不改布局。
- 设置里关闭动效后，一律即时切换。

落地：`src/tui/panels/hover-fade.ts`，`src/tui/timeline/timeline-overlay.ts`。

### 7. 浮在上面的层不推动、不破坏下面的内容

胶囊、置顶行、展开的 Inbox、桌宠都盖在时间线上，不让时间线移位。盖住的地方保留下面原本的样子（底色、导轨），只替换自己占用的格子。

落地：`src/tui/timeline/timeline-overlay.ts`。

### 8. 空间不够时整块降级

按优先级整块去掉控件，或换成更短的写法。不截出半个按钮，也不让布局错位。

落地：`src/tui/status/statusbar.ts`（状态栏按优先级收放）。

### 9. 颜色只来自语义色板，界面文字只用英文

不在界面代码里写死颜色。界面文字简短，不中英混写。

落地：`src/tui/appearance/theme.ts`，`tests/color-literals.test.ts`。

### 10. 学习优秀设计，用自己的方式实现

参考 openclaude、dsh-tui 和 claude-code-source 等优秀实现，学习它们的设计，但不照抄代码或文字。

## 团队协作

总则：能由运行时机制保证的事，不交给提示词约定。提示词只说明约定，状态、唤醒、权限、并发安全由运行时负责。

### 1. 能自己做完的就自己做

一个能干的工程师一次坐下来就能做完的事，Director 自己做。只有可以并行、需要专长、或者量大的工作才派给同伴。独立审查要用户主动开启，不是每次都做。

### 2. 派活是一份能独立执行的说明，并且说清"怎样算完成"

派活时有一个简短标题，加一段像对同事说话的说明。说明要能脱离 Director 的上下文直接执行，并写明验收标准。理解问题不能外包：Director 自己弄懂，才知道该派什么。不设"改几个文件、试几次构建"这类人为指标。

落地：`src/tools/orchestration/ActorTool/`。

### 3. 同伴是可信的同行，不是被微管理的外包

同伴拥有完整的工具权限，按自己的判断做事。Director 检查交付的证据，不检查过程。

### 4. 状态是查出来的，不是推进上下文的

同伴在做什么，需要时用 `ListActors` 查，不往 Director 的上下文里持续推送。唯一会主动唤醒 Director 的是"工作完成"，另有一个兜底的定时检查（Prosoche），用来发现卡住的同伴。

落地：`src/tools/coordination/ListActorsTool/`，`src/actors/prosoche.ts`。

### 5. 同伴之间直接沟通；只有提问才唤醒对方

同伴之间用 `SendMessage` 直接说话，不必经过 Director。普通通知不唤醒对方，进对方的收件箱，等它下次工作时读；提问总会唤醒对方。

落地：`src/tools/coordination/SendMessageTool/`，`src/actors/collaboration.ts`，`src/runtime/mailbox.ts`。

### 6. 一个计划就是一个任务，汇报按计划批量送达

一次会话最多一个进行中的计划。计划进行期间的新请求变成计划里的新节点。同一计划的汇报先暂扣，等计划里没有还在进行的同伴工作时一起送给 Director，用户也可以随时提前发送。

落地：`src/tools/coordination/PlanTool/`，`src/actors/delivery-queue.ts`。

### 7. 共享工作区靠锁和读写检查保证安全；大项目的代码工作隔离到 worktree

大家默认在同一个工作区里改文件。并发编辑按文件加锁排队；每个角色有自己的读取记录，防止拿过期的内容覆盖别人的改动。

方向（尚未实现）：大项目或多人并行写代码时，每个写代码的同伴在自己的 git worktree 里工作，Director 负责合并把关，合并前检查验证结果。

落地：`src/tools/file-lock.ts`，`src/tools/file-views.ts`。

### 8. 授权只能缩小，不能扩大

Automa 等临时帮手拿到的权限，只能是派它的角色已有权限的一部分。每次调用都以派它的角色的名义经过权限引擎。

落地：`src/tools/orchestration/AutomaTool/`，`src/tools/AGENTS.md`。

### 9. 团队会成长，并且由用户决定它怎么长

角色长期存在，跨会话保留身份、记忆和技能。项目级设定只能在用户级设定上追加，不能悄悄覆盖。新角色由 Director 起草（`CraftActor`），用户批准后生效，用户也可以自己写。

落地：`src/tools/orchestration/CraftActorTool/`，`src/actors/ensemble.ts`。

## 提示词与模型交互

### 1. 提示词按变化频率分层，越固定越靠前

系统提示固定为六段：persona、执行规则、团队协作、项目规则、工具与技能、当前环境。缓存边界之前全是固定文字。运行时事实（环境、日期、语言、scratchpad 路径）不写进系统提示，作为历史里的增量消息发送。

落地：`src/prompts/boundary.ts`，`src/prompts/index.ts`。

### 2. 每条规则只写一次，写在最低、能约束到它的那一层

层级从低到高：persona（身份和语气）、通用执行规则、角色执行规则、团队协作、同伴协作、角色协作。改规则不动 persona，persona 也不重复工具名和协作流程。同一份契约（synopsis、任务汇报、历史概览）全项目只定义一处。

落地：`src/prompts/charter.ts`，`src/prompts/collaboration/index.ts`，`src/prompts/collaboration/reporting.ts`。

### 3. 提示词是静态常量

提示词不在业务逻辑里临时拼接字符串，方便检查、测试和保持缓存稳定。

### 4. 最高信息密度，persona 例外

一个意思一句短话，不复述上下文；示例只在会改变模型行为时才加。系统文本一律英文，对话回复跟随用户的语言。运行时只用英文 persona；`persona.zh.md` 仅供阅读，不作为运行来源。

### 5. 提醒，而不是逼迫

运行时说明讲清现状和可选的做法，不强迫模型"立刻调用工具"——被逼着动手的模型会敷衍了事。例如思考达到上限时："Thinking limit hit. Resume directly — no apology, no recap of what you were doing. Break remaining work into smaller pieces."

落地：`src/prompts/runtime/recovery.ts`。

### 6. 行动胜过空想

思考是为了决定下一步做什么。代码、数据和不简单的计算写进文件、用脚本跑，不在思考里推演。尽早把能跑的初版写到磁盘上，再逐步改进。

### 7. 契约必须在所有主流模型上都能稳定执行

输出格式和协议要在 Claude、GPT、Gemini 上都实测过。例如轮次记忆选了 `<synopsis>` 文本块，因为 `_FinishRound` 工具在 GPT 上几乎从不和正文同一次回复。

落地：`src/context/synopsis.ts`。

### 8. 模型漏了，运行时补一次，不反复催

模型漏掉契约要求的东西时，运行时只追问一次（例如缺 synopsis 补问一次）；还是不行，就由运行时用账本事实代写并标明 `[runtime]`。界面不依赖模型守约：卡片副标题由运行时从事件推导，`⏵` 状态行只是附加。

落地：`src/prompts/runtime/recovery.ts`，`src/context/round-memory.ts`。

### 9. 事实只有一个可信来源

会话语言只来自用户本人的输入；工具输出、同伴汇报、Director 的派活说明都不能改变它。派活的来源以运行时记录为准，不信任文字自称。

落地：`src/prompts/AGENTS.md`（"Report mode follows Director dispatch provenance"），`src/context/AGENTS.md`（会话语言）。

## 工具与权限

### 1. 工具自带展示，宿主统一管布局

每个内置工具的定义、描述（`prompt.ts`）和界面（`UI.ts`）放在同一处，界面统一用工具卡片的结构来画。布局、焦点和审批排队归公共宿主，工具不自己画。

落地：`src/tools/ui-registry.ts`，`src/tui/timeline/tool-card.ts`。

### 2. 工具自愈由工具自己负责

一个工具能从哪些错误里恢复、怎么恢复，写在这个工具自己的代码里：Edit 精确匹配失败后的保守备选、参数别名归一、超时前台命令转后台、编码识别、诊断提示，都属于工具本身。内核只处理与具体工具无关的通用恢复（网络重试、参数被截断或不合法），不为某个工具写特例。

落地：`src/tools/EditTool/matchers.ts`，`src/tools/EditTool/diagnostic.ts`，`src/tools/ShellTool/diagnostic.ts`，`src/tools/aliases.ts`。

### 3. 工具结果对模型诚实，并且先说原因

- 失败信息先给原因，例如 Shell 的 `Exit N` 跳过定位行，直接给出错的那行。
- 诊断信息附在原始输出后面，不替换原始输出。
- "改了哪些文件"由运行时在写入时测量，不信任模型自己报告。
- 隐藏的工具成功时什么都不画，失败时必须可见。

### 4. 只推送必须打断的事，其余留在文件里按需去读

后台任务只在匹配到唤醒条件时推送，并有硬上限：每个任务最多 3 次，过宽的匹配会被拒绝或自动关闭。其他输出写进文件，需要时再读。工具按需加载：目录里只列名字和一句话描述，不放完整参数定义。

落地：`src/tools/ShellTool/wake.ts`，`src/tools/discovery.ts`。

### 5. 写入保守、原子、可撤销

- 保持文件原有编码，原子写入。
- 拒绝整篇重写大文件；新建的大文件先写骨架，再逐步编辑补全。
- Edit 的备选匹配每种都必须恰好匹配一处。
- 写入前留快照，可以用 `/undo` 撤回。

落地：`src/tools/file-encoding.ts`，`src/tools/atomic-write.ts`，`src/tools/snapshots.ts`。

### 6. 对模型输入宽容，对授权严格

参数名写错、空字段里填了无意义的内容，统一按"没填"处理，尽量帮模型纠正；授权范围一点都不放宽。

落地：`src/tools/filler.ts`，`src/tools/normalize.ts`。

### 7. 每次调用都经过权限引擎，不管是谁发起的

Director、同伴、Automa 的每次工具调用都要过权限引擎。显式的 `deny` 规则和禁止的命令在任何模式下都生效。权限模式不是操作系统沙箱，文档要如实说明。

落地：`src/permissions/engine.ts`，`src/tools/index.ts`。

### 8. 规则按决定类型排优先级，而不是按作用范围或角色

`deny` 优先于其他决定。允许规则不匹配复合命令或动态拼接的 Shell 命令。从审批卡片上给出的授权，只能来自检查器自己的建议，不能由模型提出。

落地：`src/permissions/engine.ts`，`src/permissions/shell.ts`，`src/permissions/suggest.ts`。

### 9. 自动审批出错时一律拒绝，并把决定权交还给用户

`auto` 模式只把有风险的操作交给审批模型。审批模型出错或说不清时结果算拒绝，不会变成提问；被拒次数达到上限后，下一次审批交给用户本人。值得事后排查的审批记录会保存下来。

落地：`src/permissions/approval-model.ts`，`src/permissions/journal.ts`。

### 10. 用户的数据归用户，运行时的数据归运行时

权限模式是用户级的选择，不跟项目走。用户规则文件和项目规则文件分开存放。各角色在 scratchpad 里的操作自动放行。项目里的 `.logox/` 只放用户会读、会改、会提交的东西。

落地：`src/permissions/paths.ts`，`src/config/project-data.ts`。

## 运行时与持久化

### 1. 自然循环，没有轮数上限

一轮工作只在三种情况下结束：目标完成、遇到无法恢复的失败、用户按 `Esc` 或 `Ctrl+C` 取消。不设迭代上限，也不弹"已经跑了 N 轮，要继续吗"。

### 2. 状态是不可变快照，界面只读快照

运行时状态每次变化都生成新快照，界面和其他读取方只读快照，不直接改。流式输出不能卡住事件循环。headless 模式（`logox -p`）只通过应用的公开接口驱动，和界面走同一条路。

落地：`src/runtime/store.ts`，`src/headless.ts`。

### 3. 同一种格式只有一套解析

同一种消息格式（汇报信封、唤醒事件、同伴消息），运行时、界面、headless 都用同一个解析函数。

落地：`src/runtime/envelope.ts`。

### 4. 原始记录只追加，派生数据可以重建

账本只追加，不改、不删；任务、事件、通知这类派生文件都能从账本重建。状态文件原子写入，跨进程写入加锁。

落地：`src/store/journal.ts`，`src/store/file-lock.ts`。

### 5. 重启后能接着干

恢复要带回继续工作所需的全部状态，例如计划节点、暂停的任务、暂扣的汇报；因重启而暂停的同伴仍算在工作。恢复后的界面和重启前一致，不显示"已加载检查点"之类的占位行。

### 6. 开发阶段不为旧数据打补丁

这是对 Logox 自身开发的要求，不是 Logox 角色在其他项目里工作时的原则。Logox 正式发布之前，格式变了就直接用新格式，不为旧日志、旧数据写兼容代码，避免代码被一层层补丁弄乱。确实需要保留的数据（例如项目数据迁出项目目录）在启动时一次性迁移，迁移在任何读取之前完成。正式发布后的兼容策略届时再定。

落地：`src/store/project-migration.ts`。

### 7. 项目目录只放用户的东西

Logox 自己写的项目数据（状态、撤销快照、项目权限规则）放在 `~/.logox/projects/<key>/`。项目里的 `.logox/` 只放用户会读、会改、会提交的东西：配置、角色、技能、hooks、公告、记忆。凭据和运行日志永远不进被跟踪的文件。

落地：`src/config/project-data.ts`。

### 8. 临时文件进 scratchpad，每个角色一个目录

临时脚本、计算、截图放进会话下各角色自己的 scratchpad 目录，绝不放进项目根目录，并发运行的脚本因此不会冲突；角色之间可以读彼此的文件。

落地：`src/kernel/scratchpad.ts`。
