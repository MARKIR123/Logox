"""Harbor installed-agent adapter for LOGOX.

Runs `logox -p` (headless mode, see src/headless.ts) inside a Harbor task container.
The agent ships as one prebuilt tarball (bench/harbor/build-bundle.sh): Node 22 plus the
installed package under /opt/logox, so a task image needs only tar and gzip, no network
for the install.

    harbor run -d terminal-bench@2.0 -a logox_agent:Logox -m deepseek/deepseek-flash \
        --ak bundle=$HOME/logox-bench/logox-bundle.tar.gz

The model is `<logox provider>/<model>`; the provider's key variable (DEEPSEEK_API_KEY for
the built-in deepseek provider) is forwarded from the host environment.
"""

import json
import os
import shlex
import tomllib
from pathlib import Path
from typing import override

from harbor.agents.installed.base import BaseInstalledAgent, with_prompt_template
from harbor.environments.base import BaseEnvironment
from harbor.models.agent.context import AgentContext

_REMOTE_BUNDLE = "/tmp/logox-bundle.tar.gz"
_REMOTE_TASK = "/tmp/logox-task.md"
_LOGS = "/logs/agent"
_KEY_VARIABLES = ("DEEPSEEK_API_KEY",)
# LOGOX stops this long before Harbor's agent timeout, leaving time to cancel, write its report and copy the session out.
_TIMEOUT_MARGIN_SEC = 90

# Actors' scratchpad (temp scripts, offloaded tool output, job logs): tarred without bulky reproducible trees or files over 20 MB.
# Only busybox/GNU tar and gzip are assumed; never fails the run.
_SCRATCHPAD_COPY = (
    '''pad="$(/opt/logox/bin/node -p 'require("os").tmpdir()' 2>/dev/null || echo /tmp)/logox-scratchpad"; '''
    '[ -d "$pad" ] && { find "$pad" -type f -size -20M '
    "! -path '*/venv*' ! -path '*/.venv/*' ! -path '*/node_modules/*' ! -path '*/__pycache__/*' "
    "! -path '*/site-packages/*' ! -path '*/.cache/*' -print "
    f'| tar -czf {_LOGS}/scratchpad.tar.gz -T - 2>/dev/null || true; }}; '
)

# Files LOGOX reports as changed (`changedFiles` of the headless report; relative to the working directory, else absolute): regular files
# under 20 MB go into workspace-changes.tar.gz, every entry with its outcome into workspace-changes.txt. `.logox/` is handled separately.
# Parsed with the bundled node because the task image may lack python; never fails the run.
_CHANGES_SCRIPT = r"""
const fs = require('fs'), path = require('path');
const lines = fs.readFileSync(process.argv[1], 'utf8').trim().split('\n');
let files = [];
try { files = JSON.parse(lines[lines.length - 1]).changedFiles || []; } catch {}
const keep = [], log = [];
for (const file of files) {
  const rel = path.relative(process.cwd(), path.resolve(file)).split(path.sep).join('/');
  if (rel === '.logox' || rel.startsWith('.logox/') || file.split('/').includes('.logox')) { log.push('skipped (.logox)\t' + file); continue; }
  let st; try { st = fs.statSync(file); } catch { log.push('missing\t' + file); continue; }
  if (!st.isFile()) log.push('skipped (not a regular file)\t' + file);
  else if (st.size >= 20 * 1024 * 1024) log.push('skipped (over 20 MB)\t' + file);
  else { keep.push(file); log.push('kept\t' + file); }
}
fs.writeFileSync(process.argv[2], log.join('\n') + (log.length ? '\n' : ''));
fs.writeFileSync(process.argv[3], keep.join('\n') + (keep.length ? '\n' : ''));
"""
_CHANGES_COPY = (
    f"/opt/logox/bin/node -e {shlex.quote(_CHANGES_SCRIPT)} {_LOGS}/logox.json {_LOGS}/workspace-changes.txt /tmp/logox-changes.list 2>/dev/null "
    f"&& [ -s /tmp/logox-changes.list ] && {{ tar -czf {_LOGS}/workspace-changes.tar.gz -T /tmp/logox-changes.list 2>/dev/null || true; }}; "
    "rm -f /tmp/logox-changes.list; "
)

