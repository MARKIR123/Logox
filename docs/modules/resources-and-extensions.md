# 资源与扩展

模型除了对话还需要项目规范、可复用的技能和命令模板，也要能调用外部程序。这个模块管这些“资源”的加载，以及 MCP 与 hooks 两种接入外部程序的方式。角色人设不在这里，见[角色与协作](actors.md)。

## 核心概念

- **规范**：项目里的 `LOGOX.md`、`AGENTS.md`、`CLAUDE.md`，告诉模型这个项目怎么做事。
- **技能**：放在 `skills/` 下的 Markdown 流程说明，按需读取。
- **命令模板**：`.logox/commands/` 里的模板，展开后作为任务输入。
- **MCP**：用 stdio 子进程接入的外部工具服务。
- **hooks**：把事件的 JSON 送给你配置的命令，只用于观察。

## 规范

规范从用户目录和项目的各级祖先目录加载。项目每一层按 `LOGOX.md`、`AGENTS.md`、`CLAUDE.md` 的优先级选一个，用户和项目的 `.logox` 目录也参与。按真实路径去重；单个文件上限 64 KiB，总量上限 128 KiB，编码无效、超限或读取失败的会报告并跳过。

## 技能

想让 Logox 为自己加功能时，可以直接描述需求。所有角色的技能索引里都有 [extend-logox](../../src/resources/builtin-skills/public/extend-logox.reference.md)。模型按需用 `Skill` 加载它，查阅选型建议和能直接运行的示例。重复调用工具的流程可以保存为项目 Program，展开提示词用命令模板，直接操作终端会话用终端插件。

内置的 `*.reference.md` 接口指南随安装版本更新，跳过首次复制，避免用户目录里的旧副本遮住新示例。手动创建的同名用户技能或项目技能仍然优先。

技能按内置 → 用户 → 项目的顺序扫描，同名的后者覆盖前者。目录支持递归的 Markdown，也兼容 `<name>/SKILL.md`：

```text
.logox/skills/
  public/
    agent.md
    review-checklist.md
  techne/
    agent.md
    engineering/
      testing.md
```

- 可见性默认由路径决定：`public/` 下的技能所有角色共享，`techne/` 下的只给 Techne。frontmatter 里的 `actors`、`level`、`category` 可以显式覆盖。
- `agent.md` 是分类路标，不是待执行的技能。
- 披露是分层的：模型先看到名称、描述和路径，正文通过 `Read` 按需读取，不会把整个技能库塞进每次请求。领域分类下会列出最常用的至多五个技能（顺序在每次重载时按使用次数固定，会话中途不变），`Skill` 工具可以按主题 `search` 或按名称 `load`；无论是通过 `Skill` 加载还是直接 `Read` 读取项目或用户技能根目录下的技能文件（含尚未 `/reload` 的新技能，排除 `agent.md`、`.archive/` 与普通文件），都会计一次使用并在 `skill-usage.json`（用户技能在 `~/.logox/skills/.usage.json`）中记录所属会话，作为自学习项目技能晋升到用户库的复用证据与 `/anamnesis` Overview 的使用统计来源。
- 长期闲置的技能由园丁归档：按活跃天数计，14 天标记为 stale（只在 `/skills` 树里可见），30 天移入技能根目录下的 `.archive/`（保留相对路径，从不删除；`pinned: true` 豁免；随包技能不参与个人归档）。提示词只带一行归档数量，`Skill` 的 `search` 能搜到归档技能，`load`、`/<名称>` 或 `/skills` 树里 `Archived · N` 分支下技能详情页的 `r restore` 都会恢复它并重置闲置计时。
- 角色的 `skills` 列表和显式分配都能扩大可见范围。其他技能文件可以直接用 Read 读取，不进入技能列表。技能不授予工具权限。

内置技能直接从安装包加载。资源扫描不复制、迁移或改写个人文件。仅当用户文件的相对路径和原始内容指纹都匹配已知自动分发版本，且安装包仍提供该路径时，扫描才忽略这份冗余副本。未识别的改写、另存路径和项目覆盖仍生效。详见[使用指南](../USAGE.md)。

## 命令模板

用户或项目的 `.logox/commands/` 里的模板会展开成任务输入。参数占位符只替换一次，不递归解析参数里的模板，也不直接执行 Shell；模板不能占用内置命令名。

## 重载

`/reload` 只在空闲时执行，重新扫描规范、技能、模板和角色。普通任务和手动 compact 使用同一份资源快照。重载后提示前缀变了，旧的 token 估算会作废，但账本和累计用量不受影响。它不会切换运行中的模型，也不会重启已有的 MCP 服务。

## MCP

当前只支持 stdio 子进程，没有 HTTP transport。

1. `servers` 只查本地配置中启用的服务名和用途。第一次读取某个服务的工具目录时才启动进程。直接调用未连接的服务也先检查目录读取权限。并发请求共享同一次首次加载。
2. 终端里同时打开的不同会话和不同角色各用自己的连接、工具目录、参数校验器和只读提示。关掉一个会话只回收它的进程。单会话宿主在切换历史时复用同一角色的连接。
3. 调用前用完整的 JSON Schema 校验参数，再经过权限裁决；被拒绝时不会发出远端调用。
4. 结果写入同一份工具账本，没有隐形的执行路径。
5. 取消、超时、坏消息或关闭都会解除等待并清理进程，再次调用时按状态重连。

