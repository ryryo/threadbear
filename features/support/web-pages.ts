// Little web sites for the web panel scenarios (features/web-panels.feature),
// on this machine, made before the app starts as its environment names one:
//
// - the panel's own site: a home page with links to a page of its own and to
//   the other site, plain and in new windows;
// - another site (another port is another site, as WebPanelPool.sameSite
//   has it), where a link that leaves the panel goes;
// - a stand-in for Convex's embedded dashboard, which asks for its
//   credentials as the real one does (docs.convex.dev/platform-apis/embedded-dashboard)
//   and says in its title whose it got, never the key itself. The GPUI app
//   is pointed at it with THREADBEAR_CONVEX_EMBEDDED, which only a scripted
//   build reads.
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

export type DownloadCounts = {
  attachment: number;
  redirect: number;
  target: number;
  auth: number;
  authorization: number;
  slow: number;
  wrongSize: number;
  noLength: number;
};

export type AuthCounts = {
  challenges: number;
  accepted: number;
  rejected: number;
};

export type Sites = {
  home: string;
  other: string;
  dashboard: string;
  /** The loopback server's last document request for the language test. */
  browserLanguage: () => string | undefined;
  /** The same-origin page that asks for the synthetic Basic credential. */
  auth: string;
  /** A second same-origin document, for the navigation-cancels fixture. */
  authSecond: string;
  /** Exact generated loopback payload for the owned-download fixture. */
  downloadText: string;
  downloadBytes: number;
  downloads: () => DownloadCounts;
  authCounts: () => AuthCounts;
  /** Synthetic launcher values. Never put these in a page, dump or file. */
  authUser: string;
  authPassword: string;
  authToken: string;
};

let servers: http.Server[] = [];

/** A synthetic service worker path and scope shared by both loopback sites.
 * It is not under an existing fixture page path, so registering it cannot
 * intercept or replace any fixture request. */
export const SITE_DATA_WORKER = {
  path: '/tb-site-data-sw/sw.js',
  scope: '/tb-site-data-sw/',
} as const;

const SITE_DATA_WORKER_SCRIPT = `self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));
`;

function serviceWorkerRoute(req: http.IncomingMessage, res: http.ServerResponse): boolean {
  const pathname = (req.url ?? '').split('?')[0];
  if (pathname !== SITE_DATA_WORKER.path) return false;
  res.writeHead(200, {
    'content-type': 'text/javascript; charset=utf-8',
    'cache-control': 'no-store',
    'service-worker-allowed': SITE_DATA_WORKER.scope,
  });
  res.end(SITE_DATA_WORKER_SCRIPT);
  return true;
}

type ExtraRoute = (req: http.IncomingMessage, res: http.ServerResponse, base: string) => boolean;

function popupPage(body: string): string {
  return `<!doctype html><title>Popup fixture</title>${body}`;
}

