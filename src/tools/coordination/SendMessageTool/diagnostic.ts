/**
 * Diagnostic handler for SendMessageTool.
 */
export function diagnoseSendMessage(args: Record<string, unknown>, rawError: string): string | undefined {
  const target = String(args.to ?? '');

  if (rawError.includes('Unknown') || rawError.includes('not found') || rawError.includes('invalid target')) {
    return `Cannot deliver message to "${target}". Call ListActors and use an available actor ID in to. Only for an intended broadcast, use {"to":"all","type":"inform"}.`;
  }

  return undefined;
}
