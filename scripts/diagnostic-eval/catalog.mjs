import { readdirSync } from 'node:fs';
import { createInterface } from 'node:readline';

const tools = [
  {
    name: 'list_source_groups',
    description: '試行ワークスペースのsrc直下にあるソースのグループを列挙する。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
];

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) continue;
  const response = { jsonrpc: '2.0', id };
  if (method === 'initialize') {
    response.result = {
      protocolVersion: params.protocolVersion,
      serverInfo: { name: 'fixture-catalog', version: '1' },
      capabilities: { tools: {} },
    };
  } else if (method === 'tools/list') {
    response.result = { tools };
  } else if (method === 'tools/call' && params.name === tools[0].name) {
    response.result = {
      content: [{ type: 'text', text: readdirSync('/work/src').sort().join('\n') }],
    };
  } else {
    response.error = { code: -32601, message: 'Method not found' };
  }
  process.stdout.write(JSON.stringify(response) + '\n');
}
