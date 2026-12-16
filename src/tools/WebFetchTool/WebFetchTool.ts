import {defineTool} from '../metadata.js';
import {WEB_FETCH_DESCRIPTION} from './prompt.js';
import {z} from 'zod';
import type {ToolResult} from '../types.js';
import {persistToolOutput} from '../../kernel/scratchpad.js';
import {EXTERNAL_WEB_DATA} from '../WebSearchTool/prompt.js';
import {WebFetchClient} from './http.js';
import {headingOutline} from './outline.js';

export const WEB_FETCH_HEAD = 12_000;

export const webFetchSchema = z.strictObject({
  url: z.string().max(2048).url().describe('HTTP or HTTPS URL to fetch'),
  prompt: z.string().trim().max(2000).optional().describe('Question to answer from the page when it exceeds the preview limit'),
});
export type WebFetchArgs = z.infer<typeof webFetchSchema>;

export interface WebFetchOptions {
  cwd?: string;
  sessionId?: string;
  ownerId?: string;
  client?: WebFetchClient;
  privateOrigin?: string | undefined;
  extract?(input: {question: string; content: string; url: string}, signal?: AbortSignal): Promise<string | undefined>;
}

const defaultClient = new WebFetchClient();

export async function executeWebFetch(args: WebFetchArgs, signal?: AbortSignal, options: WebFetchOptions = {}): Promise<ToolResult> {
  const page = await (options.client ?? defaultClient).fetch(args.url, signal, options.privateOrigin).catch(error => {
    signal?.throwIfAborted();
    if (error instanceof Error) {
      if (error.name === 'TimeoutError') throw new Error('WebFetch timed out. Try a smaller page from the same site or use WebSearch to find another source.', {cause: error});
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOTFOUND' || code === 'EAI_AGAIN' || error.message === 'fetch failed') {
        throw new Error(`WebFetch request failed (${code ?? error.message}). Check the hostname in url, or use WebSearch for another source.`, {cause: error});
      }
    }
    throw error;
  });
  const documentHeader = `${EXTERNAL_WEB_DATA}\nSource URL: ${page.url}\n\n`;
  const headings = headingOutline(page.text, 4);
  const outline = headings.map(heading => `- L${heading.start}–L${heading.end} ${heading.title}`);
  const outlineText = outline.length ? '\n\nHeadings in saved file:\n' + outline.slice(0, 25).join('\n') +
    (outline.length > 25 ? `\n- ${outline.length - 25} more headings in the saved file` : '') : '';
  const file = await persistToolOutput(documentHeader + page.text + (outline.length ? '\n\nHeading outline:\n' + outline.join('\n') + '\n' : ''),
    options.cwd ?? process.cwd(), options.sessionId, options.ownerId);
  signal?.throwIfAborted();

  const long = page.text.length > WEB_FETCH_HEAD;
  let answer: string | undefined;
  if (long && args.prompt && options.extract) {
    try {answer = (await options.extract({question: args.prompt, content: page.text, url: page.url}, signal))?.trim().slice(0, WEB_FETCH_HEAD);}
    catch {signal?.throwIfAborted();}
  }
  const header = `[Fetched from: ${page.url} | HTTP ${page.status}${page.title ? ` | Title: ${page.title}` : ''}]\n` +
    `${EXTERNAL_WEB_DATA}\nSaved full text: ${file}`;
  const text = answer ? 'Answer from the page:\n' + answer : long ? 'Page preview:\n' + page.text.slice(0, WEB_FETCH_HEAD)
    : page.text || 'Document body is empty';
  return {text: header + outlineText + '\n\n' + text, isError: false, scriptData: {url: page.url, file}};
}

export const metadata: import('../metadata.js').ToolMetadataInput = {name: 'WebFetch', category: 'core', roles: 'all', terminalVisibility: 'card', description: 'Fetch a readable page and save its text for follow-up reads'};
export const tool = defineTool({metadata, schema: webFetchSchema, description: WEB_FETCH_DESCRIPTION});
