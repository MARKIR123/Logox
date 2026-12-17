/** A Playwright connection owns both a stdio server and a browser slot. */
export class ChildBudget {
  private mcp = 0;
  private playwright = 0;
  constructor(readonly maxPlaywright = 3, readonly maxMcp = 16) {}

  get active() {return {mcp: this.mcp, playwright: this.playwright};}

  acquire(browser = false): () => void {
    if (browser && this.playwright >= this.maxPlaywright)
      throw new Error('Playwright browser limit reached (' + this.maxPlaywright + '). Close a session and retry.');
    if (this.mcp >= this.maxMcp)
      throw new Error('MCP stdio server limit reached (' + this.maxMcp + '). Close a session and retry.');
    this.mcp++;
    if (browser) this.playwright++;
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      this.mcp--;
      if (browser) this.playwright--;
    };
  }
}
