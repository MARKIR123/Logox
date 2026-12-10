export const CRAFT_ACTOR_TOOL_NAME = 'CraftActor';

export const CRAFT_ACTOR_DESCRIPTION =
  'Add a persistent team member: submit one actor profile (YAML frontmatter + Markdown persona body). The tool itself shows the user a confirm page (identity, scope, path, role, memory, persona opening) in every permission mode and writes nothing unless the user picks Create; typed text on that page sends the profile back with the requested change. Once created it is hot-reloaded and ready for dispatch. Invalid profiles are refused before the page, with the field to fix.\n\n' +
  'Load the `craft-actor` skill first: role, scope and identity are designed with the user through its AskUserQuestion pages, never chosen alone; the confirm page is the last page of that flow, so do not ask a separate confirmation.\n\n' +
  '`scope`: `project` (default, `.logox/actors/<id>.md`, this project only) or `user` (`~/.logox/actors/<id>.md`, every project; its memory still stays per project). Required frontmatter: `id` (lowercase, [a-z][a-z0-9_-]*, unused), `name`, `title`, `description` (one line the Director dispatches by), `color` ("#RRGGBB"), `symbol` (one glyph), `compression` (cross-session memory priorities), `context` (`keep_recent_rounds`, `keep_recent_tools`). Optional: `skills`, `activity_verbs`, `automa`, `defaultModel`. The body is the persona: identity and voice only, never collaboration tools or shared rules.';

/** The confirm page the tool itself raises before anything is written (every permission mode). */
export const CRAFT_CONFIRM_TITLE = 'New team member';
export const CRAFT_CONFIRM_HEADER = 'Confirm';
export const craftConfirmQuestion = (name: string, title: string, replacing: boolean): string =>
  replacing ? `Replace the profile of ${name} · ${title}?` : `Add ${name} · ${title} to the team?`;
export const CRAFT_CONFIRM_REVISE_HINT = 'To change something, type it in Custom input; the profile goes back for revision.';
export const CRAFT_CREATE_LABEL = 'Create';
export const craftCreateDescription = (name: string): string => `Save the profile and bring ${name} on stage`;
export const CRAFT_CANCEL_LABEL = 'Cancel';
export const CRAFT_CANCEL_DESCRIPTION = 'Write nothing';

export const craftSaved = (path: string): string => `Saved and reloaded: ${path}. The actor can be dispatched now.`;
export const craftDenied = (path: string): string => `The user cancelled on the confirm page; nothing was written to ${path}. Do not resubmit unless the user asks.`;
export const craftRevise = (note: string): string => `The user sent the profile back; nothing was written. Requested change: ${note}\nRevise the profile accordingly and call CraftActor again; do not ask again about points the request already settles.`;
