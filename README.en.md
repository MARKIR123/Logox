<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/MARKIR123/Logox/master/assets/logo-light.svg">
    <img src="https://raw.githubusercontent.com/MARKIR123/Logox/master/assets/logo.svg" alt="Logox" width="320">
  </picture>
</p>

<p align="center">
  <strong>A persistent workspace for LLMs</strong><br>
  <a href="./README.md">简体中文</a> · English
</p>

<p align="center">
  <a href="#quick-start">Install</a> ·
  <a href="https://github.com/MARKIR123/Logox/tree/master/docs">Docs (中文)</a> ·
  <a href="https://github.com/MARKIR123/Logox/blob/master/docs/ROADMAP.md">Roadmap (中文)</a> ·
  <a href="https://github.com/MARKIR123/Logox/issues/new/choose">Feedback</a> ·
  <a href="https://github.com/MARKIR123/Logox/blob/master/LICENSE">MIT</a>
</p>

Logox keeps your conversations, project conventions, and skills on your machine. When you return to a project, your AI teammates can look up why a decision was made, reuse what worked, and pick up where you left off. Work with one teammate in your terminal, or have several write code, design interfaces, and review changes in parallel.

![A team working together in the Logox terminal](https://raw.githubusercontent.com/MARKIR123/Logox/master/assets/stage.svg)

<details>
<summary><strong>What can I do with Logox?</strong></summary>

- **Pick up where you left off.** Open a previous session with `/resume` to see progress and unfinished tasks.
- **Choose a model for each teammate.** Use one model across the team or mix providers such as OpenAI, Anthropic, and DeepSeek with local models served by Ollama.
- **Work in parallel.** Each teammate has a separate conversation window and works on the same project files.

The [GitHub preview](#github-preview) also lets you:

- **Share skills.** Teammates can turn a method that worked into a reusable skill. You can edit it and decide whether to share it with the team.
- **Find the original wording.** Press `Alt+F` to search conversations in the current window and quote a passage in your draft. Teammates can search the same history.
- **Review changes together.** Run `/studio` to open a local review page in your browser. Select a passage, add a comment, and send it back to your terminal draft.

</details>

## Quick start

Install **one** of the following versions. Both use the `logox` command. We recommend [Node.js 24 LTS](https://nodejs.org/) and an interactive terminal. Back up important sessions and settings before switching versions.

### GitHub preview

For shared skills, conversation search, and browser annotations, install [0.2.0-preview.1](https://github.com/MARKIR123/Logox/releases/tag/v0.2.0-preview.1). The preview requires Node.js 22.19.0 or later.

```sh
npm install -g https://github.com/MARKIR123/Logox/releases/download/v0.2.0-preview.1/kurios-logox-0.2.0-preview.1.tgz
```

### npm · 0.1.0

[npm 0.1.0 guide (中文)](https://github.com/MARKIR123/Logox/blob/25e31a638a078095f5ee6580633530d5d7187890/docs/USAGE.md) · Requires Node.js 24 or later. Code search requires [ripgrep](https://github.com/BurntSushi/ripgrep) (`rg`).

```sh
npm install -g @kurios/logox
```

## Start a session

Run `logox --demo` for an offline demo. No API key is needed. To exit, clear any text selection and press `Ctrl+C` twice.

Run `logox` in your project directory. Use `/login` to connect a provider, then `/model` to choose a model. Online providers may charge for usage.

Type a task in the main window and `@logox` will coordinate the work. You can also address a teammate directly: `@techne` for engineering, `@kalon` for interface design and copy, or `@aletheia` for reviews and debugging.

**Permissions and privacy:** Check `/permissions`. For manual approval of file writes and commands, choose `default` in `/permissions mode`. `/undo` cannot reverse shell commands or external actions. Model requests may include code and tool output. Online tools also contact external services. Keep session logs, credentials, and temporary Studio URLs private.

<details>
<summary><strong>Installation and troubleshooting</strong></summary>

- Check your installed version with `npm list -g @kurios/logox --depth=0`. Type `/help` in Logox to see the available commands.
- If you skipped installation scripts and teammates are missing, run `logox --install-profiles`. On the preview, run `logox --doctor` to check your setup.
- If icons appear as squares, set your terminal font to a Nerd Font such as [Maple Mono NF CN](https://github.com/subframe7536/maple-font/releases).

When [reporting an issue or sharing feedback](https://github.com/MARKIR123/Logox/issues/new/choose), include the installation method, version, OS, terminal, and the step where you got stuck. Issues are public. Remove credentials, private code, conversations, and sensitive diagnostic data before posting.

</details>
