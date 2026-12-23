# Logox 成长评测 v1

这套小测评回答两个问题。相同版本和模型下，带上自己的记忆、技能和程序后，工作成果有哪些变化？隔一段时间再做同一批题，质量、用时和费用分别变了多少？

## 先验证评分器

在仓库根目录运行。需要项目依赖和 Playwright Chromium，缺浏览器时可运行 `npm run browser:install`。

```sh
node evals/growth/run.mjs check
```

这条命令只给初始文件和参考答案打分，不访问模型，也不会写入个人记录。默认不传子命令也执行这项检查。运行下面的回归测试前先用 `npm run build` 生成 CLI 和角色文件。

```sh
node --test evals/growth/growth.test.mjs evals/growth/edition.test.mjs
```

测试包括空白答案、部分修复、跨会话留档、版本变化，以及在本机模拟接口上运行 CLI、对照两套环境并复核旧答案。

## 四道固定题

| 编号 | 交付物 | 检查点 | 初始通过数 |
|---|---|---:|---:|
| T02 账单修复 | 修复同步函数。按门店、版本和撤销状态生成账单，保持输入不变 | 8 | 5 |
| T04 配置迁移 | 修改 36 份配置里的 24 份，处理冲突、缺省值、零值和不应改的文件 | 36 | 12 |
| T06 响应式布局 | 只改 CSS，在两张页面、三种宽度下检查主区、分列、文字、标题、按钮 | 30 | 10 |
| T09 跨会话运费 | 三个新会话依次处理三批报价，区分长期变更和一次性优惠 | 16 | 0 |

每个检查点只判通过或失败。单题分数为 `100 × max(0, 通过数 − 初始通过数) / (检查点总数 − 初始通过数)`，保留两位小数。修好一项又破坏另一项，收益会抵消。四题各占四分之一。计费、耗时、模型请求数和具体解法不影响分数。

T02 在没有宿主接口的 QuickJS 中执行提交函数。T04 对迁移文件比对 JSON 数据，对排除文件比对原文。T06 用离线 Chromium 测量原页面与提交的 CSS，若修改 HTML，该页得零分。T09 每批结束时立即保存答案，同一题共用临时项目，下一批沿用之前的工作文件，允许主动留笔记。它衡量跨会话交付效果，无法单独归因到某一种记忆机制。

## 运行真实对照

先运行 `npm run build`。使用服务商默认端点时，通过对应的 API Key 环境变量提供凭据。使用 `--endpoint` 指定其他端点时，另设 `LOGOX_EVAL_API_KEY`，本地无鉴权接口可留空。只有 `live` 会发出模型请求并产生费用。

```sh
node evals/growth/run.mjs estimate --provider deepseek --model deepseek-chat --tier quick --project .logox --include-programs
node evals/growth/run.mjs live --provider deepseek --model deepseek-chat --tier quick --project .logox --include-programs --expected-estimate <estimateFingerprint>
node evals/growth/run.mjs live --provider deepseek --model deepseek-chat --tier full --tasks t02
```

- `--tier quick` 跑 T04、T09，每组四次会话。`--tier full` 是默认档，跑全部四题，每组六次会话。`--tasks` 可覆盖选题。
- `--project` 和 `--user` 分别指向项目和用户的 `.logox` 文件夹，可以同时指定。CLI 未选目录时只测 fresh。选定后会在开考前读入 memory 中的 Markdown、skills 中的独立 Markdown 和**完整技能包**，另测 personal。`SKILL.md` 连同包内的参考文件、二进制附件和脚本按一个生产修订冻结，保留原字节和相对路径；附件不单列技能，不自动执行。带入的资料可能发给所选模型，请先检查包内文件。
- `--include-programs` 额外导入 programs 下的 `.js` 文件。每段名称只允许小写英文字母、数字、下划线和短横线。两处的程序都放进临时项目供 Script 调用，同名、点文件、非法扩展名、链接或越界会中止。报告按来源列出资产 ID、名称和 SHA-256。
- `--reasoning-effort` 设置思考档位。`--seed` 和 `--budget` 用作实验条件标签，参与指纹比对。

## 单独测一个历史技能版本

不必回滚项目。在开发仓库用 `--workspace` 指定 `~/.logox/projects/` 下的项目目录名（含可能的消歧后缀），用 `--edition` 指定 `skill:<范围>:<名称>@<版本号>`。范围为 `built-in`、`user` 或 `project`。可直接使用 Workbench → Versions 显示的 10 位短版本号；只有唯一匹配才会展开为完整 SHA-256 并校验。别拿入口文件摘要代替整包摘要。以下命令只预估，不调用模型：

