import { makeServer } from './server.js';
const port = Number(process.env.PORT || 4317);
if (!Number.isInteger(port) || port < 1 || port > 65535)
  throw new Error('PORTは1〜65535で指定してください');
makeServer({ port })
  .on('error', (error) => {
    const message =
      error.code === 'EADDRINUSE'
        ? 'ポートは使用中です。拡張の地球儀ボタンから開いてください。'
        : error.message;
    process.stderr.write(message + '\n');
    process.exitCode = 1;
  })
  .listen(port, '127.0.0.1', () =>
    process.stdout.write('Mission Control http://127.0.0.1:' + port + '\n'),
  );