function serve(pages: (base: string) => Record<string, string>, extra?: ExtraRoute): Promise<string> {
  return new Promise((resolve, reject) => {
    let base = '';
    const server = http.createServer((req, res) => {
      if (extra?.(req, res, base)) return;
      const page = pages(base)[(req.url ?? '/').split('?')[0]];
      res.writeHead(page === undefined ? 404 : 200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(page ?? '<title>Not here</title>');
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      servers.push(server);
      resolve(base);
    });
  });
}

const DOWNLOAD_TEXT = 'threadbear-owned-download\n';
const DOWNLOAD = Buffer.from(DOWNLOAD_TEXT);

function downloadRoute(
  counts: DownloadCounts,
  req: http.IncomingMessage,
  res: http.ServerResponse,
): boolean {
  const pathname = (req.url ?? '/').split('?')[0];
  if (!pathname.startsWith('/download/')) return false;
  const attachment = () => {
    res.writeHead(200, {
      'content-type': 'application/octet-stream',
      'content-disposition': 'attachment; filename="fixture.bin"',
      'content-length': String(DOWNLOAD.length),
      'cache-control': 'no-store',
    });
    res.end(DOWNLOAD);
  };
  switch (pathname) {
    case '/download/counts':
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify(counts));
      return true;
    case '/download/attachment':
      counts.attachment += 1;
      attachment();
      return true;
    case '/download/redirect':
      counts.redirect += 1;
      res.writeHead(302, { location: '/download/target', 'cache-control': 'no-store' });
      res.end();
      return true;
    case '/download/target':
      counts.target += 1;
      attachment();
      return true;
    case '/download/auth':
      counts.auth += 1;
      if (req.headers.authorization !== undefined) counts.authorization += 1;
      res.writeHead(401, {
        'www-authenticate': 'Basic realm="fixture"',
        'content-type': 'text/plain; charset=utf-8',
        'cache-control': 'no-store',
      });
      res.end('credentials are not accepted');
      return true;
    case '/download/wrong-size':
      counts.wrongSize += 1;
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-disposition': 'attachment; filename="wrong-size.bin"',
        'content-length': String(DOWNLOAD.length + 1),
        'cache-control': 'no-store',
      });
      res.end(DOWNLOAD);
      return true;
    case '/download/no-length':
      counts.noLength += 1;
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-disposition': 'attachment; filename="no-length.bin"',
        'cache-control': 'no-store',
        'transfer-encoding': 'chunked',
      });
      res.write(DOWNLOAD.subarray(0, 4));
      res.end(DOWNLOAD.subarray(4));
      return true;
    case '/download/slow':
      counts.slow += 1;
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-disposition': 'attachment; filename="slow.bin"',
        'content-length': String(DOWNLOAD.length),
        'cache-control': 'no-store',
      });
      res.write(DOWNLOAD.subarray(0, 3));
      setTimeout(() => {
        if (!res.destroyed && !res.writableEnded) res.end(DOWNLOAD.subarray(3));
      }, 3000);
      return true;
    default:
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
      res.end('not here');
      return true;
  }
}

