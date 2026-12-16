// The hosted package's launcher (docs/lms-integration.md, "Hosted package").
//
// A hosted package is a connected package whose launch page first tries the
// platform's own player: it asks the receiver for a one-time launch code with
// the package key, opens `<hosted>/embed/<module>?launch=<code>` in the frame,
// and writes what that player reports to the LMS. If the platform cannot be
// reached, refuses the key, or does not say `ready` in time, the same frame
// loads the bundled player instead, exactly as a connected package would.
//
// Two rules hold the design together:
//   1. One reporter per launch. Either the hosted player's events reach the
//      LMS (through this page), or the bundled player talks to the LMS
//      itself. Never both: once the back-up starts, hosted messages are
//      ignored, and once the hosted player is `ready` there is no switch back.
//   2. The LMS is initialized once, here, because the learner's id is needed
//      before either player starts. The bundled player finds `API` on this
//      page first (it walks up from its own frame), and that object answers
//      LMSInitialize with "true" without calling the LMS a second time.
//
// The key in a package is readable by every learner (record-receiver.md
// section 7.5), so the launch code names the learner by the LMS's id only.
// The receiver decides what such a session may do.
//
// The top of this file has no DOM in it, so `node --test` can hold it to the
// rules. `startHostedPackage` at the bottom is the thin wiring to a page.

import { discoverReceiver, learnerFromScorm, readPackageConfig } from './machine-session.js';
import { bridgeEmbedEvent, isEmbedMessage } from './hosted-bridge.js';

export const LAUNCH_ACTION = 'embed_launch';
/** How long the receiver has to hand over a launch code. */
export const LAUNCH_REQUEST_TIMEOUT_MS = 10_000;
/** How long the hosted player has to say `ready` once its page is asked for. */
export const HOSTED_READY_TIMEOUT_MS = 20_000;

const str = (v) => (typeof v === 'string' && v.trim() !== '' ? v.trim() : null);

/** The launch-code request: the package key, the LMS's learner id, the module, and the page the player will sit in. */
export function buildLaunchCodeRequest({ key, learner, moduleId, origin }) {
  if (!str(key)) throw new Error('The package has no key.');
  if (!str(learner?.externalId)) throw new Error('The learner has no id.');
  if (!str(moduleId)) throw new Error('The package names no module id.');
  if (!str(origin)) throw new Error('The launch page has no origin.');
  const who = { externalId: learner.externalId };
  if (str(learner.name)) who.name = learner.name;
  return {
    headers: { 'x-api-key': key, 'Content-Type': 'application/json' },
    body: { action: LAUNCH_ACTION, version: 0, learner: who, moduleId, origin },
  };
}

/** The address of the hosted player for one launch, or null when the receiver's answer cannot be used. */
export function hostedFrameUrl(hosted, body) {
  const b = body && typeof body === 'object' ? body : {};
  const path = str(b.embed_path);
  if (b.success !== true || !path || !path.startsWith('/embed/')) return null;
  let url;
  try {
    url = new URL(path, hosted);
  } catch {
    return null;
  }
  // The path must stay on the hosted origin: a receiver cannot send the frame elsewhere.
  if (url.origin !== hosted) return null;
  return url.href;
}

/**
 * What the bundled player sees as the LMS when it runs as the back-up: the
 * real API, already initialized by this page. LMSInitialize answers "true"
 * without reaching the LMS again; everything else passes straight through.
 */
export function initializedApi(api) {
  const facade = {};
  for (const name of ['LMSFinish', 'LMSGetValue', 'LMSSetValue', 'LMSCommit', 'LMSGetLastError', 'LMSGetErrorString', 'LMSGetDiagnostic']) {
    facade[name] = (...args) => (typeof api[name] === 'function' ? api[name](...args) : '');
  }
  facade.LMSInitialize = () => 'true';
  return facade;
}

/**
 * One launch. Resolves `{ path: 'hosted' | 'bundled', reason }`.
 *
 * @param {object} o
 * @param {object} o.scorm            a session from scorm.js, already initialized (or null with no LMS)
 * @param {object|null} o.config      the parsed ronu-package.json
 * @param {string} o.pageOrigin       this page's origin (what the receiver must have registered)
 * @param {(url: string) => void} o.showHosted    point the frame at the hosted player
 * @param {() => void} o.showBundled             point the frame at the bundled player
 * @param {(fn: (event: {origin: string, data: unknown}) => void) => void} o.onMessage  subscribe to window messages
 * @param {typeof fetch} [o.fetch]
 * @param {(fn: () => void, ms: number) => unknown} [o.setTimer]
 * @param {(id: unknown) => void} [o.clearTimer]
 * @param {(msg: string) => void} [o.warn]
 */
