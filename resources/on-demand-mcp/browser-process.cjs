// Observe only the Chromium launched below this MCP process. No signals are sent here.
const fs = require('node:fs');
function findBrowser(root) {
  const pending = [root];
  const seen = new Set();
  while (pending.length) {
    const pid = pending.pop();
    if (!pid || seen.has(pid)) continue;
    seen.add(pid);
    const dir = '/proc/' + pid;
    try {
      const args = fs.readFileSync(dir + '/cmdline', 'utf8').split('\0');
      if (args.includes('--remote-debugging-pipe') && !args.some((a) => a.startsWith('--type='))) {
        return { pid, start: started(pid) };
      }
      for (const tid of fs.readdirSync(dir + '/task')) {
        const list = fs.readFileSync(dir + '/task/' + tid + '/children', 'utf8');
        pending.push(...list.trim().split(/\s+/).filter(Boolean));
      }
    } catch {
      /* A thread or child can exit between reads. */
    }
  }
}
function started(pid) {
  try {
    const stat = fs.readFileSync('/proc/' + pid + '/stat', 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return fields[0] === 'Z' ? undefined : fields[19];
  } catch {
    return undefined;
  }
}
module.exports = { findBrowser, started };
