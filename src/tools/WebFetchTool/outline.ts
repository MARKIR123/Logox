export interface Heading {title: string; level: number; start: number; end: number}

export function headingOutline(body: string, firstLine: number): Heading[] {
  const lines = body.split(/\r?\n/), headings: Heading[] = [], open: Heading[] = [];
  let fence: string | undefined;
  lines.forEach((line, index) => {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (marker && !fence) {fence = marker[1]; return;}
    if (marker && fence && marker[1]!.startsWith(fence) && !marker[2]!.trim()) {fence = undefined; return;}
    if (fence) return;
    const atx = /^ {0,3}(#{1,6})[ \t]+(.+?)[ \t]*#*[ \t]*$/.exec(line);
    const setext = line.trim() && !atx && /^ {0,3}(=+|-+)[ \t]*$/.exec(lines[index + 1] ?? '');
    if (!atx && !setext) return;
    const level = atx ? atx[1]!.length : setext && setext[1]!.startsWith('=') ? 1 : 2;
    const start = firstLine + index;
    while (open.length && open.at(-1)!.level >= level) open.pop()!.end = start - 1;
    const heading = {title: (atx?.[2] ?? line).trim().slice(0, 160), level, start, end: firstLine + lines.length - 1};
    headings.push(heading);
    open.push(heading);
  });
  return headings;
}
