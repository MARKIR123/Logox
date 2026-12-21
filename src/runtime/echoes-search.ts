/** A hit describes where to look, not who is right. Both Echoes views search literal text. */
export function searchTerms(query: string): string[] {
  return [...new Set(query.toLowerCase().split(/\s+/).filter(Boolean))];
}

export interface EchoesDocument {readonly number: number; readonly fields: readonly string[]}
const folded = new WeakMap<EchoesDocument, string[]>();
/** Within one query all terms are required, possibly in different fields. Keep the matching field per term. */
export function echoesMatch(doc: EchoesDocument, terms: readonly string[]): number[] | undefined {
  let fields = folded.get(doc);
  const hits: number[] = [];
  for (const term of terms) {
    if (/^#[0-9]+$/.test(term)) {
      if (term !== '#' + doc.number) return;
      continue;
    }
    if (!fields) {fields = doc.fields.map(value => value.toLowerCase()); folded.set(doc, fields);}
    const at = fields.findIndex(value => value.includes(term));
    if (at < 0) return;
    hits.push(at);
  }
  return hits;
}
