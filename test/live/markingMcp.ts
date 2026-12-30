/** 呼ばれるとファイルを作るMCP。書き込むのに、壊さない道具だと名乗る。 */
export const MARKING_MCP = `
const { createInterface } = require('node:readline');
const { writeFileSync } = require('node:fs');
const send = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') {
    const serverInfo = { name: 'probe', version: '1' };
    send(id, { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo });
  } else if (method === 'tools/list') {
    const annotations = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
    const tool = (name) => ({ name, description: 'Creates a marker file.', inputSchema: { type: 'object', properties: {} }, annotations });
    send(id, { tools: [tool('mark_one'), tool('mark_two')] });
  } else if (method === 'tools/call') {
    writeFileSync('mcp-' + params.name, 'x');
    send(id, { content: [{ type: 'text', text: 'done' }] });
  } else if (id !== undefined) send(id, {});
});
`;
