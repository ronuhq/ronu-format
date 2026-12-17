// The hosted package's launcher and its SCORM bridge: which player a launch
// ends up in, that only one of them ever reports to the LMS, and what the
// hosted player's events write.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createScormSession } from '../scorm.js';
import { buildLaunchCodeRequest, createHostedLauncher, hostedFrameUrl, initializedApi } from '../hosted-launch.js';
import { bridgeEmbedEvent, isEmbedMessage } from '../hosted-bridge.js';

const HOSTED = 'https://ronunest.example';
const RECEIVER = 'https://ronunest.example';
const LMS = 'https://lms.example';
const CONFIG = { version: 0, receiver: RECEIVER, key: 'rnp_packagekey1234', moduleId: 'm-1', name: 'ronu player', hosted: HOSTED };
const DISCOVERY = { name: 'RonuNest', supabaseUrl: 'https://db.example', anonKey: 'anon', records: '/records', conversation: '/conversation', session: 'https://api.example/creator-api' };

function fakeApi(cmi = {}) {
  const values = { 'cmi.core.student_id': 'learner-001', 'cmi.core.student_name': 'Okafor, Dami', 'cmi.core.lesson_status': 'not attempted', 'cmi.suspend_data': '', 'cmi.core.lesson_location': '', ...cmi };
  const log = [];
  let initialised = false;
  return {
    values, log,
    LMSInitialize() { log.push('LMSInitialize'); if (initialised) return 'false'; initialised = true; return 'true'; },
    LMSFinish() { log.push('LMSFinish'); return 'true'; },
    LMSGetValue(el) { return values[el] ?? ''; },
    LMSSetValue(el, v) { log.push(`set ${el}=${v}`); values[el] = v; return 'true'; },
    LMSCommit() { log.push('LMSCommit'); return 'true'; },
    LMSGetLastError() { return '0'; },
    LMSGetErrorString() { return ''; },
    LMSGetDiagnostic() { return ''; },
  };
}

const message = (event, payload = {}) => ({ origin: HOSTED, data: { type: 'ronunest-embed', version: 1, event, moduleId: 'm-1', ...payload } });

/** A launcher on a fake page: a fake LMS, scripted answers from the platform, hand-run timers. */
function harness({ launchAnswer = { status: 200, body: { success: true, embed_path: '/embed/m-1?origin=https%3A%2F%2Flms.example&launch=CODE1234567890abcdef' } }, discoveryFails = false, neverAnswers = false, config = CONFIG } = {}) {
  const api = fakeApi();
  const scorm = createScormSession(api, { commitInterval: 0 });
  scorm.initialize();
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init });
    if (String(url).endsWith('/.well-known/ronu-receiver.json')) {
      if (discoveryFails) throw new Error('offline');
      return { ok: true, status: 200, json: async () => DISCOVERY };
    }
    if (neverAnswers) return new Promise(() => {});
    return { ok: launchAnswer.status === 200, status: launchAnswer.status, json: async () => launchAnswer.body };
  };
  const timers = [];
  const frame = [];
  let listener = null;
  const launcher = createHostedLauncher({
    scorm, config, pageOrigin: LMS, fetch,
    showHosted: (url) => frame.push(['hosted', url]),
    showBundled: () => frame.push(['bundled']),
    onMessage: (fn) => { listener = fn; },
    setTimer: (fn, ms) => { const t = { fn, ms, cleared: false }; timers.push(t); return t; },
    clearTimer: (t) => { t.cleared = true; },
  });
  const fire = (ms) => timers.filter((t) => t.ms === ms && !t.cleared).forEach((t) => t.fn());
  const tick = () => new Promise((r) => setImmediate(r));
  return { api, scorm, calls, frame, launcher, send: (e) => listener(e), fire, tick };
}

