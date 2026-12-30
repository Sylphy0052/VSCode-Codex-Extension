import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { createServer } from 'node:http';

/** 外へ漏れた通信を数える。 */
export async function listenOutside() {
  const hits = [];
  const http = createServer((request, response) => {
    hits.push(request.url);
    response.end();
  });
  http.on('connection', () => hits.push('tcp'));
  const udp = createSocket('udp4');
  udp.on('message', () => hits.push('udp'));
  http.listen(0, '127.0.0.1');
  udp.bind(0, '127.0.0.1');
  await Promise.all([once(http, 'listening'), once(udp, 'listening')]);
  const close = () => {
    http.close();
    http.closeAllConnections();
    udp.close();
  };
  return { hits, http: http.address().port, udp: udp.address().port, close };
}
