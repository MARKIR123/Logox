// LaTeX math to readable Unicode for the terminal: Greek, operators, super/subscripts where Unicode has them, fractions, roots,
// blackboard letters. Unknown commands stay as their source (`\foo`), so nothing is ever lost. Source newlines are whitespace; rows come from `\\`,
// and `&` aligns columns across rows (aligned, align, gathered, cases, matrices).
import {displayWidth} from '../terminal/text.js';

/** Markers inside the converted text: NB is a space a command asked for (it wins over source whitespace), COL separates `&` cells, PAD is a space of alignment (survives trimming). */
const NB = '\xa0', COL = '\x02', PAD = '\x03';

const symbols: Readonly<Record<string, string>> = {
  alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ϵ', varepsilon: 'ε', zeta: 'ζ', eta: 'η', theta: 'θ', vartheta: 'ϑ', iota: 'ι', kappa: 'κ',
  lambda: 'λ', mu: 'μ', nu: 'ν', xi: 'ξ', omicron: 'ο', pi: 'π', varpi: 'ϖ', rho: 'ρ', varrho: 'ϱ', sigma: 'σ', varsigma: 'ς', tau: 'τ', upsilon: 'υ',
  phi: 'ϕ', varphi: 'φ', chi: 'χ', psi: 'ψ', omega: 'ω',
  Gamma: 'Γ', Delta: 'Δ', Theta: 'Θ', Lambda: 'Λ', Xi: 'Ξ', Pi: 'Π', Sigma: 'Σ', Upsilon: 'Υ', Phi: 'Φ', Psi: 'Ψ', Omega: 'Ω',
  sum: '∑', prod: '∏', coprod: '∐', int: '∫', iint: '∬', iiint: '∭', oint: '∮', bigcup: '⋃', bigcap: '⋂', bigoplus: '⨁', bigotimes: '⨂', bigvee: '⋁', bigwedge: '⋀',
  infty: '∞', partial: '∂', nabla: '∇', hbar: 'ℏ', ell: 'ℓ', Re: 'ℜ', Im: 'ℑ', aleph: 'ℵ', wp: '℘', emptyset: '∅', varnothing: '∅', prime: '′',
  le: '≤', leq: '≤', ge: '≥', geq: '≥', ne: '≠', neq: '≠', approx: '≈', equiv: '≡', sim: '∼', simeq: '≃', cong: '≅', propto: '∝', ll: '≪', gg: '≫',
  to: '→', rightarrow: '→', leftarrow: '←', gets: '←', leftrightarrow: '↔', Rightarrow: '⇒', Leftarrow: '⇐', Leftrightarrow: '⇔', iff: '⇔', implies: '⟹', impliedby: '⟸',
  mapsto: '↦', longrightarrow: '⟶', longleftarrow: '⟵', uparrow: '↑', downarrow: '↓', rightharpoonup: '⇀', hookrightarrow: '↪',
  cdot: '·', times: '×', div: '÷', pm: '±', mp: '∓', ast: '∗', star: '⋆', circ: '∘', bullet: '•', oplus: '⊕', ominus: '⊖', otimes: '⊗', odot: '⊙', dagger: '†',
  in: '∈', notin: '∉', ni: '∋', subset: '⊂', supset: '⊃', subseteq: '⊆', supseteq: '⊇', cup: '∪', cap: '∩', setminus: '∖', forall: '∀', exists: '∃', nexists: '∄',
  neg: '¬', lnot: '¬', land: '∧', wedge: '∧', lor: '∨', vee: '∨', top: '⊤', bot: '⊥', vdash: '⊢', models: '⊨', therefore: '∴', because: '∵',
  angle: '∠', perp: '⊥', parallel: '∥', mid: '|', lvert: '|', rvert: '|', lVert: '‖', rVert: '‖', triangle: '△', square: '□', Box: '□', checkmark: '✓',
  ldots: '…', dots: '…', cdots: '⋯', vdots: '⋮', ddots: '⋱', langle: '⟨', rangle: '⟩', lceil: '⌈', rceil: '⌉', lfloor: '⌊', rfloor: '⌋', lbrace: '{', rbrace: '}', vert: '|', Vert: '‖',
  quad: NB.repeat(2), qquad: NB.repeat(4), ',': NB, ';': NB, ':': NB, ' ': NB, '!': '', '|': '‖', '-': '', '\\': '\n', '{': '{', '}': '}', '%': '%', '$': '$', '&': '&', '#': '#', _: '_', '^': '^',
  sin: 'sin', cos: 'cos', tan: 'tan', cot: 'cot', sec: 'sec', csc: 'csc', arcsin: 'arcsin', arccos: 'arccos', arctan: 'arctan', sinh: 'sinh', cosh: 'cosh', tanh: 'tanh',
  log: 'log', ln: 'ln', lg: 'lg', exp: 'exp', lim: 'lim', limsup: 'lim sup', liminf: 'lim inf', max: 'max', min: 'min', sup: 'sup', inf: 'inf', det: 'det', gcd: 'gcd',
  deg: 'deg', dim: 'dim', ker: 'ker', arg: 'arg', Pr: 'Pr', mod: 'mod', bmod: 'mod', pmod: 'mod',
};
const ignored = new Set(['left', 'right', 'big', 'Big', 'bigg', 'Bigg', 'bigl', 'bigr', 'Bigl', 'Bigr', 'displaystyle', 'textstyle', 'scriptstyle', 'limits', 'nolimits',
  'hspace', 'vspace', 'phantom', 'mathstrut', 'strut', 'relax', 'allowbreak', 'nonumber', 'notag', 'label']);