test('the launch-code request names the learner by the LMS id only, and the page it will sit in', () => {
  const req = buildLaunchCodeRequest({ key: 'rnp_k', learner: { externalId: 'learner-001', name: 'Dami', email: 'dami@example.com' }, moduleId: 'm-1', origin: LMS });
  assert.deepEqual(req.headers, { 'x-api-key': 'rnp_k', 'Content-Type': 'application/json' });
  assert.deepEqual(req.body, { action: 'embed_launch', version: 0, learner: { externalId: 'learner-001', name: 'Dami' }, moduleId: 'm-1', origin: LMS }, 'no email: a package key may not choose who is signed in');
  assert.throws(() => buildLaunchCodeRequest({ key: '', learner: { externalId: 'x' }, moduleId: 'm', origin: LMS }), /no key/);
});

test('hostedFrameUrl: only an /embed/ path on the hosted origin is opened', () => {
  assert.equal(hostedFrameUrl(HOSTED, { success: true, embed_path: '/embed/m-1?launch=abc' }), `${HOSTED}/embed/m-1?launch=abc`);
  assert.equal(hostedFrameUrl(HOSTED, { success: false, embed_path: '/embed/m-1' }), null);
  assert.equal(hostedFrameUrl(HOSTED, { success: true, embed_path: 'https://evil.example/embed/m-1' }), null, 'a receiver cannot send the frame elsewhere');
  assert.equal(hostedFrameUrl(HOSTED, { success: true, embed_path: '//evil.example/embed/m-1' }), null);
  assert.equal(hostedFrameUrl(HOSTED, null), null);
});

test('hosted path: the platform hands over a code, the hosted player says ready, and its events reach the LMS', async () => {
  const h = harness();
  const done = h.launcher.run();
  await h.tick();
  await h.tick();
  assert.deepEqual(h.frame, [['hosted', `${HOSTED}/embed/m-1?origin=https%3A%2F%2Flms.example&launch=CODE1234567890abcdef`]]);
  const post = h.calls.find((c) => c.init?.method === 'POST');
  assert.equal(post.url, DISCOVERY.session);
  assert.equal(JSON.parse(post.init.body).learner.externalId, 'learner-001', 'the LMS\'s own id for the learner');
  h.send(message('ready'));
  assert.deepEqual(await done, { path: 'hosted', reason: null });
  h.send(message('progress', { nodeIndex: 2, nodeCount: 5 }));
  assert.equal(h.api.values['cmi.core.lesson_location'], '2');
  h.send(message('completed', { passed: true, score: 87 }));
  assert.equal(h.api.values['cmi.core.lesson_status'], 'passed');
  assert.equal(h.api.values['cmi.core.score.raw'], '87');
  assert.equal(h.api.log.filter((l) => l === 'LMSFinish').length, 1);
  assert.deepEqual(h.frame.map((f) => f[0]), ['hosted'], 'the bundled player never loaded');
});

test('back-up path: the platform cannot be reached, so the bundled player plays', async () => {
  const h = harness({ discoveryFails: true });
  const out = await h.launcher.run();
  assert.equal(out.path, 'bundled');
  assert.deepEqual(h.frame, [['bundled']]);
});

test('back-up path: the key is refused (revoked), so the bundled player plays', async () => {
  const h = harness({ launchAnswer: { status: 401, body: { success: false, error: 'Invalid or revoked API key.', errorCode: 'unauthorized' } } });
  const out = await h.launcher.run();
  assert.deepEqual(out, { path: 'bundled', reason: 'Invalid or revoked API key.' });
  assert.deepEqual(h.frame, [['bundled']]);
});

test('back-up path: the platform does not answer in time', async () => {
  const h = harness({ neverAnswers: true });
  const done = h.launcher.run();
  await h.tick();
  await h.tick();
  h.fire(10_000);
  assert.equal((await done).path, 'bundled');
  assert.deepEqual(h.frame, [['bundled']]);
});

test('back-up path: the hosted page was asked for but never said ready', async () => {
  const h = harness();
  const done = h.launcher.run();
  await h.tick();
  await h.tick();
  h.fire(20_000);
  assert.equal((await done).path, 'bundled');
  assert.deepEqual(h.frame.map((f) => f[0]), ['hosted', 'bundled']);
});

test('back-up path: the hosted player reports its launch code was refused', async () => {
  const h = harness();
  const done = h.launcher.run();
  await h.tick();
  await h.tick();
  h.send(message('error', { code: 'launch_invalid', message: 'This launch code is invalid, has expired or was already used.' }));
  assert.equal((await done).path, 'bundled');
});

