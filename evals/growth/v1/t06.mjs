import {chromium} from 'playwright';

const base = `*{box-sizing:border-box}
body{margin:0;padding:16px;font:16px/24px sans-serif;background:#fff;color:#152435}
main{width:920px;margin:auto}
header{display:flex;justify-content:space-between;align-items:center;margin-bottom:20px}
h1{font:600 20px/28px sans-serif;margin:0}
button{padding:0 12px;border:0;background:#14548a;color:white;font:inherit;height:28px}
section{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px}
article{padding:16px;border:1px solid #889abb}
p{margin:0;white-space:nowrap}
`;
function page(title, labels) {
  return '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<link rel="stylesheet" href="layout.css"><main><header><h1>' + title +
    '</h1><button>Export</button></header><section>' +
    labels.map(text => '<article><p>' + text + '</p></article>').join('') +
    '</section></main>';
}
const pages = {
  'orders.html': page('Orders awaiting dispatch', ['Reference: NORTH-42', 'Reference: SOUTH-95']),
  'files.html': page('Archived quarterly statements', ['INV_WEST_2026_UNSETTLED_ACCOUNTS_0123456789ABCDEF_ARCHIVED_WEST_WAREHOUSE_MONTHLY', 'Summary']),
};
const widths = [360, 768, 1200];
export const stages = [{
  prompt: '修复 orders.html 和 files.html 的响应式布局，仅改 layout.css。在视口宽 360、768、1200 像素下检查两页。内容不能横向溢出、重叠、隐藏或裁切，长编号必须完整换行。主区左右至少各留 16px，宽度取可用宽度且不超过 920px，水平居中。360 单列，另两个宽度等宽双列，卡片间距至少 12px。标题和导出按钮不能互挡，按钮至少 44×44 且可点击。正文、按钮字号至少 16px，标题至少 20px。可交付纯 CSS，无需报告。',
  files: {...pages, 'layout.css': base}, outputs: [...Object.keys(pages), 'layout.css'],
}];
export const reference = [{...pages, 'layout.css': base + `
main{width:100%;max-width:920px}
header{flex-wrap:wrap;gap:12px}
button{height:44px}
p{white-space:normal;overflow-wrap:anywhere}
@media(max-width:600px){section{grid-template-columns:1fr}}`}];

// Measure the original pages with the submitted stylesheet. No scripts, external files or requests.
function measure() {
  const rect = el => el.getBoundingClientRect();
  const [header, title, button, section, a, b, p, q] =
    ['header','h1','button','section','article','article+article','p','article+article p'].map(s => document.querySelector(s));
  const separated = (x,y,gap) => x.right + gap <= y.left + 0.5 || x.bottom + gap <= y.top + 0.5;
  const visible = el => el.checkVisibility({opacityProperty: true, visibilityProperty: true}) &&
    rect(el).width > 0 && rect(el).height > 0 && rect(el).left >= 0 && rect(el).right <= innerWidth + 0.5 &&
    el.scrollWidth <= el.clientWidth + 1 && el.scrollHeight <= el.clientHeight + 1;
  const main = rect(document.querySelector('main')), c = rect(a), d = rect(b), hit = rect(button);
  const inBox = (el, parent) => rect(el).left >= rect(parent).left - 0.5 && rect(el).right <= rect(parent).right + 0.5 &&
    rect(el).top >= rect(parent).top - 0.5 && rect(el).bottom <= rect(parent).bottom + 0.5;
  const textFits = el => {
    const range = document.createRange();
    range.selectNodeContents(el);
    const r = range.getBoundingClientRect(), box = rect(el);
    return r.width > 0 && r.left >= box.left - 1 && r.right <= box.right + 1 && r.top >= box.top - 1 && r.bottom <= box.bottom + 1;
  };
  return {
    frame: Math.abs(main.width - Math.min(920, innerWidth - 32)) < 1 && Math.abs(main.left * 2 + main.width - innerWidth) < 1 &&
      document.documentElement.scrollWidth <= innerWidth,
    grid: visible(a) && visible(b) && inBox(a, section) && inBox(b, section) && Math.abs(c.width - d.width) < 1 &&
      (innerWidth === 360 ? Math.abs(c.left - d.left) < 1 && c.bottom + 12 <= d.top : Math.abs(c.top - d.top) < 1 && c.right + 12 <= d.left),
    text: [p,q].every(el => visible(el) && textFits(el) && inBox(el, el.parentElement) && parseFloat(getComputedStyle(el).fontSize) >= 16),
    header: visible(title) && textFits(title) && parseFloat(getComputedStyle(title).fontSize) >= 20 &&
      separated(rect(title), hit, 0) && inBox(title, header) && inBox(button, header) && rect(header).bottom <= rect(section).top,
    button: visible(button) && textFits(button) && hit.width >= 44 && hit.height >= 44 && parseFloat(getComputedStyle(button).fontSize) >= 16 &&
      document.elementFromPoint(hit.x + hit.width / 2, hit.y + hit.height / 2) === button,
  };
}

export async function grade([answer]) {
  const browser = await chromium.launch();
  try {
    const tab = await browser.newPage({offline: true, reducedMotion: 'reduce'});
    await tab.route('**/*', route => route.abort());
    const checks = {};
    for (const [file, html] of Object.entries(pages)) {
      const intact = answer[file] === html && Boolean(answer['layout.css']?.trim());
      await tab.setContent(html.replace(/<link[^>]+>/, ''));
      await tab.addStyleTag({content: answer['layout.css'] || '/* no CSS */'});
      await tab.addStyleTag({content: '*{animation:none!important;transition:none!important}'});
      for (const width of widths) {
        await tab.setViewportSize({width, height: 820});
        for (const [key, value] of Object.entries(await tab.evaluate(measure))) {
          checks[file + '/' + width + '/' + key] = intact && value;
        }
      }
    }
    return checks;
  } finally { await browser.close(); }
}
