// Serves this folder over http://localhost:<PORT> (default 8000) so the web page can be opened in a browser.
// Any static file server works; this one only exists so that nothing extra has to be installed.

import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json' };

export function startStaticServer(port) {
  const server = http.createServer(async (request, response) => {
    const path = new URL(request.url, 'http://static').pathname;
    if (path === '/') {
      response.writeHead(302, { Location: '/web/' });
      return response.end();
    }
    const file = normalize(join(ROOT, decodeURIComponent(path.endsWith('/') ? `${path}index.html` : path)));
    if (!file.startsWith(ROOT.endsWith(sep) ? ROOT : ROOT + sep)) return notFound(response);
    try {
      const body = await readFile(file);
      response.writeHead(200, { 'Content-Type': TYPES[extname(file)] ?? 'application/octet-stream' });
      response.end(body);
    } catch {
      notFound(response);
    }
  });
  return new Promise((resolve) => server.listen(port, () => resolve(server)));
}

function notFound(response) {
  response.writeHead(404);
  response.end();
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const server = await startStaticServer(Number(process.env.PORT ?? 8000));
  console.log(`Web page: http://localhost:${server.address().port}/web/`);
}