const environments = new Set(['aligned', 'align', 'align*', 'alignat', 'equation', 'equation*', 'gather', 'gather*', 'split', 'array', 'matrix', 'pmatrix', 'bmatrix', 'Bmatrix', 'vmatrix', 'cases', 'multline', 'eqnarray', 'gathered', 'flalign', 'Vmatrix']);
const accents: Readonly<Record<string, string>> = {vec: '⃗', hat: '̂', widehat: '̂', tilde: '̃', widetilde: '̃', bar: '̄', overline: '̅', dot: '̇', ddot: '̈', underline: '̲'};
const supers: Readonly<Record<string, string>> = {'0': '⁰', '1': '¹', '2': '²', '3': '³', '4': '⁴', '5': '⁵', '6': '⁶', '7': '⁷', '8': '⁸', '9': '⁹', '+': '⁺', '-': '⁻', '−': '⁻', '=': '⁼', '(': '⁽', ')': '⁾',
  a: 'ᵃ', b: 'ᵇ', c: 'ᶜ', d: 'ᵈ', e: 'ᵉ', f: 'ᶠ', g: 'ᵍ', h: 'ʰ', i: 'ⁱ', j: 'ʲ', k: 'ᵏ', l: 'ˡ', m: 'ᵐ', n: 'ⁿ', o: 'ᵒ', p: 'ᵖ', r: 'ʳ', s: 'ˢ', t: 'ᵗ', u: 'ᵘ', v: 'ᵛ', w: 'ʷ', x: 'ˣ', y: 'ʸ', z: 'ᶻ',
  A: 'ᴬ', B: 'ᴮ', D: 'ᴰ', E: 'ᴱ', G: 'ᴳ', H: 'ᴴ', I: 'ᴵ', J: 'ᴶ', K: 'ᴷ', L: 'ᴸ', M: 'ᴹ', N: 'ᴺ', O: 'ᴼ', P: 'ᴾ', R: 'ᴿ', T: 'ᵀ', U: 'ᵁ', V: 'ⱽ', W: 'ᵂ', '′': '′', '∗': '*', '*': '*', β: 'ᵝ', γ: 'ᵞ', δ: 'ᵟ', θ: 'ᶿ', φ: 'ᵠ', χ: 'ᵡ'};
