// Mobile-width smoke capture (outsider O-5): settings tab and the
// active-note preview at a 390px phone viewport, in a sealed
// headless Obsidian (private Xvfb, isolated HOME, disposable vault
// seeded from examples/demo-vault - never the user's live screen
// or vault).
//
// Launch pattern (see ledger rounds/mobile-evidence/ for the exact
// invocation used): xvfb-run obsidian --ozone-platform=x11
// --remote-debugging-port=9351 with HOME pointed at the isolated
// home whose obsidian.json registry opens the disposable vault.
// This script then drives CDP: device-metrics override to 390x844,
// open Morning.md, run the active-note command, audit + screenshot
// the preview modal, then the settings popout at the same width.
//
// Usage: node scripts/mobile-smoke.mjs [outDir] [port]
import { writeFileSync, mkdirSync } from 'node:fs';

const OUT =
  process.argv[2] ||
  '/home/temo/.local/state/repo-apex-loop/obsidian-better-auto-linker-plugin/rounds/mobile-evidence';
const PORT = Number(process.argv[3] || 9351);
const PID = 'obsidian-better-auto-linker-plugin';
mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = { steps: {} };
const flush = () =>
  writeFileSync(`${OUT}/results.json`, JSON.stringify(log, null, 2));

async function poll(fn, timeoutMs = 25000, step = 500) {
  const start = Date.now();
  for (;;) {
    const value = await fn();
    if (value) {
      return value;
    }
    if (Date.now() - start > timeoutMs) {
      return null;
    }
    await sleep(step);
  }
}

async function connect(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => {
    ws.onopen = res;
    ws.onerror = rej;
  });
  let id = 0;
  const pending = new Map();
  ws.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      pending.get(message.id)(message);
      pending.delete(message.id);
    }
  };
  const send = (method, params = {}) =>
    new Promise((resolve) => {
      const callId = ++id;
      pending.set(callId, resolve);
      ws.send(JSON.stringify({ id: callId, method, params }));
    });
  const ev = async (expr) => {
    const response = await send('Runtime.evaluate', {
      expression: expr,
      returnByValue: true,
      awaitPromise: true,
    });
    return response.result?.result?.value ?? JSON.stringify(response.result).slice(0, 600);
  };
  await send('Runtime.enable');
  await send('Page.enable');
  await send('Emulation.enable');
  return { send, ev };
}

