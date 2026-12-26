const object = (value: unknown): value is Record<string, any> => value !== null && typeof value === 'object' && !Array.isArray(value);

type Call = { id: string; parent: string | null; name: string; input: Record<string, any>; start: number; end: number; output: string; failed: boolean; file?: { path: string; content: string } };

export function nativeCalls(transcript: unknown[], failures: string[]): Call[] {
  const calls = new Map<string, Call>();
  for (const [index, raw] of transcript.entries()) {
    if (!object(raw)) { failures.push('Malformed native event'); continue; }
    if (!['assistant', 'user'].includes(raw.type)) continue;
    const parent = raw.parent_tool_use_id ?? null;
    if (parent !== null && typeof parent !== 'string') { failures.push('Malformed native parent scope'); continue; }
    if (!Array.isArray(raw.message?.content)) {
      if (raw.message?.content != null && typeof raw.message.content !== 'string') failures.push('Malformed native message content');
      continue;
    }
    for (const block of raw.message.content) {
      if (!object(block)) { failures.push('Malformed native content block'); continue; }
      if (raw.type === 'assistant' && block.type === 'tool_use') {
        const key = JSON.stringify([parent, block.id]);
        if (typeof block.id !== 'string' || !block.id || calls.has(key) || typeof block.name !== 'string' || !object(block.input)) {
          failures.push('Missing or duplicate native tool identity');
          continue;
        }
        calls.set(key, { id: block.id, parent, name: block.name, input: block.input, start: index, end: -1, output: '', failed: false });
      } else if (raw.type === 'user' && block.type === 'tool_result') {
        const call = calls.get(JSON.stringify([parent, block.tool_use_id]));
        if (!call || call.end !== -1) { failures.push('Orphaned or duplicate native result'); continue; }
        call.end = index;
        call.failed = block.is_error === true || call.name === 'Bash' && raw.tool_use_result?.interrupted === true;
        if (typeof block.content === 'string') call.output = block.content;
        else if (Array.isArray(block.content) && block.content.every(part => object(part) && part.type === 'text' && typeof part.text === 'string')) {
          call.output = block.content.map(part => part.text).join('\n');
        } else if (call.name === 'ToolSearch' && Array.isArray(block.content)
          && block.content.every(part => object(part) && part.type === 'tool_reference' && typeof part.tool_name === 'string')) {
          call.output = block.content.map(part => part.tool_name).join('\n');
        } else { call.failed = true; failures.push('Unsupported native result content'); }
        const file = raw.tool_use_result?.type === 'text' ? raw.tool_use_result.file : undefined;
        if (call.name === 'Read' && !call.failed && object(file) && typeof call.input.file_path === 'string' && file.filePath === call.input.file_path && typeof file.content === 'string'
          && file.startLine === 1 && file.numLines === file.content.split('\n').length && file.totalLines === file.numLines
          && call.output === file.content.split('\n').map((line: string, index: number) => `${index + 1}\t${line}`).join('\n')) {
          call.file = { path: file.filePath, content: file.content };
        }
      }
    }
  }
  for (const call of calls.values()) {
    if (call.end < 0) failures.push('Missing native tool completion');
  }
  return [...calls.values()];
}