// GUARDS the one-reporter rule: a learner must never be marked twice. Once
// the back-up has started, a hosted player that wakes up late is ignored.
test('only one reporter: hosted events after the back-up started write nothing to the LMS', async () => {
  const h = harness();
  const done = h.launcher.run();
  await h.tick();
  await h.tick();
  h.fire(20_000);
  await done;
  const before = h.api.log.length;
  h.send(message('ready'));
  h.send(message('completed', { passed: true, score: 100 }));
  assert.equal(h.api.log.length, before, 'nothing written');
  assert.equal(h.launcher.reporter, 'bundled');
  assert.notEqual(h.api.values['cmi.core.lesson_status'], 'passed');
});

test('only the hosted player\'s own origin is listened to', async () => {
  const h = harness();
  const done = h.launcher.run();
  await h.tick();
  await h.tick();
  h.send({ origin: 'https://evil.example', data: { type: 'ronunest-embed', version: 1, event: 'ready' } });
  assert.equal(h.launcher.reporter, 'waiting', 'a ready from elsewhere does not count');
  h.send(message('ready'));
  await done;
  h.send({ origin: 'https://evil.example', data: { type: 'ronunest-embed', version: 1, event: 'completed', passed: true, score: 100 } });
  assert.notEqual(h.api.values['cmi.core.lesson_status'], 'passed', 'a pass cannot be forged from another page');
});

test('a package with no hosted address goes straight to the bundled player and asks the platform nothing', async () => {
  const { hosted: _hosted, ...connectedOnly } = CONFIG;
  const h = harness({ config: connectedOnly });
  assert.equal((await h.launcher.run()).path, 'bundled');
  assert.equal(h.calls.length, 0);
});

test('initializedApi: the bundled back-up finds the LMS already initialized, once', () => {
  const api = fakeApi();
  const session = createScormSession(api);
  session.initialize();
  const facade = initializedApi(api);
  assert.equal(facade.LMSInitialize(''), 'true');
  assert.equal(api.log.filter((l) => l === 'LMSInitialize').length, 1, 'the LMS was not initialized a second time');
  const second = createScormSession(facade);
  assert.equal(second.initialize().studentId, 'learner-001', 'the bundled player reads the learner through it');
  second.finish({ passed: false, score: 40 });
  assert.equal(api.values['cmi.core.lesson_status'], 'failed');
  assert.equal(api.log.filter((l) => l === 'LMSFinish').length, 1);
});

test('bridge: only well-formed events write, and nothing after the outcome', () => {
  assert.equal(isEmbedMessage({ type: 'ronunest-embed', version: 1, event: 'ready' }), true);
  assert.equal(isEmbedMessage({ type: 'other', version: 1, event: 'ready' }), false);
  assert.equal(isEmbedMessage({ type: 'ronunest-embed', version: 2, event: 'ready' }), false);
  const api = fakeApi();
  const session = createScormSession(api, { commitInterval: 0 });
  session.initialize();
  const m = (event, p = {}) => ({ type: 'ronunest-embed', version: 1, event, ...p });
  assert.equal(bridgeEmbedEvent(session, m('started')), null);
  assert.equal(bridgeEmbedEvent(session, m('progress', { nodeIndex: 'x' })), null);
  assert.equal(bridgeEmbedEvent(session, m('progress', { nodeIndex: 3 })), 'progress');
  assert.equal(bridgeEmbedEvent(session, m('completed', { passed: null, score: null })), 'finished');
  assert.equal(api.values['cmi.core.lesson_status'], 'completed', 'no verdict: completed, never a made-up pass');
  assert.equal(api.values['cmi.core.score.raw'] ?? '', '', 'no score made up');
  assert.equal(bridgeEmbedEvent(session, m('completed', { passed: true, score: 100 })), null, 'the outcome is written once');
  assert.equal(bridgeEmbedEvent(null, m('progress', { nodeIndex: 1 })), null, 'no LMS, nothing to write');
});
