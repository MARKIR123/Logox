给<p align="center">
  <picture>
    <source media="(max-width: 420px) and (prefers-color-scheme: light)" srcset="./assets/logo-light.svg">
    <source media="(max-width: 420px)" srcset="./assets/logo.svg">
    <source media="(prefers-color-scheme: light)" srcset="./.github/assets/masthead-light.svg">
    <img src="./.github/assets/masthead.svg" alt="Logox" width="880">
  </picture>
</p>

<p align="center">
  <strong>为大语言模型而建的持久工作空间</strong><br>
  <a href="#快速上手">安装</a> ·
  <a href="https://github.com/MARKIR123/Logox/tree/master/docs">文档</a> ·
  <a href="https://github.com/MARKIR123/Logox/blob/master/docs/ROADMAP.md">路线图</a> ·
  <a href="https://github.com/MARKIR123/Logox/issues/new/choose">反馈</a> ·
  <a href="./README.en.md">English</a>
</p>

<p align="center">
  <a href="./.github/assets/terminal.png">
    <picture>
      <source media="(max-width: 640px)" srcset="./.github/assets/terminal-small.png">
      <img src="./.github/assets/terminal.png" alt="Logox 用 Echoes 找回时区约定；Techne 修改 CSV 导出，Kalon 标注 UTC，Aletheia 验证三个时区的结果" width="100%">
    </picture>
  </a>
</p>

你可以在终端里和一位 AI 成员一起工作，也可以让几位成员分头写代码、做设计、审查改动。Logox 把对话、项目约定和技能保存在本机。下次打开项目，成员可以查阅之前的决定，复用彼此分享的方法。

## 快速上手

两个版本共用 `logox` 命令，选一个安装即可。建议使用 [Node.js 24 LTS](https://nodejs.org/) 和交互式终端。切换版本前请备份重要会话和设置。

### GitHub 试用版

[0.2.0-preview.1](https://github.com/MARKIR123/Logox/releases/tag/v0.2.0-preview.1) 支持共享技能、对话检索和浏览器批注。需要 Node.js 22.19.0 或更高版本。

```sh
npm install -g https://github.com/MARKIR123/Logox/releases/download/v0.2.0-preview.1/kurios-logox-0.2.0-preview.1.tgz
```

### npm · 0.1.0

[npm 0.1.0 手册](https://github.com/MARKIR123/Logox/blob/25e31a638a078095f5ee6580633530d5d7187890/docs/USAGE.md) · Node.js 24 或更高版本。代码搜索需要 [ripgrep](https://github.com/BurntSushi/ripgrep)（`rg`）。

```sh
npm install -g @kurios/logox
```

## 开始使用

在终端运行 `logox --demo` 体验离线演示，无需密钥。没有选中文字时，连按两次 `Ctrl+C` 退出。

在项目目录运行 `logox`，用 `/login` 连接服务，再用 `/model` 选择模型。在线服务可能计费。

直接在主窗口输入任务，由 `@logox` 负责协调。也可以指定成员：`@techne`（工程）、`@kalon`（界面与文案）、`@aletheia`（审查与排错）。

下次打开项目时，用 `/resume` 回到原来的会话，继续工作。

<details>
<summary><strong>项目记忆、技能与团队协作</strong></summary>

- **一个模型或一支团队**：你可以只用一个模型，也可以为成员分别指定模型。成员共享项目文件，各自保留对话。可连接 OpenAI、Anthropic、DeepSeek，也可通过 Ollama 使用本地模型。
- **项目记忆**：直接编辑 `.logox/memory/` 下的 Markdown 文件，就能修正当前项目的约定。

[GitHub 试用版](#github-试用版)还支持：

- **回响 Echoes** · 按 `Alt+F` 检索当前窗口的对话，选中一段引用到草稿。模型也能检索这份原始记录。
- **工作台 Workbench** · 用 `/workbench` 查看成员学到了什么、分享了什么、哪些技能后来又用上了。
- **工作室 Studio** · 用 `/studio` 在浏览器里审阅改动，选中一段写下批注，送回终端草稿。

</details>

**权限与隐私**：用 `/permissions` 查看权限。需要手动审批写入和命令时，在 `/permissions mode` 中选择 `default`。`/undo` 无法撤销 Shell 命令或外部操作。模型请求可能包含代码和工具输出，联网工具也会访问外部服务。请勿公开会话记录、密钥或 Studio 临时地址。

<details>
<summary><strong>安装与排障</strong></summary>

- 不确定装了哪一版？运行 `npm list -g @kurios/logox --depth=0`。在终端界面里输入 `/help` 查看可用命令。
- 安装时跳过了脚本，缺少角色？运行 `logox --install-profiles` 补齐默认角色。试用版还可以运行 `logox --doctor` 检查环境。
- 图标显示为方块时，给终端换用 [Maple Mono NF CN](https://github.com/subframe7536/maple-font/releases) 等 Nerd Font 字体。

[报告问题或分享使用经历](https://github.com/MARKIR123/Logox/issues/new/choose)时，请注明安装渠道、版本、系统、终端和卡住的那一步。Issues 公开可见，请移除密钥、私人代码、会话原文和未脱敏的诊断输出。

</details>

[MIT License](https://github.com/MARKIR123/Logox/blob/master/LICENSE)