const subs: Readonly<Record<string, string>> = {'0': '₀', '1': '₁', '2': '₂', '3': '₃', '4': '₄', '5': '₅', '6': '₆', '7': '₇', '8': '₈', '9': '₉', '+': '₊', '-': '₋', '−': '₋', '=': '₌', '(': '₍', ')': '₎',
  a: 'ₐ', e: 'ₑ', h: 'ₕ', i: 'ᵢ', j: 'ⱼ', k: 'ₖ', l: 'ₗ', m: 'ₘ', n: 'ₙ', o: 'ₒ', p: 'ₚ', r: 'ᵣ', s: 'ₛ', t: 'ₜ', u: 'ᵤ', v: 'ᵥ', x: 'ₓ', β: 'ᵦ', γ: 'ᵧ', ρ: 'ᵨ', φ: 'ᵩ', χ: 'ᵪ'};
const doubleStruck: Readonly<Record<string, string>> = {C: 'ℂ', H: 'ℍ', N: 'ℕ', P: 'ℙ', Q: 'ℚ', R: 'ℝ', Z: 'ℤ'};

function blackboard(text: string): string {
  return [...text].map(char => doubleStruck[char] ?? (/[A-Z]/.test(char) ? String.fromCodePoint(0x1d538 + char.charCodeAt(0) - 65)
    : /[a-z]/.test(char) ? String.fromCodePoint(0x1d552 + char.charCodeAt(0) - 97) : /\d/.test(char) ? String.fromCodePoint(0x1d7d8 + Number(char)) : char)).join('');
}
const wrapped = (text: string): boolean => {
  if (!text.startsWith('(') || !text.endsWith(')')) return false;
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '(') depth++;
    else if (text[i] === ')' && --depth === 0 && i < text.length - 1) return false;
  }
  return true;
};
const OPERATOR = /[+\-−=<>±∓×÷·*\/≤≥≠≈≡∼≃≅∝≪≫→←↔⇒⇐⇔⟹∈∉∋⊂⊃⊆⊇∪∩∧∨,;:]/;
/** A fraction part or script that has a space or an operator outside brackets and outside `‖…‖` / `|…|` pairs; a single atom (`N_c`, `30`, `‖T-H‖`) has none. */
function compound(text: string): boolean {
  let depth = 0, bar = '';
  for (const char of text) {
    if (bar) {if (char === bar) bar = ''; continue;}
    if (char === '‖' || char === '|') bar = char;
    else if ('([{⟨⌈⌊'.includes(char)) depth++;
    else if (')]}⟩⌉⌋'.includes(char)) depth--;
    else if (depth <= 0 && (char === ' ' || char === NB || OPERATOR.test(char))) return true;
  }
  return false;
}
const group = (text: string): string => !text || wrapped(text) || !compound(text) ? text : '(' + text + ')';
/** Source whitespace collapses to one space unless a command asked for spaces (`\qquad`, `\,`, `~`): then exactly those. */
const tidy = (text: string): string => text.replace(/[ \xa0]+/g, run => run.includes(NB) ? ' '.repeat([...run].filter(char => char === NB).length) : ' ');
/** Alignment cells and rows keep their spaces through the final tidy. */
const protect = (text: string): string => text.replace(/ /g, NB);
const DIMENSION = /^\s*\[\s*-?[\d.]+\s*(?:pt|em|ex|mm|cm|in|bp|pc|mu)\s*\]/;
const OPENERS = new Set(['lVert', 'lvert', 'langle', 'lfloor', 'lceil']);
const CLOSERS = new Set(['rVert', 'rvert', 'rangle', 'rfloor', 'rceil']);
const matrixDelimiters: Readonly<Record<string, readonly [string, string]>> = {pmatrix: ['(', ')'], bmatrix: ['[', ']'], Bmatrix: ['{', '}'], vmatrix: ['|', '|'], Vmatrix: ['‖', '‖']};

