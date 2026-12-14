export const READ_TOOL_NAME = 'Read';

export const READ_OMITTED = '(Remaining lines omitted)';
export const readContinuation = (offset: number) => '\nNext Read offset: ' + offset;

/** Appended to a text read that returned exactly what the previous read of the same range returned (a fact about the result, so it lives in the result). */
export const READ_UNCHANGED_NOTE = 'Unchanged since your previous read of this range; that earlier result is still current.';

export const READ_DESCRIPTION =
  'Read local text with 1-based line numbers (offset 1, limit 2000). Pages stop at whole lines within 256 KiB. Continue at the next line with offset. A single oversized line requires bounded extraction. Files above 32 MiB are rejected. PNG, JPG, JPEG, GIF and WebP images up to 10 MiB are presented visually. Directories, PDFs and notebook rendering are unsupported.';
