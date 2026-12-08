/**
 * Diagnostic handler for ReadTool.
 */
export function diagnoseRead(args: Record<string, unknown>, rawError: string): string | undefined {
  const filePath = String(args.file_path ?? args.path ?? 'file');

  if (rawError.includes('ENOENT') || rawError.includes('File not found') || rawError.includes('no such file')) {
    return `File "${filePath}" does not exist. Call Glob to locate the actual file path before retrying. Do not guess file names.`;
  }

  if (rawError.includes('exceeds 32 MiB') || rawError.includes('File exceeds') || rawError.includes('too large')) {
    return `File "${filePath}" exceeds the 32 MiB file limit. Use Grep with path and a specific pattern, or use a bounded Shell extraction of the needed portion.`;
  }
  if (rawError.includes('Image exceeds 10 MiB')) {
    return `Image "${filePath}" exceeds 10 MiB. Resize or re-export a copy under that limit, then Read the copy.`;
  }

  if (rawError.includes('EISDIR') || rawError.includes('is a directory')) {
    return `Path "${filePath}" is a directory, not a file. Call Glob with pattern to inspect directory contents.`;
  }

  if (rawError.includes('Binary') || rawError.includes('not valid UTF-')) {
    return `Read cannot decode "${filePath}" as supported text. Inspect the file type or encoding with Shell and extract a readable text copy if needed.`;
  }

  return undefined;
}