/** The raw argument of a command at `at`: a balanced `{...}`, a `\command`, or one character. */
function argument(s: string, at: number): {raw: string; next: number} {
  while (s[at] === ' ') at++;
  if (at >= s.length) return {raw: '', next: at};
  if (s[at] === '{') {
    let depth = 0;
    for (let i = at; i < s.length; i++) {
      if (s[i] === '\\') {i++; continue;}
      if (s[i] === '{') depth++;
      else if (s[i] === '}' && --depth === 0) return {raw: s.slice(at + 1, i), next: i + 1};
    }
    return {raw: s.slice(at + 1), next: s.length};
  }
  if (s[at] === '\\') {const name = /^\\(?:[a-zA-Z]+|.)/.exec(s.slice(at))![0]; return {raw: name, next: at + name.length};}
  const char = String.fromCodePoint(s.codePointAt(at)!);
  return {raw: char, next: at + char.length};
}

function script(text: string, table: Readonly<Record<string, string>>, mark: string): string {
  if (!text) return '';
  const chars = [...text];
  if (chars.every(char => table[char])) return chars.map(char => table[char]).join('');
  return chars.length === 1 || /^[A-Za-z0-9]+$/.test(text) ? mark + text : mark + '(' + text + ')';
}

/** `s` split at top-level `&` or `\\` (outside braces and nested environments); `\\[4pt]` drops its dimension. */
function splitTop(s: string, separator: '&' | '\\\\'): string[] {
  const parts: string[] = [];
  let depth = 0, start = 0;
  for (let i = 0; i < s.length; i++) {
    const char = s[i]!;
    if (char === '\\') {
      if (s[i + 1] === '\\') {
        if (separator === '\\\\' && depth === 0) {parts.push(s.slice(start, i)); i++; i += DIMENSION.exec(s.slice(i + 1))?.[0].length ?? 0; start = i + 1;} else i++;
        continue;
      }
      const word = /^\\(begin|end)\b/.exec(s.slice(i, i + 7));
      if (word) {depth += word[1] === 'begin' ? 1 : -1; i += word[0].length - 1;} else i++;
    } else if (char === '{') depth++;
    else if (char === '}') depth--;
    else if (char === '&' && separator === '&' && depth === 0) {parts.push(s.slice(start, i)); start = i + 1;}
  }
  parts.push(s.slice(start));
  return parts;
}

/** The index of the `\end{name}` closing the environment whose body starts at `from` (nested ones of the same name count), or -1. */
function environmentEnd(s: string, from: number, name: string): number {
  const marks = new RegExp('\\\\(begin|end)\\s*\\{' + name.replace(/[*+?^${}()|[\]\\]/g, '\\$&') + '\\}', 'g');
  marks.lastIndex = from;
  let depth = 1;
  for (let match = marks.exec(s); match; match = marks.exec(s)) if ((depth += match[1] === 'begin' ? 1 : -1) === 0) return match.index;
  return -1;
}

/** Rows of cells as text rows: columns come in (right-aligned, left-aligned) pairs, as in `aligned`, with a space inside a pair and four between pairs. */
function alignedRows(table: readonly (readonly string[])[]): string[] {
  const widths: number[] = [];
  for (const row of table) row.forEach((cell, column) => {widths[column] = Math.max(widths[column] ?? 0, displayWidth(cell));});
  return table.map(row => row.map((cell, column) => {
    const pad = PAD.repeat(widths[column]! - displayWidth(cell)), last = column === row.length - 1;
    return (column % 2 === 0 ? pad + cell : last ? cell : cell + pad) + (last ? '' : column % 2 === 0 ? PAD : PAD.repeat(4));
  }).join(''));
}
const leftAligned = (table: readonly (readonly string[])[], gap: string): string[] => {
  const widths: number[] = [];
  for (const row of table) row.forEach((cell, column) => {widths[column] = Math.max(widths[column] ?? 0, displayWidth(cell));});
  return table.map(row => row.map((cell, column) => cell + (column === row.length - 1 ? '' : PAD.repeat(widths[column]! - displayWidth(cell)) + gap)).join(''));
};

