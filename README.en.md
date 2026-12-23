<p align="center">
  <picture>
    <source media="(max-width: 420px) and (prefers-color-scheme: light)" srcset="./assets/logo-light.svg">
    <source media="(max-width: 420px)" srcset="./assets/logo.svg">
    <source media="(prefers-color-scheme: light)" srcset="./.github/assets/masthead-light.svg">
    <img src="./.github/assets/masthead.svg" alt="Logox" width="880">
  </picture>
</p>

<p align="center">
  <strong>A persistent workspace for LLMs</strong><br>
  <a href="#quick-start">Install</a> ·
  <a href="https://github.com/MARKIR123/Logox/tree/master/docs">Docs</a> ·
  <a href="https://github.com/MARKIR123/Logox/blob/master/docs/ROADMAP.md">Roadmap</a> ·
  <a href="https://github.com/MARKIR123/Logox/issues/new/choose">Feedback</a> ·
  <a href="./README.md">中文</a>
</p>

<p align="center">
  <a href="./.github/assets/terminal.png">
    <picture>
      <source media="(max-width: 640px)" srcset="./.github/assets/terminal-small.png">
      <img src="./.github/assets/terminal.png" alt="Logox recalls the time zone decision with Echoes. Techne fixes CSV export, Kalon labels the column UTC, and Aletheia checks three time zones." width="100%">
    </picture>
  </a>
</p>

Work with one AI teammate in your terminal or have several work in parallel on the same project. Logox keeps conversations, project notes, and skills on your machine. In later sessions, teammates can look up past decisions and reuse methods they’ve shared.

## Quick start

Install **one** of the following versions. Both use the `logox` command. We recommend [Node.js 24 LTS](https://nodejs.org/) and an interactive terminal. Back up important sessions and settings before switching versions.

### GitHub preview

[0.2.0-preview.1](https://github.com/MARKIR123/Logox/releases/tag/v0.2.0-preview.1) includes skill sharing, conversation search, and browser annotations. Requires Node.js 22.19.0 or later.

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

Run `logox` in your project directory. Use `/login` to connect a provider and `/model` to choose a model. Online providers may charge for usage.

Type a task in the main window and `@logox` will coordinate the work. You can also address a teammate directly: `@techne` for engineering, `@kalon` for interface design and copy, or `@aletheia` for reviews and debugging.

Use `/resume` to reopen a session and continue your work.

<details>
<summary><strong>Project memory, skills, and teamwork</strong></summary>

- **Work alone or together.** Use one model or assign different models to teammates. They share the project files and keep separate conversations. Connect OpenAI, Anthropic, DeepSeek, or a local service such as Ollama.
- **Project memory** lives in editable Markdown files under `.logox/memory/`. Changes to these notes stay with this project.

In the [GitHub preview](#github-preview):

- **Echoes** · Press `Alt+F` to find a passage in the current conversation and quote it in a draft. The model can search the same history.
- **Workbench** · Open `/workbench` to see which skills teammates have learned, shared, and used again.
- **Studio** · Open `/studio` to review a change in your browser. Select a passage and send your comment back to the terminal draft.

</details>

**Permissions and privacy:** Check `/permissions`. For manual approval of file writes and commands, choose `default` in `/permissions mode`. `/undo` cannot reverse shell commands or external actions. Model requests may include code and tool output. Online tools also contact external services. Keep session logs, credentials, and temporary Studio URLs private.

<details>
<summary><strong>Installation and troubleshooting</strong></summary>

- Check your installed version with `npm list -g @kurios/logox --depth=0`. Type `/help` in Logox to see the available commands.
- If you skipped installation scripts and teammates are missing, run `logox --install-profiles`. On the preview, run `logox --doctor` to check your setup.
- If icons appear as squares, set your terminal font to a Nerd Font such as [Maple Mono NF CN](https://github.com/subframe7536/maple-font/releases).

When [reporting an issue or sharing feedback](https://github.com/MARKIR123/Logox/issues/new/choose), include the installation method, version, OS, terminal, and the step where you got stuck. Issues are public. Remove credentials, private code, conversations, and sensitive diagnostic data before posting.

</details>

[MIT License](https://github.com/MARKIR123/Logox/blob/master/LICENSE)
