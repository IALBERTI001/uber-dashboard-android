// Uber data import — BETA. Built before the real Uber export was in hand; the column guesses below
// are adjusted once a real file has been checked with the inspector.
//
// Uber's "Download your data" export arrives as a .zip of CSV files. The exact files and columns
// vary by account type (rides vs. Eats couriers) and change over time, so this module:
//   1. reads the .zip (or a single .csv) entirely on the phone,
//   2. lists every file and its columns (the "inspector"), so the real format can be checked,
//   3. guesses which columns hold the date, earnings, trip id, status and distance,
//   4. groups rows into driving days and shows a preview before anything is saved,
//   5. saves the days with recordOrigin 'uber_import', never touching odometer, times, purpose or notes.
//
(() => {
  // ---------- zip reading (stored or deflate; uses the browser's DecompressionStream) ----------
  const u16 = (b, o) => b[o] | (b[o + 1] << 8);
  const u32 = (b, o) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;

  async function inflateRaw(bytes) {
    const ds = new DecompressionStream('deflate-raw');
    const writer = ds.writable.getWriter();
    writer.write(bytes); writer.close();
    const reader = ds.readable.getReader(), chunks = [];
    let total = 0;
    for (;;) { const { done, value } = await reader.read(); if (done) break; chunks.push(value); total += value.length; }
    const out = new Uint8Array(total); let o = 0;
    for (const c of chunks) { out.set(c, o); o += c.length; }
    return out;
  }

  /** Returns [{name, text}] for every .csv / .json / .txt file in the zip. */
  async function readZip(buffer) {
    const b = new Uint8Array(buffer);
    let eocd = -1;
    for (let i = b.length - 22; i >= Math.max(0, b.length - 65557); i--) if (u32(b, i) === 0x06054b50) { eocd = i; break; }
    if (eocd < 0) throw new Error('This is not a zip file.');
    const count = u16(b, eocd + 10);
    let p = u32(b, eocd + 16);
    const files = [], dec = new TextDecoder('utf-8');
    for (let n = 0; n < count; n++) {
      if (u32(b, p) !== 0x02014b50) throw new Error('The zip file looks damaged.');
      const method = u16(b, p + 10), compSize = u32(b, p + 20), nameLen = u16(b, p + 28), extraLen = u16(b, p + 30), commentLen = u16(b, p + 32), local = u32(b, p + 42);
      const name = dec.decode(b.subarray(p + 46, p + 46 + nameLen));
      p += 46 + nameLen + extraLen + commentLen;
      if (name.endsWith('/') || !/\.(csv|json|txt)$/i.test(name)) continue;
      const start = local + 30 + u16(b, local + 26) + u16(b, local + 28);
      const raw = b.subarray(start, start + compSize);
      let data;
      if (method === 0) data = raw;
      else if (method === 8) data = await inflateRaw(raw);
      else continue; // other compression types are not used by normal zip tools
      files.push({ name, text: dec.decode(data) });
    }
    return files;
  }

  // ---------- CSV ----------
  function parseCsv(text) {
    text = String(text || '').replace(/^﻿/, '');
    const rows = []; let row = [], cell = '', q = false;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (q) {
        if (c === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; }
        else cell += c;
      } else if (c === '"') q = true;
      else if (c === ',') { row.push(cell); cell = ''; }
      else if (c === '\n' || c === '\r') { if (c === '\r' && text[i + 1] === '\n') i++; row.push(cell); rows.push(row); row = []; cell = ''; }
      else cell += c;
    }
    if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
    return rows.filter(r => r.some(x => String(x).trim() !== ''));
  }

  function table(file) {
    const rows = parseCsv(file.text);
    const headers = (rows[0] || []).map(h => h.trim());
    return { name: file.name, headers, rows: rows.slice(1).map(r => Object.fromEntries(headers.map((h, i) => [h, (r[i] ?? '').trim()]))) };
  }

  // ---------- column guessing (adjust these once the real export is in hand) ----------
  const CANDIDATES = {
    date: [/^(local_)?(request|begin|start|trip|order|delivery|dropoff|completed|payment)?_?(time|timestamp|date|datetime)(_local|_utc)?$/i, /date|time/i],
    earnings: [/^(total_)?(earnings?|payout|net_payout|driver_payout|total_pay|amount|fare_amount|your_earnings)$/i, /earn|payout|pay|amount|fare|total/i],
    tip: [/^tips?$|tip_amount/i],
    tripId: [/^(trip|order|delivery|job)_?(uuid|id)$|^uuid$/i, /uuid|trip_?id|order_?id/i],
    status: [/^(trip_|order_)?status$/i],
    distance: [/distance|miles|mileage/i],
  };
  // Compare names as lower_snake_case so "Order Status", "order_status" and "OrderStatus" all match.
  const norm = h => String(h).trim().replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
  function pick(headers, key) {
    for (const re of CANDIDATES[key]) { const h = headers.find(x => re.test(norm(x))); if (h) return h; }
    return null;
  }
  function mapColumns(headers) {
    const m = {}; for (const k of Object.keys(CANDIDATES)) m[k] = pick(headers, k);
    if (m.tip && m.tip === m.earnings) m.tip = null;
    return m;
  }

  // ---------- values ----------
  function money(v) { const n = Number(String(v || '').replace(/[^0-9.\-]/g, '')); return Number.isFinite(n) ? n : 0; }
  function localDate(v) {
    v = String(v || '').trim(); if (!v) return null;
    let m = v.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (m) return v; // a plain date is already a local day (parsing it would shift it to UTC)
    m = v.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
    if (m) return `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`;
    // "2026-11-30 18:22:01 +0000 UTC" or ISO; convert to the phone's local day.
    const iso = v.replace(/ UTC$/, '').replace(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}(:\d{2})?)/, '$1T$2').replace(/ ?([+-]\d{2})(\d{2})$/, '$1:$2');
    const d = new Date(iso);
    if (!isNaN(d)) return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    m = v.match(/^(\d{4})-(\d{2})-(\d{2})/);
    return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
  }
  const CANCELLED = /cancel|unfulfilled|fail|rejected|expired/i;

  /** Every file with its columns and the guessed mapping — shown to the user before importing. */
  function inspect(files) {
    return files.filter(f => /\.csv$/i.test(f.name)).map(f => { const t = table(f); return { name: f.name, rowCount: t.rows.length, headers: t.headers, mapping: mapColumns(t.headers) }; });
  }

  /**
   * Groups the export into days: {date: {trips, earnings, uberMiles}}.
   * Trips come from the best trip/order file; earnings from the best earnings/payment file
   * (or the same file when there is only one), so nothing is counted twice.
   */
  function buildDays(files) {
    const tables = files.filter(f => /\.csv$/i.test(f.name)).map(f => { const t = table(f); return { ...t, map: mapColumns(t.headers) }; }).filter(t => t.map.date && t.rows.length);
    const score = (t, re, need) => (re.test(t.name) ? 10 : 0) + (t.map[need] ? 5 : 0) + Math.min(t.rows.length, 4) / 4;
    const tripFile = tables.filter(t => t.map.tripId || /trip|order|deliver/i.test(t.name)).sort((a, b) => score(b, /trip|order|deliver/i, 'tripId') - score(a, /trip|order|deliver/i, 'tripId'))[0] || null;
    const payFile = tables.filter(t => t.map.earnings).sort((a, b) => score(b, /earn|pay|statement/i, 'earnings') - score(a, /earn|pay|statement/i, 'earnings'))[0] || null;
    const days = new Map(), day = d => { if (!days.has(d)) days.set(d, { date: d, trips: 0, earnings: 0, uberMiles: 0 }); return days.get(d); };
    if (tripFile) {
      const seen = new Set();
      for (const r of tripFile.rows) {
        const d = localDate(r[tripFile.map.date]); if (!d) continue;
        if (tripFile.map.status && CANCELLED.test(r[tripFile.map.status])) continue;
        const id = tripFile.map.tripId ? r[tripFile.map.tripId] : null;
        if (id) { if (seen.has(id)) continue; seen.add(id); }
        const x = day(d); x.trips++;
        if (tripFile.map.distance) { let mi = money(r[tripFile.map.distance]); if (/km|kilomet/i.test(tripFile.map.distance)) mi *= 0.621371; x.uberMiles += mi; }
      }
    }
    if (payFile) {
      for (const r of payFile.rows) {
        const d = localDate(r[payFile.map.date]); if (!d) continue;
        if (payFile.map.status && CANCELLED.test(r[payFile.map.status]) && !money(r[payFile.map.earnings])) continue;
        const x = day(d); x.earnings += money(r[payFile.map.earnings]) + (payFile.map.tip ? money(r[payFile.map.tip]) : 0);
      }
    }
    const list = [...days.values()].map(x => ({ ...x, earnings: Math.round(x.earnings * 100) / 100, uberMiles: Math.round(x.uberMiles * 10) / 10 })).sort((a, b) => a.date.localeCompare(b.date));
    return { days: list, tripFile: tripFile?.name || null, payFile: payFile?.name || null };
  }

  /** Marks each day new / already saved, so the preview shows what will change. */
  function plan(days, existing) {
    const have = new Map(existing.map(r => [r.date, r]));
    return days.map(d => ({ ...d, status: have.has(d.date) ? 'exists' : 'new', existing: have.get(d.date) || null }));
  }

  /**
   * mode 'fill'   — only adds days that aren't saved yet (default, safest)
   * mode 'update' — also updates trips and earnings on saved days; odometer, times, purpose and notes are kept.
   */
  async function apply(planned, mode, putDay) {
    let added = 0, updated = 0, skipped = 0;
    for (const p of planned) {
      if (p.status === 'exists' && mode !== 'update') { skipped++; continue; }
      const base = p.existing || { date: p.date, goalType: 'trips', goalTarget: 0, startMiles: 0, endMiles: 0, startTime: '', endTime: '', purpose: 'Rideshare passenger service', destination: 'Local rideshare service area', notes: '' };
      await putDay({ ...base, trips: p.trips || base.trips || 0, earnings: p.earnings || base.earnings || 0, uberMiles: p.uberMiles || base.uberMiles || 0,
        recordOrigin: base.recordOrigin && p.existing ? base.recordOrigin : 'uber_import', uberImportedAt: new Date().toISOString() });
      p.existing ? updated++ : added++;
    }
    return { added, updated, skipped };
  }

  window.UberImport = { readZip, parseCsv, inspect, mapColumns, buildDays, plan, apply, localDate };

  // ---------- UI (Backfill tab) ----------
  function readFile(file) { return new Promise((ok, no) => { const fr = new FileReader(); fr.onload = () => ok(fr.result); fr.onerror = () => no(fr.error); fr.readAsArrayBuffer(file); }); }
  const el = (tag, attrs = {}, text) => { const e = document.createElement(tag); for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v); if (text != null) e.textContent = text; return e; };
  let lastPlan = null;

  function mountUi() {
    const host = document.getElementById('backfill');
    if (!host || document.getElementById('uberImportCard')) return;
    const card = el('div', { class: 'card s12', id: 'uberImportCard', style: 'margin-top:16px;border-color:#9b63ff' });
    card.innerHTML = `
      <div class="panel-head"><div><div class="eyebrow" style="color:#b993ff">Beta</div><h2 class="section-title">Import from Uber</h2>
      <div class="section-copy">Pick the .zip from Uber's "Download your data" (or one CSV from it). Nothing is saved until you check the preview and tap Import.</div></div><div class="panel-icon">U</div></div>
      <label>Uber data file<input id="uberImportFile" type="file" accept=".zip,.csv,application/zip,text/csv"></label>
      <div class="actions" style="margin-top:12px"><button id="uberImportRead" class="btn primary">READ FILE</button><select id="uberImportMode" aria-label="Import mode"><option value="fill">Only add missing days</option><option value="update">Also update trips &amp; earnings</option></select></div>
      <div id="uberImportMsg" class="sub" style="margin-top:9px"></div>
      <div id="uberImportPreview"></div>
      <details style="margin-top:12px"><summary><span class="section-copy">Files and columns found (inspector)</span></summary><div id="uberImportInspect"></div></details>
      <button id="uberImportApply" class="btn primary" style="width:100%;margin-top:12px" hidden>IMPORT</button>`;
    host.appendChild(card);
    document.getElementById('uberImportRead').onclick = readSelected;
    document.getElementById('uberImportApply').onclick = applySelected;
  }

  async function readSelected() {
    const msg = document.getElementById('uberImportMsg'), file = document.getElementById('uberImportFile').files?.[0];
    const prev = document.getElementById('uberImportPreview'), ins = document.getElementById('uberImportInspect'), btn = document.getElementById('uberImportApply');
    prev.replaceChildren(); ins.replaceChildren(); btn.hidden = true; lastPlan = null;
    if (!file) { msg.textContent = 'Choose the Uber data file first.'; return; }
    try {
      const buf = await readFile(file);
      const files = /\.zip$/i.test(file.name) || new Uint8Array(buf.slice(0, 2))[0] === 0x50 ? await readZip(buf) : [{ name: file.name, text: new TextDecoder().decode(buf) }];
      for (const f of inspect(files)) {
        const box = el('div', { class: 'expense-row', style: 'display:block' });
        box.append(el('b', {}, `${f.name} · ${f.rowCount} rows`));
        const m = Object.entries(f.mapping).filter(([, v]) => v).map(([k, v]) => `${k} → ${v}`).join(' · ') || 'no columns recognized';
        box.append(el('div', { class: 'sub' }, 'Columns: ' + f.headers.join(', ')), el('div', { class: 'sub', style: 'color:#b993ff' }, 'Guessed: ' + m));
        ins.append(box);
      }
      const built = buildDays(files);
      if (!built.days.length) { msg.textContent = 'No trips or earnings were recognized in this file. Open the inspector below and share what it shows.'; return; }
      lastPlan = plan(built.days, await all('days'));
      const fresh = lastPlan.filter(p => p.status === 'new').length, total = lastPlan.reduce((s, p) => s + p.earnings, 0);
      const wrap = el('div', { class: 'table-wrap', style: 'margin-top:10px' }), t = el('table'), head = el('tr');
      ['Date', 'Trips', 'Earnings', 'Uber miles', 'Status'].forEach(h => head.append(el('th', {}, h)));
      const thead = el('thead'); thead.append(head); t.append(thead);
      const tb = el('tbody');
      for (const p of lastPlan) {
        const tr = el('tr');
        [p.date, String(p.trips), '$' + p.earnings.toFixed(2), p.uberMiles ? p.uberMiles.toFixed(1) : '—'].forEach(v => tr.append(el('td', { style: 'white-space:nowrap' }, v)));
        tr.append(el('td', { style: `color:${p.status === 'new' ? 'var(--green2)' : '#ffd078'};font-weight:800` }, p.status === 'new' ? 'New' : 'Already saved'));
        tb.append(tr);
      }
      t.append(tb); wrap.append(t); prev.append(wrap);
      btn.hidden = false;
      msg.textContent = `Found ${lastPlan.length} ${lastPlan.length === 1 ? "day" : "days"} ($${total.toFixed(2)}): ${fresh} new, ${lastPlan.length - fresh} already saved. Trips from ${built.tripFile || '—'}, earnings from ${built.payFile || '—'}.`;
    } catch (e) { console.error(e); msg.textContent = 'Could not read that file: ' + (e.message || 'unknown error'); }
  }

  async function applySelected() {
    const msg = document.getElementById('uberImportMsg');
    if (!lastPlan) { msg.textContent = 'Read a file first.'; return; }
    const mode = document.getElementById('uberImportMode').value;
    const r = await apply(lastPlan, mode, rec => put('days', rec));
    if (typeof loadDay === 'function' && lastPlan.some(p => p.date === dk())) { await loadDay(); }
    if (typeof afterDayChange === 'function') await afterDayChange();
    document.getElementById('uberImportApply').hidden = true; lastPlan = null;
    msg.textContent = `Import complete: ${r.added} added, ${r.updated} updated, ${r.skipped} skipped.`;
  }

  mountUi();
})();
