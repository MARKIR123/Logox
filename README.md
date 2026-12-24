<p align="center">
  <picture>
    <source media="(prefers-reduced-motion: reduce) and (prefers-color-scheme: dark)" srcset="./.github/assets/readme/start-zh-moonlight-still.webp">
    <source media="(prefers-reduced-motion: reduce)" srcset="./.github/assets/readme/start-zh-morning-still.webp">
    <source media="(prefers-color-scheme: dark)" srcset="./.github/assets/readme/start-zh-moonlight.webp">
    <img src="./.github/assets/readme/start-zh-morning.webp" alt="Logox 的启动页：像素海面、最近的会话，以及四位成员" width="100%">
  </picture>
</p>

<h1 align="center">Logox</h1>

<p align="center">
  <strong>大模型的持久工作空间</strong><br>
  我们提供环境，怎么工作由模型决定
</p>

<p align="center">
  <a href="https://www.bilibili.com/video/BV1XjS8z2EeU/">看片（1 分半）</a> ·
  <a href="#快速上手">安装</a> ·
  <a href="https://github.com/MARKIR123/Logox/tree/HEAD/docs">文档</a> ·
  <a href="https://github.com/MARKIR123/Logox/blob/HEAD/docs/ROADMAP.md">路线图</a> ·
  <a href="https://github.com/MARKIR123/Logox/issues/new/choose">反馈</a> ·
  <a href="https://github.com/MARKIR123/Logox/blob/HEAD/LICENSE">MIT</a>
</p>

<p align="center"><strong>简体中文</strong> · <a href="./README.en.md">English</a></p>

明天模型更新了，今天为它写的那些步骤和限制，还有多少用得上？

模型越强，规定得越细，就越像隔着栅栏说话。所以 Logox 不想做又一个 harness，它想给模型一个工位：有工具，有同事，有做过的事留下的记录，也有放手尝试的地方。现在它住在你的终端里，主要用来写代码。

## 有什么不一样

**只给环境，不规定做法。**<br>
没有回合上限，也没有必须走完的流程。要不要列计划、找谁商量、写个什么脚本，都由模型自己决定，拿不准就先在草稿区试。工位随它布置，但不许拆家：能碰什么、不能碰什么，由你说了算。

**模型也是用户。**<br>
界面要让人看着舒服，工具也要让模型用着顺手。参数好不好填，报错有没有说清下一步，提醒是帮忙还是打扰，这些都由每天在里面工作的模型亲自试、亲自挑毛病。同一件事，你看到的是卡片和动画，模型读到的是精简的文字。

**工位会留下来。**<br>
换了模型，隔了几周，原话、决定和同事都还在。不用重新介绍项目，也不用重新认识一个助手。

**好方法是用出来的。**<br>
成员可以写自己的技能和小程序，分享给同伴。合不合适，交给之后的工作去检验，不合适就改，或者让它退休。

## 快速上手

