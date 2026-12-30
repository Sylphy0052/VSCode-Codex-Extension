/** 見張りの入口。答えられないときは断る。CLIは、フックが失敗すると道具を通す。 */
import { readFileSync } from 'node:fs';
import { respond } from './antigravityGuard';

let answer: Record<string, unknown>;
try {
  answer = respond(readFileSync(0, 'utf8'), process.argv[2] ?? '', process.argv[3] === 'deny');
} catch {
  answer = { decision: 'deny', reason: 'The plan guard failed. Stop and tell the user.' };
}
process.stdout.write(JSON.stringify(answer));