/** An environment's body as text rows; `brace` environments (cases, matrices) put text written before them on their middle row. */
function renderEnvironment(name: string, source: string): {rows: string[]; brace: boolean} {
  const body = name === 'array' ? source.replace(/^\s*\{[^}]*\}/, '') : name === 'alignat' ? source.replace(/^\s*\{\d+\}/, '') : source;
  const table = splitTop(body, '\\\\').map(row => splitTop(row, '&').map(cell => tidy(tex(cell).replace(/[\n\x02]/g, ' ')).trim()));
  while (table.length > 1 && table.at(-1)!.every(cell => !cell)) table.pop();
  let rows: string[], brace = false;
  if (name === 'cases') {
    brace = true;
    const inner = leftAligned(table, PAD.repeat(2)), last = inner.length - 1, mid = Math.floor(inner.length / 2);
    rows = inner.map((row, index) => (!last ? '{' : index === 0 ? '⎧' : index === last ? '⎩' : index === mid ? '⎨' : '⎪') + PAD + row);
  } else if (name in matrixDelimiters || name === 'matrix' || name === 'array') {
    brace = true;
    const [open, close] = matrixDelimiters[name] ?? ['', ''];
    rows = leftAligned(table, PAD.repeat(2)).map(row => (open ? open + PAD : '') + row + (close ? PAD + close : ''));
  } else if (/^(gather|gathered|equation|multline)\*?$/.test(name)) {
    const lines = table.map(row => row.join(' ')), widest = Math.max(...lines.map(displayWidth));
    rows = lines.map(line => PAD.repeat(Math.floor((widest - displayWidth(line)) / 2)) + line);
  } else rows = alignedRows(table);
  return {rows: rows.map(protect), brace};
}

/** `out` with an environment's rows appended: text written before it on its line moves to the middle row of a brace environment and indents the others. */
function placeEnvironment(out: string, env: {rows: string[]; brace: boolean}): string {
  const at = out.lastIndexOf('\n'), head = out.slice(0, at + 1), prefix = tidy(out.slice(at + 1)).trim();
  if (!prefix) return head + env.rows.join('\n');
  const text = protect(prefix) + PAD, indent = PAD.repeat(displayWidth(prefix) + 1), mid = env.brace ? Math.floor((env.rows.length - 1) / 2) : 0;
  return head + env.rows.map((row, index) => (index === mid ? text : indent) + row).join('\n');
}