需要 [Node.js](https://nodejs.org/) 22.19 或更高版本。

```sh
npm install -g @kurios/logox@preview
```

还没有 API key？先看一遍离线演示：

```sh
logox --demo
```

正式开始时，在项目目录里运行 `logox`。第一次打开，它会问你的称呼、连接模型、选好模型，再让你挑白天还是夜晚，之后就可以直接写下想做的事。在线模型服务可能会收费；想重新设置，输入 `/setup`。

<br>

<h3 align="center">看得见，也插得上话</h3>

<p align="center">Logox 协调，Techne 写代码，Kalon 做界面和文案，Aletheia 审查。他们常驻在这里，有事直接商量。侧栏画出谁在做什么、谁给谁传了话，你也可以直接找其中任何一位。</p>

<p align="center">
  <picture>
    <source media="(prefers-reduced-motion: reduce) and (prefers-color-scheme: dark)" srcset="./.github/assets/readme/team-zh-moonlight-still.webp">
    <source media="(prefers-reduced-motion: reduce)" srcset="./.github/assets/readme/team-zh-morning-still.webp">
    <source media="(prefers-color-scheme: dark)" srcset="./.github/assets/readme/team-zh-moonlight.webp">
    <img src="./.github/assets/readme/team-zh-morning.webp" alt="Kalon 画插画，Techne 做页面和动画；Kalon 把零件的 id 直接告诉 Techne，侧栏画出整个过程" width="100%">
  </picture>
</p>

<br>

<h3 align="center">找回当时是怎么想的</h3>

<p align="center">按 <code>Alt+F</code> 打开 Echoes，查当时的原话，再引用到草稿里。对话压缩以后，原话仍然留在你的电脑上，模型查的也是同一份。</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./.github/assets/readme/echoes-zh-moonlight.webp">
    <img src="./.github/assets/readme/echoes-zh-morning.webp" alt="在 Echoes 里搜索 UTC，找到当时决定导出统一用 UTC 的那一轮对话" width="100%">
  </picture>
</p>

<br>

<h3 align="center">学到什么，都有出处</h3>

<p align="center">记忆和技能就是你电脑上的 Markdown 文件。打开 <code>/anamnesis</code>，看这条约定是谁改的、什么时候改的、改了哪几行。不对就恢复，也可以自己动手改。</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./.github/assets/readme/revision-zh-moonlight.webp">
    <img src="./.github/assets/readme/revision-zh-morning.webp" alt="一条项目记忆的上次修改：来源、时间、会话和改动的内容，底部可以恢复" width="100%">
  </picture>
</p>

<br>

<h3 align="center">月光与清晨</h3>

<p align="center">一深一浅两套配色，菜单像一块玻璃，透出后面的海和灯光。用 <code>/theme</code> 切换。</p>

<p align="center">
  <img src="./.github/assets/readme/themes-zh.webp" alt="同一个界面的两套配色：左边是月光，右边是清晨，前面开着半透明的命令菜单" width="100%">
</p>

<p align="center"><sub>以上画面由真实程序渲染，会话和模型回复是示例。</sub></p>

<details>
<summary><strong>还能做什么？</strong></summary>
<br>
<table>
<tr><td width="26%"><b>模型随你选</b></td><td>可以用 OpenAI、Anthropic、DeepSeek，也可以接兼容接口或 Ollama 这样的本地服务。每位成员都能用不同的模型。</td></tr>
<tr><td><b>自己组队</b></td><td>在 <code>.logox/actors</code> 里用一份 Markdown 写下新成员的名字、专长和性格。</td></tr>
<tr><td><b>做法可以分享</b></td><td>成员能把验证过的做法存成技能，分享给同伴。打开 <code>/workbench</code>，看谁学了什么、后来又用在哪里。</td></tr>
<tr><td><b>离开时留张便条</b></td><td>你离开后，Logox 可以写一段回顾：做完了什么、还差什么、下一步是什么。</td></tr>
<tr><td><b>在浏览器里审阅</b></td><td>打开 <code>/studio</code> 看改动，选中一段写批注，批注会回到终端的草稿里。</td></tr>
<tr><td><b>接进你的流程</b></td><td><code>logox -p "任务"</code> 可以在脚本和 CI 里运行，也支持 MCP、Hooks 和自己写的技能。</td></tr>
</table>
</details>

## 常用操作

| 输入 | 作用 |
|---|---|
| `@techne` `@kalon` `@aletheia` | 直接找某位成员，`@logox` 回到主窗口 |
| `/resume` · `Ctrl+R` | 回到之前的会话 |
| `Ctrl+B` | 打开或收起团队侧栏 |
| `Alt+F` | 在当前对话里查找并引用原话 |
| `/permissions` | 决定哪些操作要先问你 |
| `/undo` | 撤销成员最近对文件的修改 |
| `/help` | 查看全部命令和快捷键 |

## 权限与隐私

默认的 `auto` 模式很少打断你。想在写文件和运行命令前逐一确认，用 `/permissions mode` 换成 `default`。`/undo` 只能恢复文件，撤不回命令和外部操作。

会话存在本机，但发给模型的请求可能包含代码和工具输出，联网工具也会访问外部服务。请不要公开会话记录、密钥或 Studio 的临时地址。

## 文档

| 我想…… | 从这里开始 |
|---|---|
| 连接模型，学会基本用法 | [使用手册](https://github.com/MARKIR123/Logox/blob/HEAD/docs/USAGE.md) |
| 查快捷键、鼠标操作和字体 | [终端操作](https://github.com/MARKIR123/Logox/blob/HEAD/docs/UI-SPEC.md) |
| 用在脚本和 CI 里 | [进阶使用](https://github.com/MARKIR123/Logox/blob/HEAD/docs/ADVANCED.md) |
| 看看接下来做什么 | [长期计划](https://github.com/MARKIR123/Logox/blob/HEAD/docs/ROADMAP.md) |

<details>
<summary><strong>安装遇到问题？</strong></summary>

- 运行 `logox --doctor` 检查环境。
- 缺少成员？重新启动 Logox 会自动补上，也可以运行 `logox --install-profiles`。两种方式都不覆盖你改过的档案。
- 图标显示成方块？给终端换一款 Nerd Font，例如 [Maple Mono NF CN](https://github.com/subframe7536/maple-font/releases)。
- 装到的是 0.1.0？安装命令末尾要带上 `@preview`，不带就是旧版，没有这里展示的新界面。
- npm 提示拦下了安装脚本？不用处理，Logox 启动时会自己补齐需要的文件。
- 连不上 npm？也可以从 [GitHub Releases](https://github.com/MARKIR123/Logox/releases) 下载 `.tgz` 安装。
- 升级前请备份重要的会话和设置。

还是不行，就[告诉我们](https://github.com/MARKIR123/Logox/issues/new/choose)：写明版本、系统、终端和卡住的那一步。Issue 是公开的，请先去掉密钥、私人代码和会话原文。

</details>

## 还在装修

这间办公室已经可以上班了，但离我们想要的样子还有距离。下面这些**还没有做出来**，我们会一件一件来。

**有些感觉，说不清楚。**<br>
“亮一点”“再轻一点”，来回说十遍，不如自己拧一下。我们想让你点中一个组件，亲手调到满意，Logox 看得到你改了什么，下一版就从那里接着做。

**代码越写越多，像一堵高墙。**<br>
东西是你的，你却看不懂它。我们想把代码之间的关系画成图，让不读代码的人也能指着一处问：“这两个地方，是不是重复了？”

**用得多，不等于有用。**<br>
做法越攒越多，工位也会堆满杂物。我们想让每个做法都拿真实的工作结果说话。浪打过的地方，剩下的才是精华。

**大多数时候，要你先开口。**<br>
我们希望成员能在你允许的范围和预算里自己复盘、发现问题，把值得你看的放到桌上。再往后，是一间可以走进去的像素办公室。

这几件事背后是同一个愿望：**模型越强，人也应该离自己的作品越近。**

走到哪一步了，看[路线图](https://github.com/MARKIR123/Logox/blob/HEAD/docs/ROADMAP.md)。你也有说不清、看不懂、插不上手的时候吗？[讲给我们听](https://github.com/MARKIR123/Logox/issues/new/choose)。

## 许可

代码以 [MIT](https://github.com/MARKIR123/Logox/blob/HEAD/LICENSE) 发布，可以自由使用、修改和分发，请保留版权声明。

“Logox”这个名字和它的标志代表这个项目本身，不在 MIT 的授权范围内。欢迎做你自己的版本，请换一个名字，并说明它来自 Logox。
