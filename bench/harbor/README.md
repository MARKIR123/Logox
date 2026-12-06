# 用 Harbor 跑公开测评

本目录把 LOGOX 接入 [Harbor](https://docs.harborframework.com/)，用来跑 Terminal-Bench 等公开测评集。所有命令都在 WSL（或任何 Linux）里执行，需要 Docker、uv 和 `uv tool install harbor`。

## 文件

| 文件 | 作用 |
|---|---|
| `build-bundle.sh` | 把 `npm pack` 出的包和 Node 22 打成一个 Linux 安装包（`~/logox-bench/logox-bundle.tar.gz`），题目容器里不用联网安装 |
| `logox_agent.py` | Harbor 适配器：安装包上传解压、写入配置、以 `logox --task-file … --output json --dangerously-skip-permissions` 运行、回收用量 |
| `run.sh` | 运行入口，其余参数原样传给 `harbor run` |
| `follow.py` | 实时查看每个题目容器里 LOGOX 的会话记录（思考、工具调用和结果、回复） |
| `audit.py` | 跑完后审查轨迹：工具报错、权限拒绝、超时、运行时注记 |
| `setup-proxy.sh`、`proxy-forward.py` | 让容器通过宿主机代理联网（评分脚本要现场下载 uv 和 pytest） |

## 用法

```bash
# 1. Windows 侧打包，WSL 侧生成安装包
npm pack --pack-destination <目录>
bash bench/harbor/build-bundle.sh <目录>/kurios-logox-<版本>.tgz

# 2. 每次重启 WSL 后，让容器能用代理（直连可省略）
bash bench/harbor/setup-proxy.sh

# 3. 运行；另开一个窗格看实时详情
bash bench/harbor/run.sh -d terminal-bench/terminal-bench-2-1 -n 4 --job-name tb21
python3 bench/harbor/follow.py

# 4. 审查轨迹
python3 bench/harbor/audit.py ~/logox-bench/jobs/tb21/
```

环境变量：`DEEPSEEK_API_KEY`（未设置时从 `~/.bashrc` 读取）、`LOGOX_MODEL`（默认 `deepseek/deepseek-flash`）、`LOGOX_THINKING`（默认 `auto`，即开启思考、强度用服务端默认值）、`LOGOX_BENCH_DIR`（默认 `~/logox-bench`）。

## 约定

- 容器里的 LOGOX 只读适配器写入的全新配置，不受本机 `~/.logox` 影响；Anamnesis 关闭。
- 权限检查全部跳过（`--dangerously-skip-permissions`），与 Harbor 下 Claude Code 的做法一致；题目容器用完即删。
- LOGOX 在 Harbor 的 agent 超时前 90 秒自行停止，保证仍能输出报告和用量；超时取自题目的 `task.toml`。
- 运行结束后，若 `.logox/` 是本次新建的，会先拷进日志再删除，评分脚本看到的工作目录只有任务本身的改动。
- 费用按 LOGOX 内置价格表（高峰价）估算，实际以服务商账单为准。
