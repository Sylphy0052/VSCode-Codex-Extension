// Runs under the MCP client's stdio transport. Discovery never launches the upstream server.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import readline from 'node:readline';
import { clearInterval, clearTimeout, setInterval, setTimeout } from 'node:timers';
import { URL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { findBrowser, started } from './browser-process.mjs';

const [name, marker, command, ...args] = process.argv.slice(2);
if (!['codegraph', 'playwright'].includes(name)) throw new Error('Unknown MCP server');
const browserMarker =
  name === 'playwright' &&
  process.env.AGENT_MCP_BROWSER_MARKER === path.join(path.dirname(marker), 'browser.pid')
    ? process.env.AGENT_MCP_BROWSER_MARKER
    : undefined;
const catalog = name === 'codegraph' ? './codegraph-tools.json' : './playwright.json';
const tools = JSON.parse(fs.readFileSync(new URL(catalog, import.meta.url), 'utf8'));
let upstream,
  idleTimer,
  generation,
  inFlight = 0,
  releaseAfterCalls = false;
let nextId = 0;
const active = new Map();
const send = (message) => {
  if (!process.stdout.destroyed)
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
};
process.stdout.on('error', () => close());
const write = (child, message) =>
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
function stop(server = upstream) {
  if (!server) return;
  clearInterval(server.monitor);
  if (browserMarker && server === upstream) {
    try {
      fs.unlinkSync(browserMarker);
    } catch (error) {
      if (error.code !== 'ENOENT') process.stderr.write(error.message + '\n');
    }
  }
  if (server === upstream) {
    upstream = undefined;
    clearTimeout(idleTimer);
  }
  for (const waiter of server.pending.values()) waiter.reject(new Error('MCP server disconnected'));
  server.pending.clear();
  server.child.stdin.end();
  // This child leads its own Linux process group. Signal only while Node owns the live child.
  const signal = (kind) => {
    const child = server.child;
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
    try {
      process.kill(-child.pid, kind);
    } catch (error) {
      if (error.code !== 'ESRCH') process.stderr.write(error.message + '\n');
    }
  };
  signal('SIGTERM');
  const escalation = setTimeout(() => signal('SIGKILL'), 2000);
  server.child.once('close', () => clearTimeout(escalation));
}
function request(server, method, params, clientId) {
  const id = ++nextId;
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(
      () => {
        if (server === upstream) stop(server);
      },
      method === 'tools/call' ? 120000 : 15000,
    );
    server.pending.set(id, {
      resolve(value) {
        clearTimeout(timeout);
        resolve(value);
      },
      reject(error) {
        clearTimeout(timeout);
        reject(error);
      },
    });
    if (clientId !== undefined) active.set(clientId, { server, id });
    write(server.child, { id, method, params });
  });
}
function start() {
  generation = fs.readFileSync(marker, 'utf8');
  const child = spawn(command, args, {
    stdio: ['pipe', 'pipe', 'inherit'],
    detached: process.platform !== 'win32',
  });
  const server = { child, pending: new Map(), noPages: name === 'playwright' };
  upstream = server;
  const gone = () => {
    if (upstream === server) stop(server);
  };
  child.on('error', gone);
  child.stdin.on('error', gone);
  child.once('exit', gone);
  readline.createInterface({ input: child.stdout }).on('line', (line) => {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      gone();
      return;
    }
    if (msg.method) {
      if (msg.id !== undefined)
        write(child, {
          id: msg.id,
          error: { code: -32601, message: 'Client capability unavailable' },
        });
      else if (msg.method === 'notifications/progress') send(msg);
      return;
    }
    const waiter = server.pending.get(msg.id);
    if (!waiter) return;
    server.pending.delete(msg.id);
    if (msg.error)
      waiter.reject(Object.assign(new Error(msg.error.message), { code: msg.error.code }));
    else waiter.resolve(msg.result);
  });
  server.ready = (async () => {
    await request(server, 'initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'codex-on-demand', version: '1' },
    });
    write(child, { method: 'notifications/initialized' });
    const catalog = await request(server, 'tools/list', {});
    server.tools = catalog.tools;
  })();
  return server;
}
function noTabs(result) {
  return result?.content?.some(
    (item) =>
      item.type === 'text' &&
      item.text.trim() === '### Result\nNo open tabs. Navigate to a URL to create one.',
  );
}
async function call(msg) {
  const advertised = tools.find((t) => t.name === msg.params?.name);
  if (!advertised) throw new Error('Unknown tool');
  clearTimeout(idleTimer);
  inFlight++;
  let server;
  const initializing = { cancelled: false };
  active.set(msg.id, initializing);
  try {
    server = upstream ?? start();
    try {
      await server.ready;
    } catch (error) {
      if (server === upstream) stop(server);
      throw error;
    }
    if (initializing.cancelled) throw new Error('MCP request cancelled');
    const actual = server.tools.find((t) => t.name === advertised.name);
    // Without a default index, Codegraph adds projectPath to the required fields.
    const needsProject =
      name === 'codegraph' &&
      actual &&
      isDeepStrictEqual(actual.inputSchema, {
        ...advertised.inputSchema,
        required: [...advertised.inputSchema.required, 'projectPath'],
      });
    if (
      !actual ||
      (!needsProject && !isDeepStrictEqual(actual.inputSchema, advertised.inputSchema)) ||
      !isDeepStrictEqual(actual.annotations, advertised.annotations)
    ) {
      throw new Error('Installed MCP tool definition differs from the advertised catalog');
    }
    const params =
      needsProject && msg.params.arguments?.projectPath === undefined
        ? { ...msg.params, arguments: { ...msg.params.arguments, projectPath: process.cwd() } }
        : msg.params;
    const result = await request(server, 'tools/call', params, msg.id);
    if (name === 'playwright' && server === upstream && !result.isError) {
      if (
        advertised.name === 'browser_close' ||
        (advertised.name === 'browser_tabs' &&
          msg.params.arguments?.action === 'close' &&
          noTabs(result))
      )
        server.noPages = true;
      else {
        server.noPages = false;
        if (browserMarker && !closing)
          fs.writeFileSync(browserMarker, String(process.pid), { mode: 0o600 });
        // The user can also close the browser window directly, outside an MCP tool call.
        if (!server.monitor) {
          const browser = findBrowser(server.child.pid);
          if (browser?.start)
            server.monitor = setInterval(() => {
              if (!inFlight && started(browser.pid) !== browser.start) stop(server);
            }, 3000);
        }
      }
    }
    return result;
  } finally {
    active.delete(msg.id);
    if (--inFlight === 0) {
      if (releaseAfterCalls || upstream?.noPages) stop();
      else if (name === 'codegraph' && upstream) idleTimer = setTimeout(() => stop(), 60000);
      releaseAfterCalls = false;
    }
  }
}
async function handle(msg) {
  if (msg.id === undefined) {
    const pending = active.get(msg.params?.requestId);
    if (msg.method === 'notifications/cancelled' && pending && !pending.server)
      pending.cancelled = true;
    if (msg.method === 'notifications/cancelled' && pending?.server)
      write(pending.server.child, {
        method: msg.method,
        params: { ...msg.params, requestId: pending.id },
      });
    return;
  }
  let result;
  switch (msg.method) {
    case 'initialize':
      result = {
        protocolVersion: '2025-11-25',
        capabilities: { tools: {} },
        serverInfo: { name, version: '1' },
      };
      break;
    case 'tools/list':
      result = { tools };
      break;
    case 'ping':
      result = {};
      break;
    case 'tools/call':
      result = await call(msg);
      break;
    default:
      return send({ id: msg.id, error: { code: -32601, message: 'Method not found' } });
  }
  send({ id: msg.id, result });
}
const input = readline.createInterface({ input: process.stdin });
input.on('line', (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  handle(msg).catch((error) =>
    send({
      id: msg.id,
      error: { code: Number.isInteger(error.code) ? error.code : -32603, message: error.message },
    }),
  );
});
let closing = false;
function close() {
  if (closing) return;
  closing = true;
  watcher.close();
  if (inFlight) releaseAfterCalls = true;
  else stop();
  input.close();
  process.stdin.destroy();
}
const watcher = fs.watch(path.dirname(marker), (_, file) => {
  if (file && file !== path.basename(marker)) return;
  let value;
  try {
    value = fs.readFileSync(marker, 'utf8');
  } catch {
    close();
    return;
  }
  if (upstream && value !== generation) {
    if (inFlight) releaseAfterCalls = true;
    else stop();
  }
});
watcher.on('error', close);
input.once('close', close);
process.on('SIGTERM', close);