function authRoute(
  counts: AuthCounts,
  user: string,
  password: string,
  req: http.IncomingMessage,
  res: http.ServerResponse,
): boolean {
  const pathname = (req.url ?? '/').split('?')[0];
  if (!pathname.startsWith('/auth/')) return false;
  if (pathname === '/auth/counts') {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify(counts));
    return true;
  }
  if (pathname === '/auth/second') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end('<!doctype html><title>Second auth page</title><p id="result">second</p>');
    return true;
  }
  if (pathname !== '/auth/basic') {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
    res.end('not here');
    return true;
  }
  const expected = 'Basic ' + Buffer.from(`${user}:${password}`).toString('base64');
  if (req.headers.authorization === expected) {
    counts.accepted += 1;
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'x-threadbear-fixture': 'accepted',
    });
    res.end('<!doctype html><title>Signed in</title><p id="result">accepted</p>');
    return true;
  }
  counts.challenges += 1;
  if (req.headers.authorization !== undefined) counts.rejected += 1;
  res.writeHead(401, {
    'www-authenticate': 'Basic realm="threadbear-fixture"',
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end('<!doctype html><title>Authentication required</title><p id="result">required</p>');
  return true;
}

export async function startSites(): Promise<Sites> {
  // The popup fixture's redirect chain crosses the two loopback origins. The
  // other site's server starts before the home port is known, so the route
  // reads this value when a request arrives, never at startup.
  let popupHome = '';
  const popupRoute = (req: http.IncomingMessage, res: http.ServerResponse): boolean => {
    const pathname = (req.url ?? '').split('?')[0];
    if (!pathname.startsWith('/popup-login/')) return false;
    const html = (body: string, headers: Record<string, string> = {}) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', ...headers });
      res.end(body);
    };
    switch (pathname) {
      case '/popup-login/start':
        if (!popupHome) break;
        res.writeHead(302, { location: `${popupHome}/popup-login/middle`, 'cache-control': 'no-store' });
        res.end();
        return true;
      case '/popup-login/middle':
        if (!popupHome) break;
        res.writeHead(302, { location: `${popupHome}/popup-login/finish`, 'cache-control': 'no-store' });
        res.end();
        return true;
      case '/popup-login/finish':
        html(popupPage(`<script>
          const mark = window.opener?.popupMark ?? 'same-context';
          localStorage.setItem('tb-popup-profile', mark);
          document.cookie = 'tb-popup-profile=' + encodeURIComponent(mark) + '; Path=/; Max-Age=3600';
          window.opener?.popupResult?.('done');
          window.close();
        </script><p id="result">done</p>`));
        return true;
      case '/popup-login/cancel':
        html(popupPage('<script>window.close()</script><p id="result">cancelled</p>'));
        return true;
      case '/popup-login/nested':
        if (!popupHome) break;
        html(popupPage(`<script>
          window.open('${popupHome}/popup-login/finish', 'nested', 'width=420,height=360');
        </script><p id="result">nested tried</p>`));
        return true;
      default:
        break;
    }
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
    res.end('not here');
    return true;
  };
  const other = await serve(
    () => ({ '/video': '<!doctype html><title>Video</title><p>A video on another site.</p>', '/docs': '<!doctype html><title>Docs</title>' }),
    (req, res) => popupRoute(req, res) || serviceWorkerRoute(req, res),
  );
  const counts: DownloadCounts = { attachment: 0, redirect: 0, target: 0, auth: 0, authorization: 0, slow: 0, wrongSize: 0, noLength: 0 };
  const authCounts: AuthCounts = { challenges: 0, accepted: 0, rejected: 0 };
  const authUser = 'fixture-user';
  const authPassword = `synthetic-${randomUUID()}`;
  const authToken = randomUUID();
  let browserLanguage: string | undefined;
  const home = await serve((base) => ({
    '/browser-language': '<!doctype html><title>Browser language fixture</title>',
    '/': `<!doctype html><title>Panel home</title><body style="font:14px -apple-system,system-ui;padding:16px">
<p><a id="download" href="${base}/download/attachment">Download the fixture file</a></p>
<p><a id="auth" href="${base}/auth/basic">Sign in to the fixture page</a></p>
<p><a id="other" href="${other}/video">A video on another site</a></p>
<p><a id="next" href="${base}/second">Another of this site's pages</a></p>
<p><a id="next-window" target="_blank" href="${base}/second">The same, in a new window</a></p>
<p><a id="other-window" target="_blank" href="${other}/video">The video, in a new window</a></p>
<p><a id="file-window" target="_blank" href="file:///etc/hosts">A file on this Mac, in a new window</a></p>
<p><a id="data-window" target="_blank" href="data:text/html,%3Ctitle%3EMade%20of%20data%3C%2Ftitle%3E">A page made of data, in a new window</a></p>
<p><button id="many">Four ways to the other site, a second apart, on one click</button></p>
<p><button id="many-windows">The same, a new window first</button></p>
<p><button id="late-link">A new window, then a link six seconds late</button></p>
<script>
const link = (n, target) => { const a = document.createElement('a'); a.href = '${other}/video?' + n; a.target = target; document.body.append(a); a.click(); };
const wait = (ms) => { const until = performance.now() + ms; while (performance.now() < until) {} };
// One click, then four ways to the other site a little over a second apart,
// all inside the five seconds Chromium keeps a click's activation: a link
// and a link in a new window from the click's handler, still running, then
// a window.open and a change of location from timers it set. Only the first
// may reach the browser.
document.getElementById('many').onclick = () => {
  link(0, '');
  wait(1200);
  link(1, '_blank');
  // The change of location last: a page that stays in the panel takes
  // this one away.
  setTimeout(() => open('${other}/video?2'), 1200);
  setTimeout(() => { location.href = '${other}/video?3'; }, 2400);
};
// The same with a new window first: Chromium uses a click's activation up
// for a new window only when it makes one, and a panel makes none, so a
// window then another and a link could each still have it (Codex review).
document.getElementById('many-windows').onclick = () => {
  open('${other}/video?0');
  wait(1200);
  link(1, '_blank');
  wait(1200);
  link(2, '');
  document.title = 'Tried them all';
};
// A link held back past the click's five seconds: the page stops in the
// navigation's own event, opens a window there, and waits, and the link
// reaches the app later still carrying the click (Codex review, 12 Nov).
document.getElementById('late-link').onclick = () => {
  navigation.addEventListener('navigate', () => { open('${other}/video?0'); wait(6000); }, { once: true });
  link(1, '');
};
</script>
<div style="height:900px"></div>
<button id="colored-pick" type="button" style="appearance:none;display:block;width:144px;height:48px;padding:0;border:0;background:rgb(24,167,85);color:white" onclick="this.dataset.activations = String(1 + Number(this.dataset.activations || 0))">Colored button</button>
<div style="height:400px"></div>`,
    '/popup': `<!doctype html><title>Popup opener</title><body style="font:14px -apple-system,system-ui;padding:16px">
<p id="result">waiting</p>
<p><button id="open-login" type="button">Start popup login</button></p>
<p><button id="open-cancel" type="button">Start cancelled popup login</button></p>
<p><button id="open-nested" type="button">Start nested popup login</button></p>
<p><button id="open-blank" type="button">Start blank popup</button></p>
<script>
window.openerMarker = 'original-document';
window.popupResult = (value) => {
  document.getElementById('result').textContent = value;
  document.title = 'Popup ' + value;
};
document.getElementById('open-login').onclick = () => {
  window.open('${other}/popup-login/start', 'tb-login', 'width=500,height=640');
};
document.getElementById('open-cancel').onclick = () => {
  window.open('${other}/popup-login/cancel', 'tb-login-cancel', 'width=500,height=640');
};
document.getElementById('open-nested').onclick = () => {
  window.open('${other}/popup-login/nested', 'tb-login-nested', 'width=500,height=640');
};
document.getElementById('open-blank').onclick = () => {
  window.open('about:blank', 'tb-blank', 'width=500,height=640');
};
</script>`,
    '/second': '<!doctype html><title>Second page</title><p>The site\'s second page.</p>',
    // Buttons at known places, and every press the page gets with where it
    // landed, for features/tools/panel-hits.ts.
    '/hits': `<!doctype html><title>Hits</title><body style="margin:0;font:13px -apple-system,system-ui">
<button id="b1" style="position:absolute;left:20px;top:40px;width:120px;height:26px">One</button>
<button id="b2" style="position:absolute;left:20px;top:300px;width:120px;height:26px">Two</button>
<script>
window.hits = [];
addEventListener('mousedown', (e) => hits.push({ x: e.clientX, y: e.clientY, on: e.target.id || e.target.tagName }), true);
</script>`,
  }), (req, res) => {
    if (req.url === '/browser-language') browserLanguage = req.headers['accept-language'];
    return downloadRoute(counts, req, res) || authRoute(authCounts, authUser, authPassword, req, res) || popupRoute(req, res) || serviceWorkerRoute(req, res);
  });
  popupHome = home;
  const dashboard = await serve(() => ({
    '/': `<!doctype html><title>Waiting for credentials</title><body style="font:14px -apple-system,system-ui;padding:16px">
<p><a id="docs" href="${other}/docs">Convex's docs</a></p>
<script>
addEventListener('message', (e) => {
  if (e.data && e.data.type === 'dashboard-credentials') {
    document.title = 'Credentials for ' + e.data.deploymentName + (e.data.adminKey ? ' with a key' : ' with no key');
  }
});
postMessage({ type: 'dashboard-credentials-request' }, location.origin);
</script>`,
  }));
  return {
    home: `${home}/`,
    other,
    browserLanguage: () => browserLanguage,
    dashboard: `${dashboard}/`,
    auth: `${home}/auth/basic`,
    authSecond: `${home}/auth/second`,
    downloadText: DOWNLOAD_TEXT,
    downloadBytes: DOWNLOAD.length,
    downloads: () => ({ ...counts }),
    authCounts: () => ({ ...authCounts }),
    authUser,
    authPassword,
    authToken,
  };
}

export function stopSites() {
  for (const server of servers.splice(0)) server.close();
}
