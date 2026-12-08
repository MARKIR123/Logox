# 用 Harbor 跑公开测评

本目录把 LOGOX 接入 [Harbor](https://docs.harborframework.com/)，用来跑 Terminal-Bench 等公开测评集。所有命令都在 WSL（或任何 Linux）里执行，需要 Docker、uv 和 `uv tool install harbor`。

## 文件

| 文件 | 作用 |
|---|---|
| `pack-clean.sh` | 在 Windows（Git Bash）里对指定提交（默认 `HEAD`）建临时 worktree，`npm ci` 并 `npm pack`，输出 tgz 路径；不含未提交改动，并在 tgz 旁留下 `.commit` 记录提交 |
| `build-bundle.sh` | 把 `npm pack` 出的包和 Node 22 打成一个 Linux 安装包（`~/logox-bench/logox-bundle.tar.gz`），题目容器里不用联网安装 |
| `logox_agent.py` | Harbor 适配器：安装包上传解压、写入配置、以 `logox --task-file … --output json --dangerously-skip-permissions` 运行、回收用量 |
| `run.sh` | 运行入口，其余参数原样传给 `harbor run` |
| `follow.py` | 实时查看每个题目容器里 LOGOX 的会话记录（思考、工具调用和结果、回复） |
| `audit.py` | 跑完后审查轨迹：工具报错、权限拒绝、超时、运行时注记 |
| `setup-proxy.sh`、`proxy-forward.py` | 让容器通过宿主机代理联网（评分脚本要现场下载 uv 和 pytest）；DeepSeek 与 Debian/Ubuntu 的 apt 镜像（`deb.debian.org`、`security.debian.org`、`archive.debian.org`、`archive.ubuntu.com`、`security.ubuntu.com`、`ports.ubuntu.com`）写进 Docker 的 `noProxy` 直连，因为 Clash 偶尔对 apt 下载回 502，而镜像直连约一秒即可 |

## 用法

```bash
# 1. Windows 侧（Git Bash）从干净提交打包，WSL 侧生成安装包
bash bench/harbor/pack-clean.sh [提交，默认 HEAD] [输出目录]      # 打印 tgz 路径
bash bench/harbor/build-bundle.sh <tgz 路径>                       # WSL 内；优先采用 <tgz>.commit 记录的提交

# 2. 每次重启 WSL 后，让容器能用代理（直连可省略）
bash bench/harbor/setup-proxy.sh

# 3. 运行（--job-name 必填，run.sh 靠它把清单写进作业目录）；另开一个窗格看实时详情
bash bench/harbor/run.sh -d terminal-bench/terminal-bench-2-1 -n 4 --job-name tb21
python3 bench/harbor/follow.py

# 4. 审查轨迹
python3 bench/harbor/audit.py ~/logox-bench/jobs/tb21/
```

环境变量：`LOGOX_RECORD=1`（给 `harbor run` 加 `--record`，见下）、`DEEPSEEK_API_KEY`（未设置时从 `~/.bashrc` 读取）、`LOGOX_MODEL`（默认 `deepseek/deepseek-flash`）、`LOGOX_THINKING`（默认 `low`，与 Harness Leaderboard 的 low 档对齐；`auto` 在 DeepSeek 上等于服务端默认的 high）、`LOGOX_BENCH_DIR`（默认 `~/logox-bench`）。

## 约定

- 容器里的 LOGOX 只读适配器写入的全新配置，不受本机 `~/.logox` 影响；Anamnesis 关闭。
- 权限检查全部跳过（`--dangerously-skip-permissions`），与 Harbor 下 Claude Code 的做法一致；题目容器用完即删。
- LOGOX 在 Harbor 的 agent 超时前 90 秒自行停止，保证仍能输出报告和用量；超时取自题目的 `task.toml`。
- 运行结束后，若 `.logox/` 是本次新建的，会先拷进日志再删除，评分脚本看到的工作目录只有任务本身的改动。
- 与官方环境的偏差（仅基础设施，LOGOX 运行结束之后才生效，agent 看不到）：适配器参数 `apt_repair`（默认开，`--ak apt_repair=false` 关闭）在 LOGOX 退出后以 root 向容器写入 `/etc/apt/apt.conf.d/80-bench-retries`（`Acquire::Retries "5"`），并且当 apt 源含 `bullseye-security` 时把它改指 `archive.debian.org` 并关闭 `Check-Valid-Until`。原因：题目自带的评分脚本 `/tests/test.sh` 先 `apt-get update && apt-get install -y curl` 再装 uv；Debian 11 已停止维护，`deb.debian.org/debian-security` 上的 bullseye 软件包已被移走（直连和走代理都是 404，`qemu-startup`、`qemu-alpine-ssh` 因此无法评分），只能从 `archive.debian.org` 取。
- 评分脚本装 curl 失败也可能是 agent 自己造成的：agent 在容器里 `apt-get install` 时撞上超时被杀，会留下半配置的包（例如 `ca-certificates`），评分脚本里的 curl 随后报 `error setting certificate file`（`extract-moves-from-video` 即如此），这属于 agent 结果，适配器不做修复。
- 费用按 LOGOX 内置价格表（高峰价）估算，实际以服务商账单为准。

## 每次运行的记录

`run.sh` 要求必须带 `--job-name <名字>`，缺失时直接报错退出。启动 Harbor 前，它把 `~/logox-bench/jobs/<名字>/logox-manifest.json` 写好：UTC 开始时间、LOGOX 版本、`build-bundle.sh` 留下的 `bundle-info.json`（所打包提交的 git 哈希、是否有未提交改动；经 `pack-clean.sh` 打包时恒为 `false`、安装包 sha256、Node 版本）、模型、思考强度、适配器参数、`harbor --version` 和完整的 `harbor run` 参数。清单不含 API 密钥（密钥只存在于环境变量）。

每个题目目录（`jobs/<名字>/<题目>__<随机串>/`）里 `agent/` 保存：

| 路径 | 内容 |
|---|---|
| `logox.json`、`logox.stderr.log`、`exit-code` | 无头运行的报告（含用量）、详细日志、退出码 |
| `logox-home/` | 容器里整个 `$HOME/.logox`（`config.toml`、`actors`、`projects/<key>/state/sessions/...` 会话记录等）；旧版本的试验只有 `logox-projects/`，`audit.py` 两种布局都认 |
| `scratchpad.tar.gz` | 各角色的临时目录 `<tmpdir>/logox-scratchpad`（临时脚本、被转存的超长工具输出 `tool-results/`、后台任务日志）；排除 `venv*`、`.venv`、`node_modules`、`__pycache__`、`site-packages`、`.cache`，跳过大于 20 MB 的文件，打包失败也不影响运行 |
| `workspace-changes.tar.gz`、`workspace-changes.txt` | LOGOX 报告（`logox.json` 的 `changedFiles`）改动过的文件：仍存在、是普通文件且小于 20 MB 的打进压缩包（报告里的绝对路径去掉开头的 `/` 存放，`.logox/` 下的不收，另见 `project-logox/`）；`.txt` 列出全部条目及结果（`kept`、`missing`、`skipped (原因)`）。用 LOGOX 自带的 node 解析，镜像无 python 也可用，失败不影响运行 |
| `project-logox/` | 工作目录下本次运行产生的 `.logox/`（运行后会从工作目录删除） |
| `task.md` | 发给 LOGOX 的任务文本 |

题目目录的其余部分是 Harbor 自己的：`verifier/`（评分输出与 reward）、`result.json`、`trial.log`、`artifacts/`。

`--record` 是 Harbor 的工作区变更记录（写入 `workspace/history.jsonl` 与 `workspace/contents/`），它通过 SSH 在容器里运行 `python3`，所以镜像里没有 python3 时（例如 `harbor/hello-world` 的 ubuntu:24.04）整个试验会在 agent 启动前报错。因此默认关闭，确认题目镜像带 python3 后用 `LOGOX_RECORD=1 bash run.sh ...` 打开。
