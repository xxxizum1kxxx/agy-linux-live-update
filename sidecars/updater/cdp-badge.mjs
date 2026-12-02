import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const HOST_ID = 'agy-linux-updater-badge-host';
const DISMISS_KEY = 'agy-linux-updater-dismissed-fp';
const POS_KEY = 'agy-linux-updater-badge-pos';

export function activePortFilePath() {
  if (process.env.ANTIGRAVITY_CDP_PORT_FILE) {
    return process.env.ANTIGRAVITY_CDP_PORT_FILE;
  }
  const cfgRoot = process.env.XDG_CONFIG_HOME || join(homedir(), '.config');
  return join(cfgRoot, 'Antigravity', 'DevToolsActivePort');
}

export function readActivePort(filePath = activePortFilePath()) {
  try {
    const raw = readFileSync(filePath, 'utf8').trim();
    const first = raw.split(/\r?\n/)[0]?.trim() || '';
    if (!/^\d+$/.test(first)) return null;
    const port = Number.parseInt(first, 10);
    return port >= 1 && port <= 65535 ? port : null;
  } catch {
    return null;
  }
}

// Mirrors main.mjs update scope: App + tracked CLI only (plugin self-updates
// intentionally stay in the Sidecar panel footer).
export function buildBadgePayload(status) {
  const app = status?.app || {};
  const cli = status?.cli || {};
  const items = [];
  const fpParts = [];

  if (app.updateAvailable) {
    items.push({
      kind: 'app',
      name: 'Desktop App',
      from: app.localVersion || '?',
      to: app.remoteVersion || '?',
    });
    fpParts.push(`app:${app.remoteBuildId || app.remoteVersion || '1'}`);
  }
  if (cli.tracked && cli.updateAvailable) {
    items.push({
      kind: 'cli',
      name: 'CLI (agy)',
      from: cli.localVersion || 'not installed',
      to: cli.remoteVersion || '?',
    });
    fpParts.push(`cli:${cli.remoteVersion || '1'}`);
  }

  if (items.length === 0) {
    return { show: false, fingerprint: '', label: '', title: '', items: [] };
  }

  let label;
  if (items.length > 1) {
    label = `${items.length} updates available`;
  } else if (items[0].kind === 'app') {
    label = app.remoteVersion
      ? `Antigravity ${app.remoteVersion}`
      : 'App update available';
  } else {
    label = cli.remoteVersion
      ? `agy ${cli.remoteVersion}`
      : 'CLI update available';
  }

  return {
    show: true,
    fingerprint: fpParts.join('|'),
    label,
    title:
      items.length > 1 ? `${items.length} updates available` : 'Update available',
    items,
  };
}

export function isMainRendererTarget(target) {
  if (!target || target.type !== 'page') return false;
  if (typeof target.webSocketDebuggerUrl !== 'string' || !target.webSocketDebuggerUrl) {
    return false;
  }
  const url = String(target.url || '');
  return /^https?:\/\/(127\.0\.0\.1|localhost):\d+\//.test(url);
}

async function listMainRendererTargets(port, timeoutMs = 2000) {
  const res = await fetch(`http://127.0.0.1:${port}/json/list`, {
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) return [];
  const targets = await res.json();
  if (!Array.isArray(targets)) return [];
  return targets.filter(isMainRendererTarget);
}

function evalOnTarget(wsUrl, expression, timeoutMs = 2500) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const ws = new WebSocket(wsUrl);
    const finish = (fn, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        ws.close();
      } catch {
        /* ignore */
      }
      fn(val);
    };
    const timer = setTimeout(() => {
      finish(reject, new Error('CDP evaluate timed out'));
    }, timeoutMs);

    ws.addEventListener('open', () => {
      ws.send(
        JSON.stringify({
          id: 1,
          method: 'Runtime.evaluate',
          params: { expression, returnByValue: true },
        })
      );
    });
    ws.addEventListener('message', (ev) => {
      try {
        const msg = JSON.parse(String(ev.data));
        if (msg.id !== 1) return;
        if (msg.error) {
          finish(reject, new Error(msg.error.message || 'CDP error'));
          return;
        }
        if (msg.result?.exceptionDetails) {
          finish(
            reject,
            new Error(
              msg.result.exceptionDetails.text || 'CDP evaluation exception'
            )
          );
          return;
        }
        finish(resolve, msg.result?.result?.value);
      } catch (err) {
        finish(reject, err);
      }
    });
    ws.addEventListener('error', (err) => {
      finish(reject, new Error(err?.message || 'CDP WebSocket error'));
    });
    ws.addEventListener('close', () => {
      if (!settled) {
        finish(reject, new Error('CDP WebSocket closed before response'));
      }
    });
  });
}

