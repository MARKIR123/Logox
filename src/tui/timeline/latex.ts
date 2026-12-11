// LaTeX math to readable Unicode for the terminal: Greek, operators, super/subscripts where Unicode has them, fractions, roots,
// blackboard letters. Unknown commands stay as their source (`\foo`), so nothing is ever lost.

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
  angle: '∠', perp: '⟂', parallel: '∥', mid: '∣', triangle: '△', square: '□', Box: '□', checkmark: '✓',
  ldots: '…', dots: '…', cdots: '⋯', vdots: '⋮', ddots: '⋱', langle: '⟨', rangle: '⟩', lceil: '⌈', rceil: '⌉', lfloor: '⌊', rfloor: '⌋', lbrace: '{', rbrace: '}', vert: '|', Vert: '‖',
  quad: '  ', qquad: '    ', ',': ' ', ';': ' ', ':': ' ', ' ': ' ', '!': '', '|': '‖', '-': '', '\\': '\n', '{': '{', '}': '}', '%': '%', '$': '$', '&': '&', '#': '#', _: '_', '^': '^',
  sin: 'sin', cos: 'cos', tan: 'tan', cot: 'cot', sec: 'sec', csc: 'csc', arcsin: 'arcsin', arccos: 'arccos', arctan: 'arctan', sinh: 'sinh', cosh: 'cosh', tanh: 'tanh',
  log: 'log', ln: 'ln', lg: 'lg', exp: 'exp', lim: 'lim', limsup: 'lim sup', liminf: 'lim inf', max: 'max', min: 'min', sup: 'sup', inf: 'inf', det: 'det', gcd: 'gcd',
  deg: 'deg', dim: 'dim', ker: 'ker', arg: 'arg', Pr: 'Pr', mod: 'mod', bmod: 'mod', pmod: 'mod',
};
const ignored = new Set(['left', 'right', 'big', 'Big', 'bigg', 'Bigg', 'bigl', 'bigr', 'Bigl', 'Bigr', 'displaystyle', 'textstyle', 'scriptstyle', 'limits', 'nolimits',
  'hspace', 'vspace', 'phantom', 'mathstrut', 'strut', 'relax', 'allowbreak', 'nonumber', 'notag', 'label']);
const environments = new Set(['aligned', 'align', 'align*', 'alignat', 'equation', 'equation*', 'gather', 'gather*', 'split', 'array', 'matrix', 'pmatrix', 'bmatrix', 'Bmatrix', 'vmatrix', 'cases', 'multline', 'eqnarray']);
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
const simple = (text: string): boolean => /^[\p{L}\p{N}.′∞]+$/u.test(text) || /^[\p{L}]\p{M}*$/u.test(text);
const wrapped = (text: string): boolean => {
  if (!text.startsWith('(') || !text.endsWith(')')) return false;
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '(') depth++;
    else if (text[i] === ')' && --depth === 0 && i < text.length - 1) return false;
  }
  return true;
};
const group = (text: string): string => simple(text) || !text || wrapped(text) ? text : '(' + text + ')';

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
  return chars.length === 1 ? mark + text : mark + '(' + text + ')';
}

/** Converts a LaTeX math fragment to readable Unicode. `\\` becomes a newline; callers split on it. */
export function latexToUnicode(source: string): string {
  const s = source;
  let out = '';
  for (let i = 0; i < s.length;) {
    const char = s[i]!;
    if (char === '\\') {
      const name = /^[a-zA-Z]+\*?/.exec(s.slice(i + 1))?.[0].replace(/\*$/, '') ?? s[i + 1] ?? '';
      i += 1 + name.length;
      if (name === 'frac' || name === 'dfrac' || name === 'tfrac' || name === 'cfrac') {
        const a = argument(s, i), b = argument(s, a.next); i = b.next;
        out += group(latexToUnicode(a.raw)) + '/' + group(latexToUnicode(b.raw));
      } else if (name === 'binom') {
        const a = argument(s, i), b = argument(s, a.next); i = b.next;
        out += 'C(' + latexToUnicode(a.raw) + ',' + latexToUnicode(b.raw) + ')';
      } else if (name === 'sqrt') {
        let index = '';
        while (s[i] === ' ') i++;
        if (s[i] === '[') {const end = s.indexOf(']', i); if (end > 0) {index = latexToUnicode(s.slice(i + 1, end)); i = end + 1;}}
        const a = argument(s, i); i = a.next;
        out += (index ? script(index, supers, '^') : '') + '√' + group(latexToUnicode(a.raw));
      } else if (name === 'text' || name === 'mathrm' || name === 'textrm' || name === 'textit' || name === 'textbf' || name === 'mbox' || name === 'operatorname' || name === 'mathsf' || name === 'mathtt') {
        const a = argument(s, i); i = a.next; out += name.startsWith('text') || name === 'mbox' ? a.raw : latexToUnicode(a.raw);
      } else if (name === 'mathbf' || name === 'mathit' || name === 'mathcal' || name === 'mathscr' || name === 'mathfrak' || name === 'boldsymbol' || name === 'bm' || name === 'pmb') {
        const a = argument(s, i); i = a.next; out += latexToUnicode(a.raw);
      } else if (name === 'mathbb') {
        const a = argument(s, i); i = a.next; out += blackboard(latexToUnicode(a.raw));
      } else if (name === 'boxed') {
        const a = argument(s, i); i = a.next; out += '[' + latexToUnicode(a.raw) + ']';
      } else if (Object.hasOwn(accents, name)) {
        const a = argument(s, i); i = a.next; const body = latexToUnicode(a.raw);
        out += [...body].length === 1 ? body + accents[name] : name === 'overline' || name === 'underline' ? [...body].map(c => c + accents[name]).join('') : body;
      } else if (name === 'begin' || name === 'end') {
        const a = argument(s, i); i = a.next;
        if (s[i] === '{' && name === 'begin' && /^(array)$/.test(a.raw)) i = argument(s, i).next;
        if (!environments.has(a.raw)) out += '\\' + name + '{' + a.raw + '}';
        else if (name === 'end') out += '\n';
      } else if (ignored.has(name)) {
        if (name === 'left' || name === 'right') {if (s[i] === '.') i++;}
        else if (name === 'hspace' || name === 'vspace' || name === 'phantom' || name === 'label') i = argument(s, i).next;
      } else if (Object.hasOwn(symbols, name)) out += symbols[name];
      else {
        out += '\\' + name;
        if (s[i] === '{') {const a = argument(s, i); i = a.next; out += '{' + latexToUnicode(a.raw) + '}';}
      }
      continue;
    }
    if (char === '^' || char === '_') {
      const a = argument(s, i + 1); i = a.next;
      out += char === '^' ? script(latexToUnicode(a.raw), supers, '^') : script(latexToUnicode(a.raw), subs, '_');
      continue;
    }
    i++;
    if (char === '{' || char === '}') continue;
    if (char === '&' || char === '~') out += ' ';
    else if (char === "'") out += '′';
    else out += char;
  }
  return out.replace(/[ \t]{2,}/g, ' ').replace(/ *\n */g, '\n').trim();
}