const listTargets = async () =>
  (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();

async function shot(conn, name) {
  try {
    const captured = await conn.send('Page.captureScreenshot', { format: 'png' });
    if (captured.result?.data) {
      writeFileSync(`${OUT}/${name}`, Buffer.from(captured.result.data, 'base64'));
    }
  } catch {
    // Screenshot is best-effort evidence; DOM audit is the record.
  }
}

async function pressEscape(conn) {
  for (const type of ['keyDown', 'keyUp']) {
    await conn.send('Input.dispatchKeyEvent', {
      type,
      key: 'Escape',
      code: 'Escape',
      windowsVirtualKeyCode: 27,
      nativeVirtualKeyCode: 27,
    });
  }
}

const MOBILE_METRICS = {
  width: 390,
  height: 844,
  deviceScaleFactor: 2,
  mobile: true,
};

let main = null;
for (let i = 0; i < 40 && !main; i++) {
  try {
    const targets = await listTargets();
    main =
      targets.find((t) => t.type === 'page' && /index\.html/.test(t.url)) ??
      targets.find((t) => t.type === 'page');
  } catch {
    // CDP not up yet.
  }
  if (!main) {
    await sleep(750);
  }
}
if (!main) {
  log.fatal = 'no page target';
  flush();
  process.exit(1);
}

const M = await connect(main.webSocketDebuggerUrl);
const A = `(typeof app !== 'undefined' ? app : window.app)`;
await poll(async () => (await M.ev(`typeof app !== 'undefined'`)) === true, 30000);
await sleep(2000);
log.trust = await poll(async () => {
  const clicked = await M.ev(
    `(() => { const b = [...document.querySelectorAll('.modal button')].find((x) => /Trust author|Trust the author|Faire confiance/i.test(x.innerText || '')); if (b) { b.click(); return 'clicked'; } return null; })()`
  );
  return clicked === 'clicked' ? clicked : null;
}, 45000, 1000);
log.commands = await poll(async () => {
  const commands = await M.ev(
    `(() => { try { return ${A}.commands.listCommands().filter((c) => c.id.startsWith('${PID}:')).map((c) => c.id); } catch { return null; } })()`
  );
  return Array.isArray(commands) && commands.length >= 4 ? commands : null;
}, 30000);
flush();
if (!log.commands) {
  log.fatal = 'no plugin commands';
  flush();
  process.exit(1);
}

// Phone viewport from here on (both sessions).
await M.send('Emulation.setDeviceMetricsOverride', MOBILE_METRICS);
await sleep(1200);

log.steps.viewport = await M.ev(
  `({ innerWidth: window.innerWidth, innerHeight: window.innerHeight })`
);

// Open the demo Morning note and run the active-note command.
log.steps.opened = await M.ev(
  `(async () => { const f = ${A}.vault.getFileByPath('Notes/Morning.md'); if (!f) return 'no-file'; const leaf = ${A}.workspace.getLeaf(true); await leaf.openFile(f); return 'opened:' + f.path; })()`
);
await sleep(1500);
await M.ev(`(() => { ${A}.commands.executeCommandById('${PID}:auto-link-active-note'); return 'ran'; })()`);
log.steps.previewAudit = await poll(async () => {
  const audit = await M.ev(`(() => {
    const modal = document.querySelector('.modal');
    if (!modal) return null;
    const rect = modal.getBoundingClientRect();
    const boxes = [...modal.querySelectorAll('input[type="checkbox"]')].map((box) => {
      const row = box.closest('label');
      const rowRect = row ? row.getBoundingClientRect() : null;
      return {
        checked: box.checked,
        labels: box.labels ? box.labels.length : null,
        rowWidth: rowRect ? Math.round(rowRect.width) : null,
        rowText: row ? row.innerText.slice(0, 100) : null,
      };
    });
    const overflow = [...modal.querySelectorAll('*')]
      .filter((el) => el.scrollWidth > el.clientWidth + 1 && el.clientWidth > 0)
      .slice(0, 8)
      .map((el) => el.tagName + '.' + String(el.className).slice(0, 40) + ':' + el.scrollWidth + '>' + el.clientWidth);
    return {
      modalWidth: Math.round(rect.width),
      ariaLabelledby: modal.getAttribute('aria-labelledby'),
      paragraphs: [...modal.querySelectorAll('p')].map((p) => p.innerText.slice(0, 220)),
      boxes,
      overflow,
    };
  })()`);
  return audit && typeof audit === 'object' ? audit : null;
}, 20000);
await shot(M, 'mobile-active-preview.png');
flush();
await pressEscape(M);
await sleep(1000);
log.steps.previewClosed = await M.ev(
  `document.querySelector('.modal') === null`
);

// Settings live in a desktop popout BrowserWindow that ignores CDP
// device-metrics override (measured 980px twice); try resizing the
// popout window itself, then audit whatever width results - the
// audit records the achieved width honestly either way.
await M.ev(
  `(() => { const s = ${A}.setting; s.open(); s.openTabById('${PID}'); return s.activeTab?.id; })()`
);
await sleep(2500);
const popout = (await listTargets()).find(
  (t) => t.type === 'page' && t.id !== main.id
);
log.steps.settingsPopoutFound = Boolean(popout);
if (popout) {
  const P = await connect(popout.webSocketDebuggerUrl);
  await P.ev(`(() => { try { window.resizeTo(390, 844); } catch {} return window.innerWidth; })()`);
  await P.send('Emulation.setDeviceMetricsOverride', MOBILE_METRICS);
  await sleep(1500);
  log.steps.settingsAudit = await P.ev(`(() => {
    const items = [...document.querySelectorAll('.setting-item')];
    return {
      viewportWidth: window.innerWidth,
      headings: [...document.querySelectorAll('h2,h3')].map((h) => h.innerText.slice(0, 60)),
      itemCount: items.length,
      names: items.map((item) => item.querySelector('.setting-item-name')?.innerText?.slice(0, 60)),
      overflowItems: items.filter((item) => item.getBoundingClientRect().right > window.innerWidth + 1).length,
    };
  })()`);
  await shot(P, 'mobile-settings.png');
  await P.send('Emulation.clearDeviceMetricsOverride', {});
}
await M.send('Emulation.clearDeviceMetricsOverride', {});
flush();
console.log(JSON.stringify(log, null, 2));
// Open CDP sockets keep the event loop alive; exit explicitly.
process.exit(0);