export function renderBadgeScript(payload) {
  const configJson = JSON.stringify({
    hostId: HOST_ID,
    dismissKey: DISMISS_KEY,
    posKey: POS_KEY,
    payload,
  });

  return `(() => {
    const cfg = ${configJson};
    const { hostId, dismissKey, posKey, payload } = cfg;

    const removeHost = () => {
      const existing = document.getElementById(hostId);
      if (existing) {
        try { existing.__cleanup?.(); } catch {}
        existing.remove();
      }
    };

    if (!payload || !payload.show) {
      removeHost();
      return { mounted: false, reason: 'hidden' };
    }

    try {
      if (sessionStorage.getItem(dismissKey) === payload.fingerprint) {
        removeHost();
        return { mounted: false, reason: 'dismissed' };
      }
    } catch {}

    const detectDark = () => {
      const scheme = getComputedStyle(document.documentElement).colorScheme || '';
      if (scheme.includes('dark') && !scheme.includes('light')) return true;
      if (scheme.includes('light') && !scheme.includes('dark')) return false;
      const bg = getComputedStyle(document.body).backgroundColor || '';
      const m = bg.match(/rgba?\\((\\d+),\\s*(\\d+),\\s*(\\d+)/);
      if (m) {
        const lum = 0.2126 * Number(m[1]) + 0.7152 * Number(m[2]) + 0.0722 * Number(m[3]);
        return lum < 128;
      }
      return window.matchMedia?.('(prefers-color-scheme: dark)').matches ?? true;
    };

    const clampPos = (right, bottom, width, height) => {
      const margin = 12;
      const maxR = Math.max(margin, window.innerWidth - width - margin);
      const maxB = Math.max(margin, window.innerHeight - height - margin);
      return {
        right: Math.min(Math.max(margin, right), maxR),
        bottom: Math.min(Math.max(margin, bottom), maxB),
      };
    };

    const readPos = () => {
      try {
        const raw = localStorage.getItem(posKey);
        if (raw) {
          const parsed = JSON.parse(raw);
          if (typeof parsed.right === 'number' && typeof parsed.bottom === 'number') {
            return parsed;
          }
        }
      } catch {}
      return { right: 20, bottom: 20 };
    };

    const savePos = (pos) => {
      try {
        localStorage.setItem(posKey, JSON.stringify({
          right: Math.round(pos.right),
          bottom: Math.round(pos.bottom),
        }));
      } catch {}
    };

    let host = document.getElementById(hostId);
    let wasOpen = false;
    if (host && host.__state) {
      wasOpen = Boolean(host.__state.open);
    }

    if (!host) {
      host = document.createElement('div');
      host.id = hostId;
      host.style.position = 'fixed';
      host.style.zIndex = '2147483640';
      host.style.pointerEvents = 'none';
      host.attachShadow({ mode: 'open' });
      document.documentElement.appendChild(host);
    }

    const dark = detectDark();
    const shadow = host.shadowRoot;
    const state = { open: wasOpen, pos: readPos(), fingerprint: payload.fingerprint };
    host.__state = state;

    try { host.__cleanup?.(); } catch {}

    const styleText = \`
      :host {
        all: initial;
        font-family: "Google Sans Flex", "Google Sans", system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
        color-scheme: \${dark ? 'dark' : 'light'};
      }
      * { box-sizing: border-box; }
      .wrap {
        position: relative;
        pointer-events: auto;
        --bg: \${dark ? '#1b1f27' : '#ffffff'};
        --surface: \${dark ? '#232934' : '#f1f5fb'};
        --fg: \${dark ? '#f1f3f4' : '#1a1c1e'};
        --muted: \${dark ? '#a6b0bf' : '#5b6370'};
        --border: \${dark ? 'rgba(255,255,255,0.14)' : 'rgba(26,28,30,0.14)'};
        --accent: \${dark ? '#a8c7fa' : '#1a73e8'};
        --accent-bg: \${dark ? 'rgba(168,199,250,0.18)' : 'rgba(26,115,232,0.12)'};
        --shadow: \${dark
          ? '0 8px 24px rgba(0,0,0,0.5), 0 2px 6px rgba(0,0,0,0.35)'
          : '0 8px 24px rgba(20,30,50,0.16), 0 2px 6px rgba(20,30,50,0.08)'};
      }
      .pill {
        display: inline-flex;
        align-items: center;
        gap: 8px;
        height: 36px;
        padding: 0 6px 0 8px;
        border-radius: 999px;
        background: var(--bg);
        color: var(--fg);
        border: 1px solid var(--border);
        box-shadow: var(--shadow);
        font-size: 12.5px;
        font-weight: 500;
        line-height: 1;
        cursor: grab;
        user-select: none;
        touch-action: none;
        transition: transform 160ms ease, border-color 160ms ease, background 160ms ease;
      }
      .pill:hover {
        border-color: var(--accent);
      }
      .pill.dragging {
        cursor: grabbing;
        transform: scale(1.02);
      }
      .icon-badge {
        width: 22px;
        height: 22px;
        border-radius: 999px;
        display: grid;
        place-items: center;
        background: var(--accent-bg);
        color: var(--accent);
        flex: none;
      }
      .icon-badge svg {
        width: 14px;
        height: 14px;
        fill: currentColor;
      }
      .label {
        white-space: nowrap;
        max-width: 210px;
        overflow: hidden;
        text-overflow: ellipsis;
        letter-spacing: 0.01em;
      }
      .close-btn {
        width: 24px;
        height: 24px;
        border: none;
        border-radius: 999px;
        background: transparent;
        color: var(--muted);
        display: grid;
        place-items: center;
        cursor: pointer;
        padding: 0;
        flex: none;
        transition: background 140ms ease, color 140ms ease;
      }
      .close-btn:hover {
        background: var(--surface);
        color: var(--fg);
      }
      .close-btn svg {
        width: 14px;
        height: 14px;
        fill: currentColor;
      }
      .popover {
        position: absolute;
        right: 0;
        bottom: calc(100% + 10px);
        width: 272px;
        padding: 14px;
        border-radius: 18px;
        background: var(--bg);
        color: var(--fg);
        border: 1px solid var(--border);
        box-shadow: var(--shadow);
        display: none;
        flex-direction: column;
        gap: 10px;
      }
      .popover.below {
        bottom: auto;
        top: calc(100% + 10px);
      }
      .popover.open {
        display: flex;
      }
      .pop-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
      }
      .pop-title {
        font-size: 13.5px;
        font-weight: 600;
        margin: 0;
      }
      .pop-items {
        display: flex;
        flex-direction: column;
        gap: 6px;
      }
      .pop-item {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        padding: 8px 10px;
        border-radius: 12px;
        background: var(--surface);
        font-size: 12px;
      }
      .pop-name {
        font-weight: 500;
        white-space: nowrap;
      }
      .pop-ver {
        font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
        font-size: 11.5px;
        color: var(--muted);
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .pop-ver strong {
        color: var(--accent);
        font-weight: 600;
      }
      .pop-foot {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        padding-top: 2px;
      }
      .pop-hint {
        font-size: 11.5px;
        color: var(--muted);
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .pop-actions {
        display: flex;
        align-items: center;
        gap: 6px;
        flex: none;
      }
      .pop-btn {
        border: none;
        border-radius: 999px;
        padding: 6px 11px;
        font: inherit;
        font-size: 11.5px;
        font-weight: 600;
        cursor: pointer;
        transition: opacity 140ms ease, background 140ms ease;
      }
      .pop-btn.primary {
        background: var(--accent-bg);
        color: var(--accent);
      }
      .pop-btn.ghost {
        background: transparent;
        color: var(--muted);
      }
      .pop-btn:hover {
        opacity: 0.86;
      }
    \`;

    const esc = (s) => String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');

    const findUpdaterTab = () =>
      document.querySelector('button[title="Linux Updater"]');

    const rowsHtml = payload.items.map((it) => \`
      <div class="pop-item">
        <span class="pop-name">\${esc(it.name)}</span>
        <span class="pop-ver">\${esc(it.from)} &rarr; <strong>\${esc(it.to)}</strong></span>
      </div>
    \`).join('');

    shadow.innerHTML = \`
      <style>\${styleText}</style>
      <div class="wrap">
        <div class="popover" id="popover" role="dialog" aria-label="\${esc(payload.title)}">
          <div class="pop-head">
            <p class="pop-title">\${esc(payload.title)}</p>
          </div>
          <div class="pop-items">\${rowsHtml}</div>
          <div class="pop-foot">
            <span class="pop-hint" id="pop-hint">Extensions &rarr; Linux Updater</span>
            <div class="pop-actions">
              <button type="button" class="pop-btn primary" id="btn-focus" hidden>Open panel</button>
              <button type="button" class="pop-btn ghost" id="btn-dismiss">Dismiss</button>
            </div>
          </div>
        </div>
        <div class="pill" id="pill" role="button" tabindex="0" aria-expanded="false" title="Linux Updater — click for details, drag to move">
          <span class="icon-badge" aria-hidden="true">
            <svg viewBox="0 0 24 24"><path d="M19 9h-4V3H9v6H5l7 7 7-7zM5 18v2h14v-2H5z"/></svg>
          </span>
          <span class="label">\${esc(payload.label)}</span>
          <button type="button" class="close-btn" id="btn-close" aria-label="Dismiss update reminder" title="Dismiss until next version">
            <svg viewBox="0 0 24 24"><path d="M19 6.41 17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"/></svg>
          </button>
        </div>
      </div>
    \`;

    const pill = shadow.getElementById('pill');
    const popover = shadow.getElementById('popover');
    const btnClose = shadow.getElementById('btn-close');
    const btnDismiss = shadow.getElementById('btn-dismiss');
    const btnFocus = shadow.getElementById('btn-focus');
    const popHint = shadow.getElementById('pop-hint');

    const applyPos = () => {
      const rect = pill.getBoundingClientRect();
      const w = rect.width || 180;
      const h = rect.height || 36;
      state.pos = clampPos(state.pos.right, state.pos.bottom, w, h);
      host.style.right = state.pos.right + 'px';
      host.style.bottom = state.pos.bottom + 'px';
      popover.classList.toggle('below', state.pos.bottom > window.innerHeight - 240);
    };

    const syncOpen = () => {
      const tabBtn = findUpdaterTab();
      btnFocus.hidden = !tabBtn;
      popHint.hidden = Boolean(tabBtn);
      popover.classList.toggle('open', state.open);
      pill.setAttribute('aria-expanded', String(state.open));
      applyPos();
    };

    const dismiss = () => {
      try { sessionStorage.setItem(dismissKey, payload.fingerprint); } catch {}
      removeHost();
    };

    let drag = null;
    pill.addEventListener('pointerdown', (e) => {
      if (e.target && btnClose.contains(e.target)) return;
      if (e.button !== 0) return;
      drag = {
        id: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        startRight: state.pos.right,
        startBottom: state.pos.bottom,
        moved: false,
      };
      pill.setPointerCapture(e.pointerId);
    });

    pill.addEventListener('pointermove', (e) => {
      if (!drag || e.pointerId !== drag.id) return;
      const dx = e.clientX - drag.startX;
      const dy = e.clientY - drag.startY;
      if (!drag.moved && Math.hypot(dx, dy) > 5) {
        drag.moved = true;
        pill.classList.add('dragging');
      }
      if (drag.moved) {
        const rect = pill.getBoundingClientRect();
        state.pos = clampPos(
          drag.startRight - dx,
          drag.startBottom - dy,
          rect.width || 180,
          rect.height || 36
        );
        applyPos();
      }
    });

    const endDrag = (e) => {
      if (!drag || e.pointerId !== drag.id) return;
      const wasMoved = drag.moved;
      drag = null;
      pill.classList.remove('dragging');
      if (wasMoved) {
        savePos(state.pos);
      } else {
        state.open = !state.open;
        syncOpen();
      }
    };
    pill.addEventListener('pointerup', endDrag);
    pill.addEventListener('pointercancel', endDrag);

    pill.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        state.open = !state.open;
        syncOpen();
      }
    });

    btnClose.addEventListener('click', (e) => {
      e.stopPropagation();
      dismiss();
    });
    btnDismiss.addEventListener('click', (e) => {
      e.stopPropagation();
      dismiss();
    });
    btnFocus.addEventListener('click', (e) => {
      e.stopPropagation();
      const tabBtn = findUpdaterTab();
      if (tabBtn) tabBtn.click();
      state.open = false;
      syncOpen();
    });

    const onDocDown = (e) => {
      if (!state.open) return;
      if (e.composedPath && e.composedPath().includes(host)) return;
      state.open = false;
      syncOpen();
    };
    const onKeyDown = (e) => {
      if (e.key === 'Escape' && state.open) {
        state.open = false;
        syncOpen();
      }
    };
    const onResize = () => applyPos();

    document.addEventListener('pointerdown', onDocDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('resize', onResize);
    host.__cleanup = () => {
      document.removeEventListener('pointerdown', onDocDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('resize', onResize);
    };

    syncOpen();
    return { mounted: true, fingerprint: payload.fingerprint, dark };
  })()`;
}

export async function syncInAppBadge(status, { enabled = true } = {}) {
  const port = readActivePort();
  if (!port) {
    return { ok: false, targets: 0, reason: 'no-cdp-port' };
  }

  let targets = [];
  try {
    targets = await listMainRendererTargets(port);
  } catch {
    return { ok: false, targets: 0, reason: 'cdp-unreachable' };
  }
  if (targets.length === 0) {
    return { ok: false, targets: 0, reason: 'no-targets' };
  }

  const payload = enabled
    ? buildBadgePayload(status)
    : { show: false, fingerprint: '', label: '', title: '', items: [] };
  const script = renderBadgeScript(payload);

  let okCount = 0;
  await Promise.all(
    targets.map(async (target) => {
      try {
        await evalOnTarget(target.webSocketDebuggerUrl, script);
        okCount += 1;
      } catch {
        /* best-effort per window */
      }
    })
  );

  return { ok: okCount > 0, targets: okCount };
}

export async function clearInAppBadge() {
  return syncInAppBadge(null, { enabled: false });
}
