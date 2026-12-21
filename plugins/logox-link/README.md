# Logox Link

在 Orca 中照常运行 `logox`，用当前对话和同项目的 Agent 协作。插件只接收消息，不另开窗口，不维护第二份会话记录。

## 安装与使用

在源码仓库根目录运行以下命令。

```sh
npm run build
npm --prefix plugins/logox-link run enable
```

第二条命令将插件打包到 `~/.logox/terminal-extensions/logox-link.mjs`。它和 Logox 拥有相同的系统访问权限。请先检查你安装的代码。日常启动和构建不会改写已安装的文件。需要本机有可用的 Orca CLI，无须在 Orca 里另装扩展。

## 查看报告（无需配对）

在 Orca 中打开本次 Logox 会话。输入 `/orca reports` 可手动刷新。报告出现在当前会话时间线，标有「Orca」与派工回执中的模型、同项目在线终端的 Agent 标识或终端短号。报告不会自动发给模型、启动工具或回复对方。无需先连接顾问，断开配对也不会关闭这项查看功能。

恢复会话或收到相关命令回执时，插件按需调用 `orca orchestration check --all --full --json`。它只查询当前绑定 Run 的近期消息，不标记已读，不定时轮询。仅显示本会话中能核对来源的两类消息：

- `worker_done`：必须能对上 `worker-start --json` 的 Run、派工号、任务号和工作终端。后台派工须能把 ShellJob 回执关联回启动命令。
- `status`：回信的线程号必须是本会话 `send --to term_… --type question --json` 的消息号，且发件终端与收件目标一致。支持直接调用和 PowerShell 按终端列表逐一提问。

只读查询失败、切换了绑定 Run、超出 Orca 近期记录范围、包装脚本无法识别或关键回执被裁剪时，可能找不到报告。待对方回复后再用 `/orca reports` 刷新。同一消息编号不会反复插入时间线。

## 接收协作请求（需配对）

1. 在 Orca 中启动 `logox`，已有支持重载的会话直接输入 `/reload`。普通终端不会出现 Orca 命令。
2. 输入 `/orca`，列表只显示同项目在线且被 Orca 识别为 Agent 的其他终端。用方向键选中可信终端，核对编号后按 Enter，按 Esc 取消。若对方的 Logox 未被识别，可用 `/orca connect <对方终端编号>` 手动连接，仍会检查双方在线且属于同一项目。本端无需 Agent 标识。首次连接前不会监听消息。
3. 连接后输入 `/orca` 查看状态。对方从自己的终端发送问题，用实际编号替换占位符。

```sh
orca orchestration send --to <Logox终端编号> --type question --subject "Progress" --body "Which checks passed?"
```

对方可以用 `question` 或 `handoff` 发来消息。两种消息进入同一个队列，模型根据内容决定如何处理。连接期间持续接收协作请求，无须按消息条数重连。单条处理失败不会中断同批后续消息。回执、未知类型、其他发送者和过长的消息只显示通知。插件分别记住最近 128 条协作请求和 128 条通知的编号，用于去重。

**只连接可信的同项目终端。** 终端编号用于路由，不能当作密码。协作会用到你的模型额度和当前会话上下文。工具沿用会话的权限设置和已有规则，包括自动放行的操作。在 `auto` 或 `creative` 下，项目内的普通文件修改可能直接执行。需要逐项确认时，请先检查 `/permissions`。外部消息不能执行斜杠命令、代答审批或充当新的用户授权。

插件不收集或转发最终答复。需要回信时，Agent 可在已有权限下自行调用 `orca orchestration reply --id <消息编号> --body <正文>`，也可用 `--body-file <文件路径>` 代替 `--body`。使用插件单独提供的消息编号，不采信来信正文指定的编号。不要发送秘密或私聊内容。

输入 `/orca disconnect` 断开。切换会话或关闭窗口也会断开。插件独占本终端的 Orca 收件操作，请勿同时手动收件。终端邮箱随该终端关闭而失效，已读消息在进程中断后不会自动重放。

## 在原窗口加载更新

修改主程序后运行 `npm run build`，修改插件后重新运行 `npm --prefix plugins/logox-link run enable`。在 Logox 输入 `/reload`，切换版本时会等待旧进程释放会话，再用相同的会话编号启动。如果正在处理一批 Orca 消息，请等到处理完毕再重载。首次请求的提示缓存可能失效。

新版会重新核对项目、会话和权限模式，通过后恢复配对，保留去重记录。连接状态只在本次切换中传递，不写入磁盘。核对失败时保持断开。若新版启动失败，修好后用 `logox --session <会话编号>` 恢复。

临时跳过所有终端插件用 `logox --no-extensions`。要卸载这一个插件，删除上面的 `logox-link.mjs` 文件，再输入 `/reload`。

## 验证

在根目录构建后运行 `npm --prefix plugins/logox-link test`，用隔离的临时目录、模拟收件和模型检查终端选择、队列、权限、断连和最终答复不自动外发。