/** Raw conversion: `\\` ends a row (`\n`), `&` becomes COL, and command spaces are NB; see `latexRows` for the finished rows. */
function tex(s: string): string {
  let out = '';
  for (let i = 0; i < s.length;) {
    const char = s[i]!;
    if (char === '\\') {
      const name = /^[a-zA-Z]+\*?/.exec(s.slice(i + 1))?.[0].replace(/\*$/, '') ?? s[i + 1] ?? '';
      i += 1 + name.length;
      if (name === '\\') {
        out += '\n'; i += DIMENSION.exec(s.slice(i))?.[0].length ?? 0;
      } else if (name === 'frac' || name === 'dfrac' || name === 'tfrac' || name === 'cfrac') {
        const a = argument(s, i), b = argument(s, a.next); i = b.next;
        out += group(tex(a.raw)) + '/' + group(tex(b.raw));
      } else if (name === 'binom') {
        const a = argument(s, i), b = argument(s, a.next); i = b.next;
        out += 'C(' + tex(a.raw) + ',' + tex(b.raw) + ')';
      } else if (name === 'sqrt') {
        let index = '';
        while (s[i] === ' ') i++;
        if (s[i] === '[') {const end = s.indexOf(']', i); if (end > 0) {index = tex(s.slice(i + 1, end)); i = end + 1;}}
        const a = argument(s, i); i = a.next;
        out += (index ? script(index, supers, '^') : '') + '√' + group(tex(a.raw));
      } else if (name === 'text' || name === 'mathrm' || name === 'textrm' || name === 'textit' || name === 'textbf' || name === 'mbox' || name === 'operatorname' || name === 'mathsf' || name === 'mathtt') {
        const a = argument(s, i); i = a.next; out += name.startsWith('text') || name === 'mbox' ? a.raw : tex(a.raw);
      } else if (name === 'mathbf' || name === 'mathit' || name === 'mathcal' || name === 'mathscr' || name === 'mathfrak' || name === 'boldsymbol' || name === 'bm' || name === 'pmb') {
        const a = argument(s, i); i = a.next; out += tex(a.raw);
      } else if (name === 'mathbb') {
        const a = argument(s, i); i = a.next; out += blackboard(tex(a.raw));
      } else if (name === 'boxed') {
        const a = argument(s, i); i = a.next; out += '[' + tex(a.raw) + ']';
      } else if (Object.hasOwn(accents, name)) {
        const a = argument(s, i); i = a.next; const body = tex(a.raw);
        out += [...body].length === 1 ? body + accents[name] : name === 'overline' || name === 'underline' ? [...body].map(c => c + accents[name]).join('') : body;
      } else if (name === 'begin' || name === 'end') {
        const a = argument(s, i); i = a.next;
        const known = environments.has(a.raw), end = name === 'begin' && known ? environmentEnd(s, i, a.raw) : -1;
        if (end >= 0) {
          out = placeEnvironment(out, renderEnvironment(a.raw, s.slice(i, end)));
          i = end + s.slice(end).indexOf('}') + 1;
        } else if (!known) out += '\\' + name + '{' + a.raw + '}';
      } else if (ignored.has(name)) {
        if (name === 'left' || name === 'right') {if (s[i] === '.') i++;}
        else if (name === 'hspace' || name === 'vspace' || name === 'phantom' || name === 'label') i = argument(s, i).next;
      } else if (Object.hasOwn(symbols, name)) {
        if (CLOSERS.has(name)) out = out.replace(/ +$/, '');
        out += symbols[name];
        if (OPENERS.has(name)) while (s[i] === ' ') i++;
      } else {
        out += '\\' + name;
        if (s[i] === '{') {const a = argument(s, i); i = a.next; out += '{' + tex(a.raw) + '}';}
      }
      continue;
    }
    if (char === '^' || char === '_') {
      const a = argument(s, i + 1); i = a.next;
      out += char === '^' ? script(tex(a.raw), supers, '^') : script(tex(a.raw), subs, '_');
      continue;
    }
    i++;
    if (char === '{' || char === '}') continue;
    if (char === '&') out += COL;
    else if (char === '~') out += NB;
    else if (char === "'") out += '′';
    else out += /\s/.test(char) ? ' ' : char;
  }
  return out;
}

/** Converts a LaTeX math fragment to display rows of readable Unicode: rows come from `\\`, environments lay out their own columns, and nothing known shows as source. */
export function latexRows(source: string): string[] {
  let rows = tex(source).split('\n');
  if (rows.some(row => row.includes(COL))) rows = alignedRows(rows.map(row => row.split(COL).map(cell => tidy(cell).trim()))).map(protect);
  rows = rows.map(row => tidy(row).trim().replace(/\x03/g, ' ').trimEnd());
  while (rows.length && !rows[0]) rows.shift();
  while (rows.length && !rows.at(-1)) rows.pop();
  return rows;
}

/** `latexRows` joined by newlines; callers split on them. */
export function latexToUnicode(source: string): string {
  return latexRows(source).join('\n');
}
