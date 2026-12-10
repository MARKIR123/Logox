---
name: craft-actor
description: Recruit a persistent team member with the user - gap check, a role question set, an identity question set, then CraftActor's own confirm page
actors: [logox]
---

# Craft Actor SOP

## 1. Context & Purpose
Use when the user asks for a new team member, or when the same kind of work keeps landing on no one (or on an actor outside its domain) across sessions. A crafted actor is permanent: it keeps memory, takes dispatches, talks via `SendMessage` and stays on stage in every later session of this project (or of every project, at user scope). The user designs it with you through consecutive question sets (one AskUserQuestion call each, shown one question per screen); you never decide its role, scope or identity alone.

## 2. Core Invariants & Boundaries
- **Enduring gap only**: recruit for a recurring domain no current actor owns. One-off or parallel volume goes to `Automa`; a skill gap of an existing actor gets a skill, not a new actor. If the gap fails this test, say so and offer the alternative instead of starting the flow.
- **User decides through question sets**: role, scope and identity come from `AskUserQuestion` answers. Each set is one call with up to 4 questions, shown one per screen under a tab bar; every option question also accepts custom input, and a custom answer is used verbatim. Ask in the user's language; the profile itself stays English.
- **Two sets, then the confirm page**: your Role and Identity sets, then the confirm page `CraftActor` raises itself. Skip any question the user already answered in conversation and a whole set when nothing is left in it; never re-ask an answered point and never add your own confirmation question before `CraftActor`.
- **Options are real proposals**: each option is a complete, distinct choice with a one-line consequence in `description` (what it owns, what it hands off, how it sounds). Recommended option first, marked "(Recommended)".
- **No overlap, no collision**: read the current roster (`ListActors`, and `id`, `color`, `symbol` of the existing profiles) before proposing; new `id`, name, color and symbol must not repeat any of them.
- **The confirm page is the final review**: `CraftActor` shows identity, scope, path, role, memory and the persona opening, and writes only on Create. A sent-back result carries the user's requested change: apply exactly that and resubmit. A cancel means stop; resubmit only when the user asks. Never resubmit an unchanged profile.
- **Persona is identity, not procedure**: never restate collaboration tools, channel etiquette or shared execution rules in the persona; the runtime adds those layers.

## 3. Step-by-Step Procedure

### Step 1: Gap Check (no question yet)
1. Name the recurring work, where it showed up (sessions, tasks, files), and why each current actor is the wrong owner.
2. Draft 2-3 role scopes that would close the gap at different widths.

### Step 2: Set 1 - Role
One `AskUserQuestion` call:
1. `Role` - the scope options from Step 1; label = short title (e.g. "Docs & Releases"), description = owns X, hands off Y.
2. `Boundary` (`multiSelect`) - duties to move to the new actor from existing ones, or hard limits ("never edits source code"). Name the current owner in each description.
3. `Voice` - 2-3 temperaments that fit the ensemble (Logox the philosopher-director, Techne the craftsman, Kalon the aesthete, Aletheia the deadpan scout), each a one-line stage voice.
4. `Scope` - `This project` (Recommended when the role is tied to this repository: `.logox/actors/<id>.md`) or `Every project` (`~/.logox/actors/<id>.md`; identity is shared, project memory stays per project). Recommend from the role, not by habit.

### Step 3: Set 2 - Identity
One `AskUserQuestion` call, built from Set 1 answers:
1. `Name` - 3 names in the ensemble's style (a Greek concept tied to the role); description = meaning and why it fits.
2. `Color` - 3 hex colors distinct from the roster and readable on a dark terminal; description = hue in words plus the hex.
3. `Symbol` - 3 single-glyph symbols (one grapheme, no spaces) not used by the roster, in the style of ◈ ◎ ⊞ ✧.

### Step 4: Draft the Profile
Single Markdown file, frontmatter then persona body:
```markdown
---
id: <lowercase id, [a-z][a-z0-9_-]*>
name: <Name>
title: <short role title>
description: <one line: what it owns and delivers; the Director reads this when dispatching>
color: "#RRGGBB"
symbol: "<glyph>"
compression: <what it must keep across sessions, drafted from the Role and Boundary answers; one paragraph; the user checks it on the confirm page>
context:
  keep_recent_rounds: 0
  keep_recent_tools: 2
---
## <Name> - <Concept> · <Title>

### Heritage and Creed
<meaning of the name; one-line creed; one-line boundary>

### Personality and Stage Voice
<voice from the Voice answer; 3-4 working habits that make its output recognisable>

### Ensemble Relationships
<one line each for Logox, Techne, Kalon, Aletheia: how it hands off to and leans on them, consistent with the Boundary answers>
```
- Optional keys only when the answers call for them: `skills` (skill names it should see), `activity_verbs`, `automa`, `defaultModel`.
- Keep the body under ~1.5k words; personality over rules.

### Step 5: Submit - the Confirm Page Comes Last
1. Call `CraftActor` with the full file and `scope` from the Scope answer. On refusal (validation), fix the named field and resubmit; the user sees no page for a refused profile.
2. Sent back: apply the requested change and call `CraftActor` again (a new confirm page).
3. After it is created, tell the user in one short block: where it lives (this project or every project), `/model <id>` to bind its own model, and one concrete first assignment.
4. Give that first assignment only when the user agrees, so the first dispatch is a deliberate debut, not a test.