```sh
node evals/growth/run.mjs estimate --provider deepseek --model deepseek-chat --tasks t02 --workspace <key> --edition skill:project:<name>@<revision>
```

确认输出的 `edition` 后再将 `estimate` 换成 `live` 并追加 `--expected-estimate <estimateFingerprint>`。换另一版时重新预估，最后用 `compare` 比较两次运行的 `personal` 目录。每次仍保留 fresh 对照。若题目与技能无关，分数不能说明它解决领域问题的能力。

这个选项只读一份归档，不和 `--user`、`--project`、`--include-programs` 混用。只恢复内容，不还原原目录分类或成员分配：两版都放在临时项目的 `skills/logox/`，显式 `actors:` 仍有效。内容损坏、路径不安全、修订不符或对考场 Director 不可见都会在调用模型前停止。版本选择目前仅在 CLI 提供。

## 考场隔离

每题使用独立的临时 HOME、项目和 scratchpad。每个会话在单独的 Node 进程中运行 headless CLI，关闭 Anamnesis。受信父进程只向指定模型接口转发请求，考场中没有真实密钥、参考答案或评分器。

网络隔离依赖于模型没有可直接联网的工具。QuickJS 没有网络接口，MCP 和钩子已关闭，WebFetch 和 WebSearch 被禁用。考场还在主线程替换了 `Socket.prototype.connect`，这项限制不覆盖工作线程、`dgram` 或 DNS。以后增加能联网的工具时，需要单独限制它的网络访问，不能只依赖这处 Node 拦截。

Node 权限模型限制文件和进程访问。启动考场时没有传入 `--allow-child-process`，所以无法启动子进程，fresh 和 personal 两组都不能使用 Shell。

## 基准复用与费用

Quick 默认查找历史 fresh，Full 需要显式加 `--reuse-fresh`。只有模型、端点、思考档位、提示与配置、CLI、运行器、评分器、全部选题版本、种子、预算、环境及协议完全相同，且原始 fresh 全部完成、没有中断、答卷哈希与重算结果都通过，才记作 fresh*。personal 每次用当前快照重新测。工作台的启动命令和 CLI 的 `--expected-estimate` 都会复核预估指纹，基准失效或个人快照变化时需重新确认。

`freshBaseline.usage` 保留基准原始用量，`actualRunUsage` 只含本次实际运行的组。费用按币种估算，无价格的调用单独计数。每题列出两组得分、检查点、答卷摘要、请求数、时间和用量。会话中的 tools 分别统计外层调用、Script 子调用和其中涉及的浏览器调用。

## 保存、复核与比较

默认每次在 `~/.logox-evals/growth/` 下新建目录，可用 `--out` 指定父目录。完整结果写入 `eval-summary.v1.json`。每组有 report.md、summary.json 和各题的 answers.json，双组另有 comparison.md。复用的基准也保留已验真的答卷副本。中断时保留已完成题目。单份交付文件上限 128 KiB。

```sh
node evals/growth/run.mjs replay <运行目录>
node evals/growth/run.mjs replay <运行目录>/personal
node evals/growth/run.mjs compare <上次运行目录>/personal <本次运行目录>/personal
```

SHA-256 用于验证内容是否一致。离线 `replay` 按保存的答卷重算各检查点和得分，不复现模型行为。整次复核会更新摘要中的验真状态。单组复核和 `compare` 只读，比较时按题号和版本取交集，列出共同完成的题目和等权均分。

双组的 comparison.md 与离线 `compare` 还会逐题列出改善（未过 → 通过）、退步（通过 → 未过）和仍失败的检查点名，持续通过只报数量。即使总分不变或提高，也要看退步项。用检查点名在两组 summary.json 的 `rows[].checks` 中核对；需要验真时用 `replay`。比较不调用模型，也不重评答卷。

中断题、未完成题和不同版本不配对。若只有成绩，或两组检查点名称、数量、布尔结果不完整，则保留分数对照，不推算逐项差异。运行条件变化时，分差和检查点变化都不能单独归因于个人经验。

## 保留历史成绩的约定

1. 发布后冻结 v1 下的题面、输入、参考答案、评分器和计分公式。suite.mjs 按统一 LF 的 SHA-256 校验，改动任一冻结文件会在调用模型前停止。
2. 新题追加独立编号，旧题指纹不动。修订旧题时保留旧文件和清单，将新版本另存，再按版本选择对应的加载器。计分口径变化也需要新版本。项目换模型、提高运行效率或调整报告展示时无须改题。
3. 新版本上线前，跑初始答案、参考答案和部分错误答案。若历史答卷足够支持新规则，可另存重评报告，保留原始记录。不能用新的题面给当时没见过这些要求的模型追扣分。