export function createHostedLauncher({
  scorm,
  config,
  pageOrigin,
  showHosted,
  showBundled,
  onMessage,
  fetch = globalThis.fetch,
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (id) => clearTimeout(id),
  requestTimeoutMs = LAUNCH_REQUEST_TIMEOUT_MS,
  readyTimeoutMs = HOSTED_READY_TIMEOUT_MS,
  warn = () => {},
}) {
  // none: nothing decided. waiting: the hosted page was asked for. hosted / bundled: decided, for good.
  const state = { reporter: 'none', reason: null, hosted: str(config?.hosted) };
  let settle = null;
  let readyTimer = null;

  function decide(path, reason) {
    if (state.reporter === 'hosted' || state.reporter === 'bundled') return;
    if (readyTimer !== null) clearTimer(readyTimer);
    readyTimer = null;
    state.reporter = path;
    state.reason = reason;
    if (path === 'bundled') {
      if (reason) warn(`Playing the copy in this package: ${reason}`);
      showBundled();
    }
    if (settle) settle({ path, reason });
  }

  onMessage((event) => {
    // Only the hosted player's own origin is listened to, and only while it may still report.
    if (!state.hosted || event?.origin !== state.hosted) return;
    if (!isEmbedMessage(event.data)) return;
    if (state.reporter === 'bundled' || state.reporter === 'none') return;
    const name = event.data.event;
    if (state.reporter === 'waiting') {
      if (name === 'ready') decide('hosted', null);
      else if (name === 'error') decide('bundled', str(event.data.message) ?? 'the hosted player could not start');
      return;
    }
    bridgeEmbedEvent(scorm, event.data);
  });

  async function requestLaunch() {
    const discovery = await discoverReceiver(config.receiver, { fetch });
    const learner = learnerFromScorm(scorm ? { studentId: scorm.studentId, studentName: scorm.studentName } : null);
    const req = buildLaunchCodeRequest({ key: config.key, learner, moduleId: config.moduleId, origin: pageOrigin });
    const res = await fetch(discovery.session, { method: 'POST', headers: req.headers, body: JSON.stringify(req.body) });
    let body = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    }
    const url = res.ok ? hostedFrameUrl(state.hosted, body) : null;
    if (!url) throw new Error(str(body?.error) ?? `the platform answered ${res.status} without a launch code`);
    return url;
  }

  return {
    get reporter() {
      return state.reporter;
    },
    get reason() {
      return state.reason;
    },
    run() {
      return new Promise((resolve) => {
        settle = resolve;
        if (!state.hosted || !str(config?.key) || !str(config?.receiver)) {
          decide('bundled', null); // not a hosted package: nothing to try
          return;
        }
        let late = false;
        const requestTimer = setTimer(() => {
          late = true;
          decide('bundled', `the platform did not answer in ${Math.round(requestTimeoutMs / 1000)} seconds`);
        }, requestTimeoutMs);
        requestLaunch().then(
          (url) => {
            clearTimer(requestTimer);
            if (late || state.reporter !== 'none') return; // the back-up is already playing: the code is left unused
            state.reporter = 'waiting';
            readyTimer = setTimer(() => decide('bundled', `the hosted player did not start in ${Math.round(readyTimeoutMs / 1000)} seconds`), readyTimeoutMs);
            showHosted(url);
          },
          (e) => {
            clearTimer(requestTimer);
            decide('bundled', e?.message ?? String(e));
          }
        );
      });
    },
  };
}

/**
 * The page wiring (launch.html calls this). Finds the LMS, initializes it
 * once, reads the package file, and lets the launcher choose. `scormModule`
 * is passed in so this file stays importable where there is no window.
 */
export async function startHostedPackage({ win, frame, bundledSrc, scormModule }) {
  const api = scormModule.findApi(win);
  const session = api ? scormModule.createScormSession(api, { warn: (m) => console.warn(m) }) : null;
  if (session) session.initialize();
  // The bundled player, one frame down, finds this before the LMS's own API.
  if (api && session?.initialized) win.API = initializedApi(api);

  let config = null;
  try {
    config = await readPackageConfig(new URL('.', win.location.href).href);
  } catch (e) {
    console.warn(e?.message ?? e);
  }

  const launcher = createHostedLauncher({
    scorm: session,
    config,
    pageOrigin: win.location.origin,
    showHosted: (url) => {
      frame.src = url;
    },
    showBundled: () => {
      frame.src = bundledSrc;
    },
    onMessage: (fn) => win.addEventListener('message', fn),
    warn: (m) => console.warn(m),
  });

  // While the hosted player reports through this page, leaving is this page's to tell the LMS.
  const leave = () => {
    if (launcher.reporter === 'hosted' && session?.initialized && !session.finished) session.abandon();
  };
  win.addEventListener('pagehide', leave);
  win.addEventListener('beforeunload', leave);

  return launcher.run();
}
