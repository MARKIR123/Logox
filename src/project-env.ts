// Keep React and its lazy imports on the same build for the lifetime of the UI.
let defaultedEnv: NodeJS.ProcessEnv | undefined;

export function setUiNodeEnv(): void {
  if (process.env.NODE_ENV !== undefined) return;
  process.env.NODE_ENV = 'production';
  defaultedEnv = process.env;
}

/** Project processes inherit user and .env values, not the UI's React default. */
export function projectEnv(overrides?: Record<string, string>): NodeJS.ProcessEnv {
  const env = {...process.env};
  if (defaultedEnv === process.env && env.NODE_ENV === 'production') delete env.NODE_ENV;
  if (!overrides) return env;
  if (process.platform === 'win32') {
    // Node sorts keys before spawning and keeps only the first spelling of each Windows variable.
    const keys = new Set(Object.keys(overrides).map(key => key.toUpperCase()));
    for (const key of Object.keys(env)) if (keys.has(key.toUpperCase())) delete env[key];
  }
  return {...env, ...overrides};
}
