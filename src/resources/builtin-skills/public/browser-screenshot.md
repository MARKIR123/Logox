---
name: browser-screenshot
description: Verify local web pages through one Playwright MCP session with real interaction and visible screenshots
---

# Browser Verification

## 1. Context & Purpose
Use the local `playwright` MCP server for HTML, SVG, canvas, and browser UI verification. The installed server and prepared browser run without Internet access; page resources and model providers have independent network requirements.

## 2. Boundaries
- Keep navigation, interaction, assertions, and screenshots in the same page session.
- Every actor has its own isolated browser instance. Never wait for another actor to release a browser, and never send "browser free" handoffs.
- Local files open directly with `file:///` URLs (for example `file:///G:/project/index.html`, forward slashes, three slashes); the server runs with unrestricted file access, so workspace and scratchpad paths both work. Open static pages with `file://`. Start a local HTTP server only when the page needs a real origin (fetch, ES modules, service workers); start your own inside your own task and never share one across actors.
- Use `browser_take_screenshot` for every capture. Omit `filename` for an automatic scratchpad name. The image comes back directly, even with a filename. No follow-up `Read`.
- For a crop pass `clip: {x: 0, y: 20, width: 320, height: 180}` in viewport CSS pixels from the top left. Use `target` for an element or `fullPage: true` for the whole page. Choose one.
- `browser_run_code_unsafe` runs unsandboxed. Use it for multi-step interactions. Images saved directly in your scratchpad also come back with the result.
- Never replace real clicks with synthetic DOM events to claim an interaction passed.
- Ordinary screenshots capture the current state; they do not promise deterministic animation time or byte-identical images.

## 3. Procedure
Calls in one response run in the order you send them, so a check whose arguments you already know is one response, not one request per step.
1. Open static pages with a `file:///` URL; only when the page needs a real origin, start your own HTTP server and verify its port is listening.
2. List the playwright tools once per session (`mcp` with `server: "playwright", action: "list"`), unless their schemas are already in your context.
3. Look at a state in one response: `browser_navigate` (or the interaction), `browser_resize` when the viewport changes, `browser_evaluate` for any measurement, then `browser_take_screenshot`, with `browser_console_messages` when errors matter. Split the response only where a later call needs an earlier result, such as an element reference from `browser_snapshot` before a click.
4. Several states (viewports, animation times, color schemes): one `browser_run_code_unsafe` that loops them, measures and saves a screenshot per state directly in your scratchpad (not a subfolder: those files come back as images, up to 12). Seek with the page's own time control when it has one; CSS/Web Animations can be paused and set; a page driven only by requestAnimationFrame without a control has no verified time. For example:
   ```js
   async page => {
     const out = [];
     for (const s of [{w: 1920, h: 1080, t: 0}, {w: 1366, h: 768, t: 1500}]) {
       await page.setViewportSize({width: s.w, height: s.h});
       await page.evaluate(t => window.anim ? window.anim.seek(t / 1000) : document.getAnimations().forEach(a => { a.pause(); a.currentTime = t; }), s.t);
       out.push({...s, foot: await page.evaluate(() => document.querySelector('#foot')?.getBoundingClientRect().y)});
       await page.screenshot({path: '<your scratchpad>/check-' + s.w + '-' + s.t + '.png'});
     }
     return out;
   }
   ```
5. Edit, then re-check in one response: the edits followed by the same check (navigate, then the same run_code). Never re-check states one call at a time.
6. Close your browser and stop any preview server you started when verification finishes.

## 4. Verification & Done Criteria
Report the action performed, observed state, screenshot evidence, and any unverified behavior. A rendered page or simulated DOM test alone does not prove real interaction. If browser prerequisites are missing, report the setup requirement rather than downloading a browser during an offline task.
