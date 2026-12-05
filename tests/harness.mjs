// Loads the real dashboard (index.html + app.js + backfill.js + data-safety.js) into jsdom
// with an in-memory IndexedDB, the same way the Android WebView does.
// Run every test in the driver's time zone, so dates behave the same on any machine (the build server is UTC).
process.env.TZ = 'America/Los_Angeles';
import { JSDOM, VirtualConsole } from 'jsdom';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ASSETS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../app/src/main/assets');
const read = f => readFileSync(path.join(ASSETS, f), 'utf8');

// Every booted app, so a failed test can't leave a window running and stall the test run.
const openApps = new Set();
export function closeAll() { for (const a of openApps) { try { a.close(); } catch (_) {} } openApps.clear(); }

export const sleep = ms => new Promise(r => setTimeout(r, ms));

export async function waitFor(fn, label = 'condition', timeout = 3000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    try { if (await fn()) return; } catch (_) {}
    await sleep(10);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

/**
 * @param {object} opts
 * @param {string} [opts.now] ISO date-time to pretend "now" is (e.g. '2027-01-15T10:00:00')
 * @param {IDBFactory} [opts.idb] reuse a database between boots (simulates reopening the app)
 * @param {boolean} [opts.android=true] provide the Android bridges
 */
export async function boot({ now, idb = new IDBFactory(), android = true } = {}) {
  const errors = [];
  const vc = new VirtualConsole();
  vc.on('jsdomError', e => { if (!/Not implemented/.test(String(e.message))) errors.push(e); });
  vc.on('error', (...a) => errors.push(new Error(a.join(' '))));

  const html = read('index.html').replace(/<script src="[^"]+"><\/script>/g, '');
  const dom = new JSDOM(html, {
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    url: 'https://appassets.androidplatform.net/assets/index.html',
    virtualConsole: vc,
  });
  const w = dom.window;
  w.indexedDB = idb;
  w.IDBKeyRange = IDBKeyRange;
  w.structuredClone = structuredClone;
  // The Android WebView has these; jsdom doesn't.
  if (!w.TextDecoder) w.TextDecoder = TextDecoder;
  if (!w.DecompressionStream) w.DecompressionStream = DecompressionStream;
  // Android WebView (Chromium) has Blob.text(); jsdom doesn't.
  if (!w.Blob.prototype.text) {
    w.Blob.prototype.text = function () {
      return new Promise((ok, no) => { const fr = new w.FileReader(); fr.onload = () => ok(fr.result); fr.onerror = () => no(fr.error); fr.readAsText(this); });
    };
  }

  if (now) {
    const fixed = new w.Date(now).getTime();
    const RealDate = w.Date;
    class FakeDate extends RealDate {
      constructor(...args) { if (args.length === 0) super(fixed); else super(...args); }
      static now() { return fixed; }
    }
    w.Date = FakeDate;
  }

  const calls = { saveBackup: [], saveText: [], checkNow: 0, confirms: [] };
  w.confirm = msg => { calls.confirms.push(msg); return w.__confirmAnswer ?? true; };
  if (android) {
    w.AndroidBackup = { saveBackup: json => calls.saveBackup.push(json) };
    w.AndroidFiles = { saveText: (...a) => calls.saveText.push(a) };
    w.AndroidUpdates = { versionName: () => '1.7.42', checkNow: () => { calls.checkNow++; } };
  }

  const run = file => {
    const s = w.document.createElement('script');
    s.textContent = read(file);
    w.document.body.appendChild(s);
  };
  run('app.js');
  run('backfill.js');
  run('uber-import.js');
  const $ = id => w.document.getElementById(id);
  await waitFor(() => $('historyList').innerHTML.length > 0, 'dashboard init');
  // MainActivity injects data-safety.js after the page finishes loading.
  run('data-safety.js');
  await waitFor(() => $('dataSafety'), 'data tab');

  const click = async id => { $(id).click(); await sleep(40); };
  const set = (id, value) => { const el = $(id); el.value = value; el.dispatchEvent(new w.Event('input')); el.dispatchEvent(new w.Event('change')); };
  const setFile = (id, name, text, type = 'text/plain') => {
    const file = new w.File([text], name, { type });
    Object.defineProperty($(id), 'files', { value: [file], configurable: true });
  };
  const evalApp = code => w.eval(code);
  const tab = view => w.document.querySelector(`.tab[data-view="${view}"]`);

  const app = { dom, w, $, click, set, setFile, evalApp, tab, calls, errors, idb, close: () => { openApps.delete(app); w.close(); } };
  openApps.add(app);
  return app;
}