- 默认注册随依赖安装的本地 Playwright MCP，可以关闭，或用同名配置覆盖；页面操作和截图共享同一个浏览器会话。配置和[离线准备](../USAGE.md#浏览器验证与离线运行)见使用指南。
- 图片块保留为模型工具消息里的图片；缺少图片数据或类型不支持会返回错误。单条响应上限 16 MiB。
- MCP 目录里的元数据不是可信指令。
- Shell 和 MCP 获准后的操作有真实副作用，`/undo` 只恢复文件工具的改动。

## hooks

Hooks 把明确事件的 JSON 写入配置命令的 stdin，也可以发现用户或项目 hooks 目录里的脚本。建议用显式可执行文件加参数数组，比 Shell 字符串更容易审查；启用脚本前请先看清它做什么。

事件只用于观察，不替代权限裁决，也不含完整的用户正文或工具参数。队列、输出和历史都有上限；hook 失败只产生诊断，不会把成功的任务改判为失败。

## 生命周期

`ProjectExtensions` 拥有资源、MCP 和 hooks，跨会话复用，最终关闭时回收自己创建的资源；调用方注入的外部扩展由调用方关闭。交互式终端另有用户级插件入口，插件只在当前终端进程中存活。

## 终端插件

将可信的单文件 ES 模块安装到 `~/.logox/terminal-extensions/`，文件名使用 1 到 57 位字母、数字、下划线或连字符，加上 `.mjs`。输入 `/reload` 加载变更，用 `/plugins` 查看状态。插件直接运行在 Node.js 进程里，拥有当前用户的系统权限。

例如保存为 `hello.mjs` 后输入 `/hello` 即可查看当前会话编号。

```js
export function activate(api) {
  api.registerCommand('hello', {
    description: 'Show the current session ID',
    handler(args, session) {
      session.notice('Session ' + session.sessionId, 'command_result')
    },
  })
}
```

- 命令在激活阶段注册。插件按文件名顺序加载，内置命令和别名优先。命令重名会撤销该插件本次注册的所有命令。插件命令优先于同名项目模板。输入补全和执行使用同一份命令表。
- `api.session()` 取得当前会话。用 `session.pick` 展示选项，`session.collaborate` 投递协作请求。调用方可以等待任务结束，接口不返回答复正文。宿主固定标记来源，工具沿用当前会话权限。切换或回退会话后，旧对象不能再投递。
- `session.report` 只向人展示。`session.onToolReceipts` 先回放本会话的命令回执，再推送新增回执。插件核对发件人和线程后，将原回执的 `replyTo` 连同来信交给 `session.replies`，不要重复调用 `report`。宿主按插件和消息编号去重，原卡片下引用每封回信；仅实时发信的回复可以继续原工作，重放不唤醒。
- 用 `api.onDispose` 注册清理操作，激活失败和终端退出都会调用。插件可返回 `sessionChanged`、`snapshot`、`restore` 回调。重载时每个插件最多传递 16 KiB 的 JSON，超限或无法序列化的状态会跳过。恢复外部连接时须重新验证对端。
- 在激活阶段用 `api.registerTool(name, tool)` 提供模型工具。与终端命令一同注册，冲突则整批撤销。仅活动会话的 Director 可直接调用，经过参数校验和扩展权限判断，不供 Script 或临时工调用。`handler` 接收参数、会话和中止信号，返回文本与可选错误标记。插件是可信代码，不是沙箱。
- 发信时由 `outbound` 提供外部服务、收件人、原文和可选主题，宿主将这一操作独立展示。不要在预览中执行操作。只有处理器返回的 `receipt`（最多 16 KiB）会送回同一插件的回执监听器；部分成功也应保存已完成项，不从展示文案反推结果。
- 参见 [接口定义](../../src/terminal-plugin.ts)、[注册与执行](../../src/extensions/terminal-tools.ts) 和 [Orca Link 工具](../../plugins/orca-link/src/messaging.ts)。用 [宿主测试](../../tests/plugin-tool.test.ts) 检查权限拒绝、取消和会话恢复。

## 源码入口

- [manager.ts](../../src/resources/manager.ts)：规范扫描、层级技能和模板。
- [reload.ts](../../src/resources/reload.ts)：重载报告与前缀变化。
- [builtin-skills](../../src/resources/builtin-skills/agent.md) 提供内置技能，只补入缺失的文件。
- [mcp.ts](../../src/extensions/mcp.ts)、[mcp-client.ts](../../src/extensions/mcp-client.ts)：目录、schema、调用和进程连接。
- [playwright.ts](../../src/extensions/playwright.ts)：内置浏览器服务的注册。
- [hooks.ts](../../src/extensions/hooks.ts)：事件发现、运行与诊断。
- [runtime.ts](../../src/extensions/runtime.ts)：项目级扩展的生命周期。

细节见[资源路标](../../src/resources/AGENTS.md)。测试入口：[资源](../../tests/resources.test.ts)、[层级技能](../../tests/hierarchical-skills.test.ts)、[扩展](../../tests/extensions.test.ts)。配置见[示例](../../config.example.toml)。
