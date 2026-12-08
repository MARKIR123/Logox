import {Readability} from '@mozilla/readability';
import {parseHTML} from 'linkedom';
import TurndownService from 'turndown';
import {gfm} from '@joplin/turndown-plugin-gfm';

const INVISIBLE = 'script,style,noscript,template,iframe,svg,img,picture,video,source,object,embed,nav,footer,[hidden],[aria-hidden="true"]';
const WALL_TEXT = /verify (?:that )?you (?:are|['’]re) human|enable javascript|checking your browser|client challenge|just a moment|access denied|security verification/i;

function parseDocument(html: string): Document {
  const source = /<!doctype\s+html|<html[\s>]/i.test(html) ? html : `<html><head></head><body>${html}</body></html>`;
  return parseHTML(source).document;
}

export function readablePage(html: string, url?: string): {text: string; title: string} {
  const document = parseDocument(html);
  const title = (document.title ?? '').replace(/[\s|\]]+/g, ' ').trim().slice(0, 160);
  const app = document.querySelector('#root, #__next, #app');
  const hasChallenge = Boolean(document.querySelector('#challenge-form, #cf-challenge-running, #challenge-running, script[src*="/cdn-cgi/challenge-platform/"]'));
  for (const node of document.querySelectorAll(INVISIBLE)) node.remove();
  for (const node of document.querySelectorAll('[style]')) {
    if (/(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\b/i.test(node.getAttribute('style') ?? '')) node.remove();
  }
  const visible = (document.body?.textContent ?? '').replace(/\s+/g, ' ').trim();
  if (hasChallenge || visible.length < 1600 && WALL_TEXT.test(title + ' ' + visible) || app && !app.textContent?.trim() && visible.length < 160) {
    throw new Error('Page could not be read: the site returned a challenge or requires JavaScript. Use a publicly readable copy or find another source with WebSearch.');
  }
  for (const link of document.querySelectorAll('a[href]')) {
    const href = link.getAttribute('href') ?? '';
    if (href.startsWith('#')) {link.removeAttribute('href'); continue;}
    try {
      const target = new URL(href, url);
      if (!['http:', 'https:', 'mailto:'].includes(target.protocol)) link.removeAttribute('href');
      else link.setAttribute('href', target.href);
    } catch {if (/^\w+:/i.test(href)) link.removeAttribute('href');}
  }
  // Keep the cleaned document for fallback. Readability mutates its input.
  let article: ReturnType<Readability['parse']> = null;
  try {article = new Readability(document.cloneNode(true) as Document, {charThreshold: 200}).parse();}
  catch {/* Text conversion still works when the page cannot be classified as an article. */}
  const body = (article?.length ?? 0) >= 200 ? article?.content : document.body?.innerHTML ?? '';
  const turnDown = new TurndownService({headingStyle: 'atx', codeBlockStyle: 'fenced', bulletListMarker: '-'}).use(gfm);
  let text = turnDown.turndown(body ?? '').trim();
  const sourceHeading = document.querySelector('main h1, article h1') ?? document.querySelector('body h1');
  if (sourceHeading && text) {
    const heading = turnDown.turndown(sourceHeading.outerHTML).trim();
    if (heading && !text.split('\n').includes(heading)) text = heading + '\n\n' + text;
  }
  return {text, title};
}

export function htmlToMarkdown(html: string): string {return readablePage(html).text;}
