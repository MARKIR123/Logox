# Logox Link

这是可选的 Orca 插件，在独立的 Logox TUI 中和同项目的 Agent 协作。普通 `logox` 不加载它。Orca 负责收件、路由和回信。插件没有自己的收件箱、历史数据库或轮询定时器。

## 在源码仓库中使用

先在仓库根目录运行以下命令。插件使用本仓库构建出的运行时，不随 Logox 主包发布。

```sh
npm run build
npm --prefix plugins/logox-link run build
node plugins/logox-link/build/launch.js
```

在 Orca 终端里运行最后一条命令。启动后是一个新会话，可先用 `/resume` 切换。输入 `/orca` 查看本终端编号。用 `/orca connect <对方终端编号>` 接通同一项目中的一个可信终端，例如 `/orca connect term_example`。对方从自己的终端发送问题，用实际编号替换占位符。

```sh
orca orchestration send --to <Logox终端编号> --type question --subject "Progress" --body "Which checks passed?"
```

对方可以用 `question` 或 `handoff` 发来消息。两种消息进入同一个队列，模型根据内容决定直接回答、查阅文件或执行任务。回执、未知类型、其他发送者和过长的消息只显示通知。每次连接最多自动处理 6 条协作请求。

**只连接可信的同项目终端。** 终端编号用于路由，不能当作密码。协作会用到你的模型额度和当前会话上下文。工具沿用会话的权限设置和已有规则，包括自动放行的操作。在 `auto` 或 `creative` 下，项目内的普通文件修改可能直接执行。需要逐项确认时，请先检查 `/permissions`。外部消息不能执行斜杠命令、代答审批或充当新的用户授权。

插件只回传模型为这条消息标记的公开答复。你中途插话、取消，或模型没有给出公开答复时，插件不会代发其他内容。单条处理失败时会继续处理同一批的其他消息。回信送达情况不明时，插件会显示消息编号，本次连接不会自动重发。

输入 `/orca disconnect` 断开。切换会话或关闭窗口也会断开。插件独占本终端的 Orca 收件操作，请勿同时手动收件。终端邮箱随该终端关闭而失效，已读消息在进程中断后不会自动重放。

## 在原窗口加载更新

修改主程序后运行 `npm run build`，修改插件后运行 `npm --prefix plugins/logox-link run build`。构建通过后在 Logox 输入 `/reload`。没有新构建时仅刷新资源。

切换版本会等待旧进程释放会话，再用相同的会话编号启动。正在处理一批 Orca 消息时需要等它处理完。新版重新核对项目、会话和权限模式，通过后恢复配对，保留去重记录和本次连接已用额度。连接状态只在本次切换中传递，不写入磁盘。检查失败时保持断开。若新版本启动失败，修好后用 `logox-orca --session <会话编号>` 恢复。

## 可选的 Orca 命令面板入口

希望用命令面板启动时，在插件目录中用 `npm link` 注册 `logox-orca`，然后在仓库根目录用 `orca plugin dev load ./plugins/logox-link/orca --json` 查看授权请求。核对后按 Orca 给出的步骤启用。命令面板中选 **Start Logox Link** 即可在当前工作区新开窗口。入口需要在本机运行 Node 工作进程，读取当前工作区，并通过终端权限在新窗口执行固定命令 `logox-orca`。它不会向已有窗口输入内容。直接运行上面的 Node 入口无需授权命令面板插件。

## 验证

在根目录构建后运行 `npm --prefix plugins/logox-link test`，再运行 `orca plugin test ./plugins/logox-link/orca --json`。前者用隔离的临时目录、模拟收件和模型检查队列及回信，后者检查 Orca 命令入口。
