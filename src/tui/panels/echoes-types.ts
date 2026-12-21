/** An on-demand view of this window's timeline, not another history store. */
export interface EchoesEntry {
  readonly headerId: string;
  readonly number: number; // display ordinal, 1-based within this timeline
  readonly time?: number | undefined;
  readonly title: string;
  readonly prompt: string;
  readonly assignment?: boolean;
  readonly answer: string;
  readonly owner: string;
  readonly summary: string;
  readonly interrupted?: boolean | undefined;
}
export interface EchoesQuote {
  readonly source: string; // short, visible attribution, without Markdown prefix
  readonly text: string; // literal excerpt, never an instruction to the host
}
