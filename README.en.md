<p align="center">
  <picture>
    <source media="(prefers-reduced-motion: reduce) and (prefers-color-scheme: dark)" srcset="./.github/assets/readme/start-en-moonlight-still.webp">
    <source media="(prefers-reduced-motion: reduce)" srcset="./.github/assets/readme/start-en-morning-still.webp">
    <source media="(prefers-color-scheme: dark)" srcset="./.github/assets/readme/start-en-moonlight.webp">
    <img src="./.github/assets/readme/start-en-morning.webp" alt="The Logox start page: a pixel sea, recent sessions and the four teammates" width="100%">
  </picture>
</p>

<h1 align="center">Logox</h1>

<p align="center">
  <strong>A persistent workspace for LLMs</strong><br>
  We provide the environment. The model decides how to work.
</p>

<p align="center">
  <a href="https://www.bilibili.com/video/BV1XjS8z2EeU/">Watch the film (中文)</a> ·
  <a href="#install">Install</a> ·
  <a href="https://github.com/MARKIR123/Logox/tree/HEAD/docs">Docs (中文)</a> ·
  <a href="https://github.com/MARKIR123/Logox/blob/HEAD/docs/ROADMAP.md">Roadmap (中文)</a> ·
  <a href="https://github.com/MARKIR123/Logox/issues/new/choose">Feedback</a> ·
  <a href="https://github.com/MARKIR123/Logox/blob/HEAD/LICENSE">MIT</a>
</p>

<p align="center"><a href="./README.md">简体中文</a> · <strong>English</strong></p>

When the model updates tomorrow, how many of the steps and limits you wrote for it today will still be useful?

The stronger a model gets, the more those rules feel like talking through a fence. So Logox does not try to be another harness. It gives the model a desk of its own, with tools, colleagues, a record of past work and room to experiment. Today it lives in your terminal and is mostly used for writing code.

## What is different

**An environment, not a procedure.**<br>
There is no turn limit and no fixed routine to complete. The model decides whether to plan, whom to ask and what script to write, and it can try things in a scratch area first. It may furnish its desk as it likes, but not knock down the walls: you decide what it may touch.

**Models are users too.**<br>
The interface should feel good to people, and the tools should feel good to models. Are the parameters easy to fill in? Does an error explain the next step? Does a reminder help or distract? The models that work here every day try these things and point out what is wrong. You see cards and motion; the model reads the same event as a few plain words.

**The desk stays.**<br>
Change the model or come back weeks later, and the original words, the decisions and the teammates are still there. You do not have to introduce the project, or yourself, again.

**Good methods come from use.**<br>
Teammates can write their own skills and small programs and share them. Later work shows whether they fit. What does not is changed or retired.

## Install