# Infra robustness for the task-owned verifier (`apt-get update && apt-get install -y curl`), applied after LOGOX has finished so the agent
# never sees it: apt retries transient failures, and Debian bullseye (end of life: its security packages left deb.debian.org and now
# answer 404 there) is pointed at archive.debian.org, whose expired Release files need Check-Valid-Until off.
_APT_REPAIR = r"""
[ -d /etc/apt/apt.conf.d ] || exit 0
printf 'Acquire::Retries "5";\n' > /etc/apt/apt.conf.d/80-bench-retries
for f in /etc/apt/sources.list /etc/apt/sources.list.d/*; do
  [ -f "$f" ] && grep -q 'bullseye-security' "$f" || continue
  sed -i 's|deb.debian.org/debian-security|archive.debian.org/debian-security|g; s|security.debian.org/debian-security|archive.debian.org/debian-security|g' "$f"
  printf 'Acquire::Check-Valid-Until "false";\n' > /etc/apt/apt.conf.d/81-bench-archive
done
exit 0
"""

_WRAPPER = """#!/bin/sh
exec /opt/logox/bin/node /opt/logox/lib/node_modules/@kurios/logox/dist/src/cli.js "$@"
"""


class Logox(BaseInstalledAgent):
    def __init__(self, *args, bundle: str | None = None, thinking: str = "auto",
                 permission_mode: str = "creative", skip_permissions: bool | str = True,
                 apt_repair: bool | str = True, **kwargs):
        super().__init__(*args, **kwargs)
        self._bundle = Path(bundle or Path.home() / "logox-bench" / "logox-bundle.tar.gz").expanduser()
        self._thinking = thinking
        self._permission_mode = permission_mode
        self._skip_permissions = str(skip_permissions).lower() not in ("false", "0", "no")
        self._apt_repair = str(apt_repair).lower() not in ("false", "0", "no")

    @staticmethod
    @override
    def name() -> str:
        return "logox"

    @override
    def get_version_command(self) -> str | None:
        return "/opt/logox/bin/node -p \"require('/opt/logox/lib/node_modules/@kurios/logox/package.json').version\""

    @override
    async def install(self, environment: BaseEnvironment) -> None:
        if not self._bundle.is_file():
            raise FileNotFoundError(f"LOGOX bundle not found: {self._bundle} (run bench/harbor/build-bundle.sh)")
        await environment.upload_file(self._bundle, _REMOTE_BUNDLE)
        wrapper = shlex.quote(_WRAPPER)
        await self.exec_as_root(environment, command=(
            f"tar -xzf {_REMOTE_BUNDLE} -C / && rm -f {_REMOTE_BUNDLE} && "
            f"printf '%s' {wrapper} > /usr/local/bin/logox && chmod 755 /usr/local/bin/logox && "
            "/opt/logox/bin/node --version"))

    @override
    async def configure(self, environment: BaseEnvironment) -> None:
        provider, _, model = (self.model_name or "deepseek/deepseek-flash").partition("/")
        config = "\n".join([
            "[provider]",
            f"name = {json.dumps(provider)}",
            f"model = {json.dumps(model)}",
            f"thinking_effort = {json.dumps(self._thinking)}",
            "",
            "# Idle memory work is not part of solving the task.",
            "[anamnesis]",
            "recap = false",
            "dream = false",
            "",
        ])
        await self.exec_as_agent(environment, command=(
            'mkdir -p "$HOME/.logox" && '
            f'printf "%s" {shlex.quote(config)} > "$HOME/.logox/config.toml" && '
            "logox --install-profiles >/dev/null"))

    @override
    @with_prompt_template
    async def run(self, instruction: str, environment: BaseEnvironment, context: AgentContext) -> None:
        local_task = self.logs_dir / "task.md"
        local_task.write_text(instruction, encoding="utf-8")
        await environment.upload_file(local_task, _REMOTE_TASK)
        env = {name: os.environ[name] for name in _KEY_VARIABLES if os.environ.get(name)}
        # Stop LOGOX just before Harbor's own agent timeout: a killed `docker exec` leaves the process working inside the container
        # while the verifier runs, and loses the usage report. Harbor hands the timeout only to its oracle agent, so read it from the task.
        budget = self._agent_timeout_sec()
        guard = f"--timeout {max(1.0, (budget - _TIMEOUT_MARGIN_SEC) / 60):.2f} " if budget else ""
        # Exit 0 whatever LOGOX returns: the verifier judges the work, and the report must still be collected.
        # LOGOX keeps its plans under `<project>/.logox/`: copied into the logs, then removed when the run created the folder, so the
        # verifier sees the workspace as the task left it plus the agent's own work.
        await self.exec_as_agent(environment, env=env, command=(
            f"mkdir -p {_LOGS}; "
            "[ -e .logox ] && had_logox=1 || had_logox=; "
            f"logox --task-file {_REMOTE_TASK} --output json --verbose {guard}"
            f"--permission-mode {shlex.quote(self._permission_mode)} "
            # The task container is disposable, as for Claude Code's --dangerously-skip-permissions under Harbor.
            f"{'--dangerously-skip-permissions ' if self._skip_permissions else ''}"
            f"> {_LOGS}/logox.json 2> {_LOGS}/logox.stderr.log; "
            f"echo $? > {_LOGS}/exit-code; "
            f'cp -r "$HOME/.logox" {_LOGS}/logox-home 2>/dev/null; '
            + _SCRATCHPAD_COPY + _CHANGES_COPY +
            f'[ -d .logox ] && cp -r .logox {_LOGS}/project-logox 2>/dev/null; '
            '[ -z "$had_logox" ] && rm -rf .logox; '
            "exit 0"))
        if self._apt_repair:
            await self.exec_as_root(environment, command=_APT_REPAIR)

    def _agent_timeout_sec(self) -> float | None:
        """The trial's agent timeout as Harbor computes it: the override, else the task's `[agent] timeout_sec`, times the multiplier."""
        try:
            trial = json.loads((self.logs_dir.parent / "config.json").read_text(encoding="utf-8"))
            agent = trial.get("agent") or {}
            base = agent.get("override_timeout_sec")
            if base is None:
                task = trial["task"]
                digest = str(task["ref"]).removeprefix("sha256:")
                toml = Path.home() / ".cache" / "harbor" / "tasks" / "packages" / task["name"] / digest / "task.toml"
                base = tomllib.loads(toml.read_text(encoding="utf-8"))["agent"]["timeout_sec"]
            multiplier = trial.get("agent_timeout_multiplier") or trial.get("timeout_multiplier") or 1.0
            seconds = float(base) * float(multiplier)
            cap = agent.get("max_timeout_sec")
            return min(seconds, float(cap)) if cap else seconds
        except (OSError, KeyError, TypeError, ValueError):
            self.logger.warning("LOGOX: agent timeout unknown; running without a self-timeout")
            return None

    @override
    def populate_context_post_run(self, context: AgentContext) -> None:
        report_path = self.logs_dir / "logox.json"
        try:
            report = json.loads(report_path.read_text(encoding="utf-8").strip().splitlines()[-1])
        except (OSError, ValueError, IndexError):
            return
        usage = report.get("usage") or {}
        context.n_input_tokens = usage.get("inputTokens")
        context.n_cache_tokens = usage.get("cacheReadTokens")
        context.n_output_tokens = usage.get("outputTokens")
        context.cost_usd = usage.get("costUsd")
        context.metadata = {**(context.metadata or {}), "logox_status": report.get("status"),
                            "logox_actors": report.get("actors"), "logox_errors": report.get("errors")}
