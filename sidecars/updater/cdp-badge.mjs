import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const HOST_ID = 'agy-linux-updater-badge-host';
const MINIMIZE_KEY = 'agy-linux-updater-minimized-fp';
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
  if (!/^https:\/\/(127\.0\.0\.1|localhost):\d+\//.test(url)) return false;
  const title = String(target.title || '');
  return (
    title === 'Antigravity' ||
    title.endsWith(' - Antigravity') ||
    /^https:\/\/(127\.0\.0\.1|localhost):\d+\/(c\/|$|\?)/.test(url)
  );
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
    minimizeKey: MINIMIZE_KEY,
    posKey: POS_KEY,
    payload,
  });

  return `(() => {
    const cfg = ${configJson};
    const { hostId, minimizeKey, posKey, payload } = cfg;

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

    const readMinimized = (fp) => {
      try {
        return localStorage.getItem(minimizeKey) === fp;
      } catch {
        return false;
      }
    };

    const saveMinimized = (fp, minimized) => {
      try {
        if (minimized) localStorage.setItem(minimizeKey, fp);
        else localStorage.removeItem(minimizeKey);
      } catch {}
    };

    const dark = detectDark();
    let host = document.getElementById(hostId);
    let wasOpen = false;
    let isFreshMount = false;

    // Skip rebuilding DOM on periodic resyncs when nothing changed.
    if (host && host.__state) {
      if (
        host.__state.fingerprint === payload.fingerprint &&
        host.__state.dark === dark &&
        host.__state.version === 2
      ) {
        return {
          mounted: true,
          reused: true,
          fingerprint: payload.fingerprint,
          minimized: Boolean(host.__state.minimized),
          dark,
        };
      }
      wasOpen = Boolean(host.__state.open);
    }

    if (!host) {
      isFreshMount = true;
      host = document.createElement('div');
      host.id = hostId;
      host.style.position = 'fixed';
      host.style.zIndex = '2147483640';
      host.style.pointerEvents = 'none';
      host.attachShadow({ mode: 'open' });
      document.documentElement.appendChild(host);
    }

    const minimizedInit = readMinimized(payload.fingerprint);
    const state = {
      version: 2,
      open: minimizedInit ? false : wasOpen,
      minimized: minimizedInit,
      pos: readPos(),
      fingerprint: payload.fingerprint,
      dark,
    };
    const shadow = host.shadowRoot;

    try { host.__cleanup?.(); } catch {}

    const styleText = \`
      :host {
        all: initial;
        font-family: "Google Sans Flex", "Google Sans", system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
        color-scheme: \${dark ? 'dark' : 'light'};
        --spring-default: linear(0, 0.0285, 0.0994, 0.1946, 0.3008, 0.4087, 0.5119, 0.6066, 0.6904, 0.7627, 0.8233, 0.873, 0.9128, 0.9439, 0.9675, 0.985, 0.9974, 1.0057, 1.011, 1.0139, 1.0151, 1.015, 1.0142, 1.0129, 1.0114, 1.0097, 1.0081, 1.0066, 1.0053, 1.0041, 1.0031, 1.0023, 1);
        --spring-fast: linear(0, 0.0421, 0.1471, 0.2872, 0.4404, 0.5905, 0.7265, 0.842, 0.9342, 1.0031, 1.0503, 1.0789, 1.0924, 1.0944, 1.0882, 1.077, 1.0632, 1.0486, 1.0347, 1.0223, 1.0121, 1.004, 0.9981, 0.9942, 0.992, 0.9911, 0.9912, 0.9919, 0.9931, 0.9944, 0.9958, 0.9971, 1);
      }
      * { box-sizing: border-box; }
      .wrap {
        position: relative;
        display: flex;
        justify-content: flex-end;
        pointer-events: auto;
        --bg: \${dark ? '#1b1f27' : '#ffffff'};
        --surface: \${dark ? '#232934' : '#f1f5fb'};
        --fg: \${dark ? '#f1f3f4' : '#1a1c1e'};
        --muted: \${dark ? '#a6b0bf' : '#5b6370'};
        --border: \${dark ? 'rgba(255,255,255,0.14)' : 'rgba(26,28,30,0.14)'};
        --accent: \${dark ? '#a8c7fa' : '#1a73e8'};
        --accent-bg: \${dark ? 'rgba(168,199,250,0.18)' : 'rgba(26,115,232,0.12)'};
        --dot: \${dark ? '#d0bcff' : '#7c4dff'};
        --shadow: \${dark
          ? '0 8px 24px rgba(0,0,0,0.5), 0 2px 6px rgba(0,0,0,0.35)'
          : '0 8px 24px rgba(20,30,50,0.16), 0 2px 6px rgba(20,30,50,0.08)'};
      }
      .wrap.enter {
        animation: badge-in 380ms var(--spring-default) both;
      }
      @keyframes badge-in {
        from { opacity: 0; transform: translateY(10px) scale(0.86); }
        to { opacity: 1; transform: translateY(0) scale(1); }
      }
      .pill {
        position: relative;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        height: 36px;
        min-width: 36px;
        padding: 0 6px 0 7px;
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
        transition:
          padding 380ms var(--spring-default),
          transform 220ms var(--spring-fast),
          border-color 160ms ease,
          background 160ms ease;
      }
      .pill.minimized {
        padding: 0 6px;
      }
      .pill:hover {
        border-color: var(--accent);
      }
      .pill.dragging {
        cursor: grabbing;
        transform: scale(1.04);
      }
      .icon-badge {
        position: relative;
        width: 22px;
        height: 22px;
        border-radius: 999px;
        display: grid;
        place-items: center;
        background: var(--accent-bg);
        color: var(--accent);
        flex: none;
        transition: transform 340ms var(--spring-default);
      }
      .pill.minimized .icon-badge {
        transform: scale(1.06);
      }
      .icon-badge svg {
        width: 14px;
        height: 14px;
        fill: currentColor;
      }
      .mini-dot {
        position: absolute;
        top: -2px;
        right: -2px;
        width: 8px;
        height: 8px;
        border-radius: 999px;
        background: var(--dot);
        border: 2px solid var(--bg);
        opacity: 0;
        transform: scale(0);
        transition:
          opacity 200ms ease,
          transform 320ms var(--spring-fast);
      }
      .pill.minimized .mini-dot {
        opacity: 1;
        transform: scale(1);
      }
      .pill-body {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        overflow: hidden;
        max-width: 260px;
        margin-left: 8px;
        opacity: 1;
        transform: translateX(0);
        transition:
          max-width 380ms var(--spring-default),
          margin-left 380ms var(--spring-default),
          opacity 180ms ease,
          transform 320ms var(--spring-default);
      }
      .pill.minimized .pill-body {
        max-width: 0;
        margin-left: 0;
        opacity: 0;
        transform: translateX(6px);
        pointer-events: none;
      }
      .label {
        white-space: nowrap;
        max-width: 210px;
        overflow: hidden;
        text-overflow: ellipsis;
        letter-spacing: 0.01em;
      }
      .min-btn {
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
        transition: background 140ms ease, color 140ms ease, transform 180ms ease;
      }
      .min-btn:hover {
        background: var(--surface);
        color: var(--fg);
      }
      .min-btn:active {
        transform: scale(0.9);
      }
      .min-btn svg {
        width: 15px;
        height: 15px;
        fill: currentColor;
      }
      .popover {
        position: absolute;
        right: 0;
        bottom: calc(100% + 10px);
        width: 276px;
        padding: 14px;
        border-radius: 18px;
        background: var(--bg);
        color: var(--fg);
        border: 1px solid var(--border);
        box-shadow: var(--shadow);
        display: flex;
        flex-direction: column;
        gap: 10px;
        transform-origin: bottom right;
        opacity: 0;
        visibility: hidden;
        pointer-events: none;
        transform: translateY(10px) scale(0.88);
        transition:
          transform 220ms cubic-bezier(0.4, 0, 1, 1),
          opacity 160ms ease,
          visibility 0s linear 220ms;
      }
      .popover.below {
        bottom: auto;
        top: calc(100% + 10px);
        transform-origin: top right;
        transform: translateY(-10px) scale(0.88);
      }
      .popover.open {
        opacity: 1;
        visibility: visible;
        pointer-events: auto;
        transform: translateY(0) scale(1);
        transition:
          transform 380ms var(--spring-default),
          opacity 200ms ease,
          visibility 0s linear 0s;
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
        opacity: 0;
        transform: translateY(4px);
        transition:
          opacity 220ms ease,
          transform 320ms var(--spring-default);
      }
      .popover.open .pop-item {
        opacity: 1;
        transform: translateY(0);
      }
      .popover.open .pop-item:nth-child(2) {
        transition-delay: 45ms;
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
        transition: opacity 140ms ease, background 140ms ease, transform 140ms ease;
      }
      .pop-btn:active {
        transform: scale(0.95);
      }
      .pop-btn.primary {
        background: var(--accent-bg);
        color: var(--accent);
      }
      .pop-btn.ghost {
        background: transparent;
        color: var(--muted);
      }
      .pop-btn.ghost:hover {
        background: var(--surface);
        color: var(--fg);
      }
      .pop-btn.primary:hover {
        opacity: 0.88;
      }
      @media (prefers-reduced-motion: reduce) {
        *, *::before, *::after {
          animation-duration: 0.01ms !important;
          transition-duration: 0.01ms !important;
        }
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
      <div class="wrap\${isFreshMount ? ' enter' : ''}">
        <div class="popover" id="popover" role="dialog" aria-hidden="true" aria-label="\${esc(payload.title)}">
          <div class="pop-head">
            <p class="pop-title">\${esc(payload.title)}</p>
          </div>
          <div class="pop-items">\${rowsHtml}</div>
          <div class="pop-foot">
            <span class="pop-hint" id="pop-hint">Extensions &rarr; Linux Updater</span>
            <div class="pop-actions">
              <button type="button" class="pop-btn primary" id="btn-focus" hidden>Open panel</button>
              <button type="button" class="pop-btn ghost" id="btn-minimize-pop">Minimize</button>
            </div>
          </div>
        </div>
        <div class="pill" id="pill" role="button" tabindex="0" aria-expanded="false">
          <span class="icon-badge" aria-hidden="true">
            <svg viewBox="0 0 24 24"><path d="M19 9h-4V3H9v6H5l7 7 7-7zM5 18v2h14v-2H5z"/></svg>
            <span class="mini-dot"></span>
          </span>
          <span class="pill-body">
            <span class="label">\${esc(payload.label)}</span>
            <button type="button" class="min-btn" id="btn-minimize" aria-label="Minimize to circular icon" title="Minimize to icon">
              <svg viewBox="0 0 24 24"><path d="M10 6 8.59 7.41 13.17 12l-4.58 4.59L10 18l6-6z"/></svg>
            </button>
          </span>
        </div>
      </div>
    \`;

    const pill = shadow.getElementById('pill');
    const popover = shadow.getElementById('popover');
    const btnMinimize = shadow.getElementById('btn-minimize');
    const btnMinimizePop = shadow.getElementById('btn-minimize-pop');
    const btnFocus = shadow.getElementById('btn-focus');
    const popHint = shadow.getElementById('pop-hint');

    const applyPos = () => {
      const rect = pill.getBoundingClientRect();
      const w = rect.width || (state.minimized ? 36 : 180);
      const h = rect.height || 36;
      state.pos = clampPos(state.pos.right, state.pos.bottom, w, h);
      host.style.right = state.pos.right + 'px';
      host.style.bottom = state.pos.bottom + 'px';
      popover.classList.toggle('below', state.pos.bottom > window.innerHeight - 240);
    };

    const syncUI = () => {
      if (state.minimized) state.open = false;
      pill.classList.toggle('minimized', state.minimized);
      pill.title = state.minimized
        ? payload.label + ' — click to expand, drag to move'
        : 'Linux Updater — click for details, drag to move';
      btnMinimize.tabIndex = state.minimized ? -1 : 0;

      const tabBtn = findUpdaterTab();
      btnFocus.hidden = !tabBtn;
      popHint.hidden = Boolean(tabBtn);
      popover.classList.toggle('open', state.open);
      popover.setAttribute('aria-hidden', String(!state.open));
      pill.setAttribute('aria-expanded', String(state.open));
      applyPos();
    };

    const setMinimized = (next) => {
      state.minimized = Boolean(next);
      if (state.minimized) state.open = false;
      saveMinimized(payload.fingerprint, state.minimized);
      syncUI();
    };

    let drag = null;
    pill.addEventListener('pointerdown', (e) => {
      if (e.target && btnMinimize.contains(e.target)) return;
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
          rect.width || 36,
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
      } else if (state.minimized) {
        setMinimized(false);
      } else {
        state.open = !state.open;
        syncUI();
      }
    };
    pill.addEventListener('pointerup', endDrag);
    pill.addEventListener('pointercancel', endDrag);

    pill.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        if (state.minimized) {
          setMinimized(false);
        } else {
          state.open = !state.open;
          syncUI();
        }
      }
    });

    btnMinimize.addEventListener('click', (e) => {
      e.stopPropagation();
      setMinimized(true);
    });
    btnMinimizePop.addEventListener('click', (e) => {
      e.stopPropagation();
      setMinimized(true);
    });
    btnFocus.addEventListener('click', (e) => {
      e.stopPropagation();
      const tabBtn = findUpdaterTab();
      if (tabBtn) tabBtn.click();
      state.open = false;
      syncUI();
    });

    const onDocDown = (e) => {
      if (!state.open) return;
      if (e.composedPath && e.composedPath().includes(host)) return;
      state.open = false;
      syncUI();
    };
    const onKeyDown = (e) => {
      if (e.key === 'Escape' && state.open) {
        state.open = false;
        syncUI();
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

    syncUI();
    host.__state = state;
    return { mounted: true, fingerprint: payload.fingerprint, minimized: state.minimized, dark };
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