Requires [Node.js](https://nodejs.org/) 22.19 or later.

```sh
npm install -g @kurios/logox@preview
```

No API key yet? Watch the offline demo first:

```sh
logox --demo
```

When you are ready, run `logox` in your project directory. The first time, it asks what to call you, connects a model provider, helps you choose a model and lets you pick night or day. Then write down what you want done. Online providers may charge for usage; `/setup` runs these steps again.

<br>

<h3 align="center">See the work, and step in</h3>

<p align="center">Logox coordinates, Techne writes code, Kalon shapes interfaces and copy, Aletheia reviews. They live here and settle questions directly. The sidebar maps who is doing what and who told whom, and you can talk to any of them.</p>

<p align="center">
  <picture>
    <source media="(prefers-reduced-motion: reduce) and (prefers-color-scheme: dark)" srcset="./.github/assets/readme/team-en-moonlight-still.webp">
    <source media="(prefers-reduced-motion: reduce)" srcset="./.github/assets/readme/team-en-morning-still.webp">
    <source media="(prefers-color-scheme: dark)" srcset="./.github/assets/readme/team-en-moonlight.webp">
    <img src="./.github/assets/readme/team-en-morning.webp" alt="Kalon draws while Techne builds the page and the motion. Kalon tells Techne the part ids directly, and the sidebar maps the whole exchange." width="100%">
  </picture>
</p>

<br>

<h3 align="center">Find out what you were thinking</h3>

<p align="center">Press <code>Alt+F</code> to open Echoes, look up the original words and quote them in your draft. They stay on your machine after a conversation is compressed, and the model searches the same record.</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./.github/assets/readme/echoes-en-moonlight.webp">
    <img src="./.github/assets/readme/echoes-en-morning.webp" alt="Searching Echoes for UTC and finding the round where the export format was decided" width="100%">
  </picture>
</p>

<br>

<h3 align="center">Everything learned has a source</h3>

<p align="center">Memories and skills are Markdown files on your machine. Open <code>/anamnesis</code> to see who changed a note, when, and which lines. Restore the previous version, or edit it yourself.</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./.github/assets/readme/revision-en-moonlight.webp">
    <img src="./.github/assets/readme/revision-en-morning.webp" alt="The last change to a project note: its source, time, session and changed lines, with a restore action" width="100%">
  </picture>
</p>

<br>

<h3 align="center">Moonlight and Morning</h3>

<p align="center">One dark palette, one light. Menus are sheets of glass, with the sea and the lights glowing through from behind. Switch with <code>/theme</code>.</p>

<p align="center">
  <img src="./.github/assets/readme/themes-en.webp" alt="One interface in two palettes, Moonlight on the left and Morning on the right, with the translucent command menu open" width="100%">
</p>

<p align="center"><sub>Rendered by the real application. The sessions and model replies are samples.</sub></p>

<details>
<summary><strong>What else can it do?</strong></summary>
<br>
<table>
<tr><td width="26%"><b>Any model you like</b></td><td>Use OpenAI, Anthropic or DeepSeek, a compatible endpoint, or a local service such as Ollama. Each teammate can run on a different model.</td></tr>
<tr><td><b>Build your own team</b></td><td>Describe a new teammate's name, strengths and personality in one Markdown file under <code>.logox/actors</code>.</td></tr>
<tr><td><b>Share what works</b></td><td>Teammates can save a proven method as a skill and share it. <code>/workbench</code> shows who learned what and where it was used again.</td></tr>
<tr><td><b>A note for your return</b></td><td>After you step away, Logox can write a short recap: what is done, what is open and what comes next.</td></tr>
<tr><td><b>Review in the browser</b></td><td>Open <code>/studio</code> to look at a change, select a passage and comment. Your comment goes back to the draft in the terminal.</td></tr>
<tr><td><b>Fits your workflow</b></td><td>Run <code>logox -p "task"</code> in scripts and CI. MCP servers, hooks and your own skills are supported.</td></tr>
</table>
</details>

## Everyday controls

| Input | What it does |
|---|---|
| `@techne` `@kalon` `@aletheia` | Talk to one teammate; `@logox` returns to the main window |
| `/resume` · `Ctrl+R` | Go back to an earlier session |
| `Ctrl+B` | Open or close the team sidebar |
| `Alt+F` | Find and quote a passage from this conversation |
| `/permissions` | Decide what needs your approval |
| `/undo` | Undo the latest file changes made by a teammate |
| `/help` | See every command and shortcut |

## Permissions and privacy

The default `auto` mode rarely interrupts you. To approve every file write and command yourself, switch to `default` in `/permissions mode`. `/undo` restores files; it cannot take back commands or external actions.

Sessions stay on your machine, but model requests may include code and tool output, and online tools contact external services. Keep session logs, credentials and temporary Studio URLs private.

## Documentation

The guides are written in Chinese for now.

| I want to… | Start here |
|---|---|
| Connect a model and learn the basics | [User guide](https://github.com/MARKIR123/Logox/blob/HEAD/docs/USAGE.md) |
| Look up shortcuts, mouse actions and fonts | [Terminal guide](https://github.com/MARKIR123/Logox/blob/HEAD/docs/UI-SPEC.md) |
| Use Logox in scripts and CI | [Advanced use](https://github.com/MARKIR123/Logox/blob/HEAD/docs/ADVANCED.md) |
| See what comes next | [Roadmap](https://github.com/MARKIR123/Logox/blob/HEAD/docs/ROADMAP.md) |

<details>
<summary><strong>Trouble installing?</strong></summary>

- Run `logox --doctor` to check your setup.
- Teammates are missing? Restarting Logox adds them, and so does `logox --install-profiles`. Neither overwrites a profile you changed.
- Icons show up as squares? Use a Nerd Font such as [Maple Mono NF CN](https://github.com/subframe7536/maple-font/releases) in your terminal.
- Got 0.1.0? The command must end in `@preview`; without it npm installs the old version, which does not have the interface shown here.
- npm says it blocked an install script? Nothing to do: Logox adds the files it needs when it starts.
- Cannot reach npm? Install the `.tgz` from [GitHub Releases](https://github.com/MARKIR123/Logox/releases) instead.
- Back up important sessions and settings before upgrading.

Still stuck? [Tell us](https://github.com/MARKIR123/Logox/issues/new/choose) your version, OS, terminal and the step that failed. Issues are public, so remove credentials, private code and conversations first.

</details>

## Still furnishing

The office is open, but it is not yet the place we have in mind. **None of the following exists yet.** We will take it one piece at a time.

**Some feelings are hard to put into words.**<br>
You can say "brighter" or "a little softer" ten times, or turn the knob once. We want you to pick a component and adjust it by hand until it feels right. Logox sees what you changed and carries on from there.

**The code grows into a wall.**<br>
It is your product, yet you cannot read it. We want to draw how the code fits together, so that someone who never opens a file can still point at the map and ask, "Aren't these two the same thing?"

**Used often is not the same as useful.**<br>
Methods pile up, and desks get cluttered. We want each one judged by the work it actually improved. What the tide leaves behind is worth keeping.

**Most of the time, you have to speak first.**<br>
We want teammates to review their own work and notice problems within the scope and budget you allow, then leave what matters on your desk. Further out, there is a pixel office you can walk into.

One wish runs through all of this: **the stronger models become, the closer people should be to what they make.**

The [roadmap](https://github.com/MARKIR123/Logox/blob/HEAD/docs/ROADMAP.md) (中文) shows how far we are. Is there something you could not describe, could not read or could not step into? [Tell us about it](https://github.com/MARKIR123/Logox/issues/new/choose).

## License

The code is released under [MIT](https://github.com/MARKIR123/Logox/blob/HEAD/LICENSE): use, change and share it freely, and keep the copyright notice.

The name "Logox" and its logo stand for this project and are not covered by the MIT License. You are welcome to make your own version: please give it another name and say that it comes from Logox.
