import 'dotenv/config';
import express from 'express';
import type { Request, Response, NextFunction } from 'express';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const BACKEND_PORT = Number(process.env.HT_PORT || 3010);
const BACKEND_HOST = '127.0.0.1';

const ROOT_DIR = process.cwd();
const WEB_DIR = path.resolve(ROOT_DIR, 'web');
const SERVER_SCRIPT = path.resolve(ROOT_DIR, 'server', 'tubehaus_server.py');
const STATE_DIR = path.resolve(process.env.HT_STATE || path.join(ROOT_DIR, 'state'));
const DOWNLOAD_DIR = path.resolve(process.env.HT_DOWNLOAD_DIR || path.join(STATE_DIR, 'dl'));

// Ensure state directory exists and initialize non-blocking default config on first run
// so the web app opens directly without requiring a headless terminal setup code.
function ensureInitialState(): void {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.mkdirSync(DOWNLOAD_DIR, { recursive: true });
  const configPath = path.join(STATE_DIR, 'config.json');
  const hasAuthEnv = Boolean(
    (process.env.HT_ACCOUNTS || '').trim() ||
    (process.env.TUBEHAUS_AUTH || '').trim() ||
    (process.env.HT_PUBLIC_MODE || '').trim() ||
    (process.env.TUBEHAUS_PUBLIC || '').trim()
  );
  if (!fs.existsSync(configPath) && !hasAuthEnv) {
    fs.writeFileSync(configPath, JSON.stringify({ HT_ACCOUNTS: '0' }, null, 1), {
      encoding: 'utf8',
      mode: 0o600,
    });
  }
}

let backendProc: ChildProcess | null = null;
let shuttingDown = false;

function startBackend(): void {
  if (shuttingDown) return;

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HT_BIND: BACKEND_HOST,
    HT_PORT: String(BACKEND_PORT),
    HT_STATE: STATE_DIR,
    HT_DOWNLOAD_DIR: DOWNLOAD_DIR,
    HT_YT_PROXY: process.env.HT_YT_PROXY ?? '',
    HT_WARP_ROTATE: process.env.HT_WARP_ROTATE ?? '0',
    HT_PUBLIC_URL: process.env.HT_PUBLIC_URL || process.env.APP_URL || '',
    PYTHONUNBUFFERED: '1',
  };

  const proc = spawn('python3', [SERVER_SCRIPT], {
    cwd: ROOT_DIR,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  backendProc = proc;

  proc.stdout?.on('data', (chunk: Buffer) => {
    process.stdout.write(chunk);
  });
  proc.stderr?.on('data', (chunk: Buffer) => {
    process.stderr.write(chunk);
  });

  proc.on('exit', (code, signal) => {
    if (backendProc === proc) {
      backendProc = null;
    }
    if (!shuttingDown) {
      console.error(`[tubehaus] backend exited (code=${code}, signal=${signal}); restarting in 1s...`);
      setTimeout(startBackend, 1000);
    }
  });
}

function stopBackend(): void {
  shuttingDown = true;
  if (backendProc && !backendProc.killed) {
    backendProc.kill('SIGTERM');
  }
}

process.on('SIGINT', () => {
  stopBackend();
  process.exit(0);
});
process.on('SIGTERM', () => {
  stopBackend();
  process.exit(0);
});
process.on('exit', () => {
  stopBackend();
});

async function waitForBackend(timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ok = await new Promise<boolean>((resolve) => {
      const req = http.get(
        { host: BACKEND_HOST, port: BACKEND_PORT, path: '/api/p/health', timeout: 500 },
        (res) => {
          res.resume();
          resolve(res.statusCode === 200);
        }
      );
      req.on('error', () => resolve(false));
      req.on('timeout', () => {
        req.destroy();
        resolve(false);
      });
    });
    if (ok) return;
    await new Promise((r) => setTimeout(r, 100));
  }
}

function checkAuth(req: Request): Promise<number> {
  return new Promise((resolve) => {
    const headers: Record<string, string | string[]> = {};
    if (req.headers.cookie) headers.cookie = req.headers.cookie;
    if (req.headers.authorization) headers.authorization = req.headers.authorization;
    if (req.headers.host) headers.host = req.headers.host;
    if (req.headers['x-forwarded-for']) {
      headers['x-forwarded-for'] = req.headers['x-forwarded-for'];
    } else if (req.socket.remoteAddress) {
      headers['x-forwarded-for'] = req.socket.remoteAddress;
    }

    const authReq = http.request(
      {
        host: BACKEND_HOST,
        port: BACKEND_PORT,
        path: '/api/p/auth/check',
        method: 'GET',
        headers,
        timeout: 3000,
      },
      (authRes) => {
        authRes.resume();
        resolve(authRes.statusCode || 204);
      }
    );
    authReq.on('error', () => resolve(204));
    authReq.on('timeout', () => {
      authReq.destroy();
      resolve(204);
    });
    authReq.end();
  });
}

function isAuthExempt(p: string): boolean {
  return (
    p === '/signup' ||
    p === '/login' ||
    p === '/robots.txt' ||
    p === '/api/p/health' ||
    p.startsWith('/y/') ||
    p.startsWith('/api/p/auth/')
  );
}

