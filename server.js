// 컨테이너(Builder의 MCP Server 배포)용 실행 파일. api/mcp.js의 처리기를 node:http로 감싼다.
// POST는 어느 경로든 MCP 요청으로 처리하고, /mcp가 아닌 GET·HEAD는 상태 확인용으로 200을 돌려준다.
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { POST as handle, notices } from './api/mcp.js';

const port = Number(process.env.LISTEN_PORT) || 8000; // 플랫폼의 기본 컨테이너 포트(8080은 플랫폼이 쓴다)
export const LIMIT = 65536; // 요청 본문 상한(바이트)

export function createApp() {
  return createServer(async (req, res) => {
    try {
      const path = (req.url ?? '/').split('?')[0].replace(/\/+$/, '');
      if ((req.method === 'GET' || req.method === 'HEAD') && path !== '/mcp') {
        res.writeHead(200, { 'content-type': 'text/plain' }).end(req.method === 'HEAD' ? undefined : 'ok');
        return;
      }
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > LIMIT) {
          req.pause();
          res.writeHead(413, { connection: 'close' }).end(() => req.destroy());
          return;
        }
        chunks.push(chunk);
      }
      const headers = { 'content-type': 'application/json' };
      if (req.headers['x-api-key']) headers['x-api-key'] = String(req.headers['x-api-key']);
      const body = req.method === 'GET' || req.method === 'HEAD' ? undefined : Buffer.concat(chunks);
      const out = await handle(new Request('http://localhost/mcp', { method: req.method, headers, body }));
      res.writeHead(out.status, Object.fromEntries(out.headers)).end(Buffer.from(await out.arrayBuffer()));
    } catch (e) {
      console.error(`ziptalk server: request failed (${String(e?.code ?? e?.name ?? 'error').slice(0, 40)})`);
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  });
}

if (import.meta.main ?? (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)) {
  createApp().listen(port, '0.0.0.0', () => {
    console.log(`ziptalk mcp listening on ${port}`);
    notices().catch((e) => console.error(`ziptalk server: warmup failed (${String(e?.name ?? 'error').slice(0, 40)})`)); // 첫 요청이 느리지 않게 LH 공고와 SH 공급계획을 미리 받아 둔다
  });
}