function isSpaPageRoute(p: string): boolean {
  if (p === '/') return true;
  if (p === '/watch' || p === '/results' || p === '/playlist' || p === '/settings') return true;
  if (p === '/shorts' || p.startsWith('/shorts/')) return true;
  if (p.startsWith('/channel/') || p.startsWith('/c/') || p.startsWith('/user/')) return true;
  if (p.startsWith('/@')) return true;
  if (p.startsWith('/hashtag/')) return true;
  if (p.startsWith('/feed/')) {
    if (
      p.startsWith('/feed/channel/') ||
      p.startsWith('/feed/playlist/') ||
      p.startsWith('/feed/private') ||
      p.startsWith('/feed/webhook/')
    ) {
      return false;
    }
    return true;
  }
  return false;
}

function proxyToBackend(req: Request, res: Response): void {
  const headers: http.OutgoingHttpHeaders = { ...req.headers };
  const clientIp = req.socket.remoteAddress || '127.0.0.1';
  headers['x-forwarded-for'] = headers['x-forwarded-for']
    ? `${headers['x-forwarded-for']}, ${clientIp}`
    : clientIp;
  if (!headers['x-forwarded-host'] && req.headers.host) {
    headers['x-forwarded-host'] = req.headers.host;
  }
  if (!headers['x-forwarded-proto']) {
    headers['x-forwarded-proto'] = req.protocol || 'http';
  }

  const proxyReq = http.request(
    {
      host: BACKEND_HOST,
      port: BACKEND_PORT,
      path: req.originalUrl,
      method: req.method,
      headers,
    },
    (proxyRes) => {
      const outHeaders: http.OutgoingHttpHeaders = { ...proxyRes.headers };
      // Allow framing in AI Studio preview iframe for regular responses
      if (outHeaders['x-frame-options'] && !req.path.startsWith('/api/p/auth/app')) {
        delete outHeaders['x-frame-options'];
      }
      res.writeHead(proxyRes.statusCode || 502, outHeaders);
      proxyRes.pipe(res);
    }
  );

  proxyReq.on('error', () => {
    if (!res.headersSent) {
      res.status(502).json({ error: 'Backend unavailable' });
    } else if (!res.writableEnded) {
      res.end();
    }
  });

  res.on('close', () => {
    if (!res.writableEnded) {
      proxyReq.destroy();
    }
  });

  if (req.method === 'GET' || req.method === 'HEAD') {
    proxyReq.end();
  } else {
    req.pipe(proxyReq);
  }
}

async function main(): Promise<void> {
  ensureInitialState();
  startBackend();
  await waitForBackend();

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', true);

  // Privacy & hardening headers matching Caddyfile.docker (omitting X-Frame-Options for iframe compatibility)
  app.use((_req: Request, res: Response, next: NextFunction) => {
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Permissions-Policy', 'interest-cohort=(), browsing-topics=()');
    next();
  });

  app.get('/robots.txt', (_req: Request, res: Response) => {
    res.type('text/plain').send('User-agent: *\nDisallow: /\n');
  });

  // Forward-auth gate matching Caddyfile.docker auth-auto when accounts are enabled
  app.use(async (req: Request, res: Response, next: NextFunction) => {
    if (isAuthExempt(req.path)) {
      return next();
    }
    const status = await checkAuth(req);
    if (status === 401) {
      const accept = String(req.headers.accept || '');
      if (accept.includes('text/html')) {
        const back = req.originalUrl.startsWith('/') && !req.originalUrl.startsWith('//') && !req.originalUrl.includes('\\')
          ? req.originalUrl
          : '/';
        return res.redirect(302, `/login?r=${encodeURIComponent(back)}`);
      }
      return res.status(401).json({ error: 'Please sign in' });
    }
    return next();
  });

  app.get(['/signup', '/login'], (_req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-cache');
    res.sendFile(path.join(WEB_DIR, 'y', 'auth.html'));
  });

  app.use(
    '/y',
    express.static(path.join(WEB_DIR, 'y'), {
      setHeaders: (res: Response) => {
        res.setHeader('Cache-Control', 'no-cache');
      },
    })
  );

  // SPA entry routes matching Caddyfile.docker @page
  app.use((req: Request, res: Response, next: NextFunction) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    if (req.query.classic !== undefined) return next();
    if (!isSpaPageRoute(req.path)) return next();

    const accept = String(req.headers.accept || '');
    if (req.path === '/' || accept.includes('text/html')) {
      res.setHeader('Cache-Control', 'no-cache');
      return res.sendFile(path.join(WEB_DIR, 'index.html'));
    }
    return next();
  });

  // Everything else proxies directly to tubehaus_server.py
  app.use((req: Request, res: Response) => {
    proxyToBackend(req, res);
  });

  app.listen(PORT, HOST, () => {
    console.log(`[tubehaus] web front listening on http://${HOST}:${PORT} (backend 127.0.0.1:${BACKEND_PORT})`);
  });
}

main().catch((err) => {
  console.error('[tubehaus] fatal startup error:', err);
  process.exit(1);
});
