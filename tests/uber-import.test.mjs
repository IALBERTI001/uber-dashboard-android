import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { boot, waitFor, sleep } from './harness.mjs';
import { closeAll } from './harness.mjs';
afterEach(closeAll);
import { makeZip } from './zip.mjs';

const NOW = '2026-11-30T09:00:00';
// A made-up export shaped like the format we expect; replace with real headers once Ivan's file arrives.
const TRIPS = 'Trip or Order UUID,Order Status,Request Time,Distance (miles)\n' +
  'a1,completed,2026-11-20 18:05:00 -0800,3.2\n' +
  'a2,completed,2026-11-20 19:40:00 -0800,4.1\n' +
  'a2,completed,2026-11-20 19:40:00 -0800,4.1\n' +        // duplicate row, counted once
  'a3,rider_cancelled,2026-11-20 20:00:00 -0800,0\n' +    // cancelled, not a trip
  'b1,completed,2026-11-21 12:00:00 -0800,6.0\n';
const PAY = 'Trip or Order UUID,Payment Date,Amount,Tip\n' +
  'a1,2026-11-20 18:30:00 -0800,"$8.50",2.00\n' +
  'a2,2026-11-20 20:10:00 -0800,7.25,0\n' +
  'b1,2026-11-21 12:40:00 -0800,"12.00",3.50\n';

test('the Uber import (beta) shows on the Backfill tab', async () => {
  const app = await boot({ now: NOW });
  const card = app.$('uberImportCard');
  assert.ok(card);
  assert.ok(app.$('backfill').contains(card));
  assert.match(card.textContent, /Beta/);
  app.close();
});

test('reads a zip, inspects columns, previews days and imports without touching saved details', async () => {
  const app = await boot({ now: NOW });
  assert.ok(app.$('uberImportCard'), 'card shows on the Backfill tab');
  await app.evalApp(`put('days', {date:'2026-11-21',trips:2,earnings:20,startMiles:500,endMiles:560,purpose:'Rideshare passenger service',notes:'mine'})`);

  const zip = makeZip({ 'Uber Data/Driver/driver_lifetime_trips-0.csv': TRIPS, 'Uber Data/Driver/driver_payments-0.csv': PAY, 'Uber Data/readme.pdf': 'x' });
  const file = new app.w.File([zip], 'Uber_Data.zip', { type: 'application/zip' });
  Object.defineProperty(app.$('uberImportFile'), 'files', { value: [file], configurable: true });
  await app.click('uberImportRead');
  await waitFor(() => /Found 2 days/.test(app.$('uberImportMsg').textContent), 'preview');
  assert.match(app.$('uberImportMsg').textContent, /\$33\.25\): 1 new, 1 already saved/);
  assert.match(app.$('uberImportInspect').textContent, /driver_lifetime_trips-0\.csv · 5 rows/);
  assert.match(app.$('uberImportInspect').textContent, /earnings → Amount/);
  const cells = [...app.$('uberImportPreview').querySelectorAll('tbody tr')].map(tr => [...tr.children].map(td => td.textContent));
  assert.deepEqual(cells, [['2026-11-20', '2', '$17.75', '7.3', 'New'], ['2026-11-21', '1', '$15.50', '6.0', 'Already saved']]);

  await app.click('uberImportApply');
  await waitFor(() => /Import complete/.test(app.$('uberImportMsg').textContent), 'import');
  assert.equal(app.$('uberImportMsg').textContent, 'Import complete: 1 added, 0 updated, 1 skipped.');
  const nov20 = await app.evalApp(`get('days','2026-11-20')`);
  assert.equal(nov20.trips, 2); assert.equal(nov20.earnings, 17.75); assert.equal(nov20.recordOrigin, 'uber_import');
  assert.equal(nov20.startMiles, 0, 'Uber trip miles are kept separately, not treated as odometer business miles');
  assert.equal(nov20.uberMiles, 7.3);
  assert.equal((await app.evalApp(`get('days','2026-11-21')`)).earnings, 20, 'fill mode leaves saved days alone');

  // Update mode refreshes trips and earnings but keeps the driver's own odometer and notes.
  await app.click('uberImportRead');
  await waitFor(() => /Found 2 days/.test(app.$('uberImportMsg').textContent), 'preview 2');
  app.set('uberImportMode', 'update');
  await app.click('uberImportApply');
  await waitFor(() => /Import complete/.test(app.$('uberImportMsg').textContent), 'import 2');
  const nov21 = await app.evalApp(`get('days','2026-11-21')`);
  assert.equal(nov21.earnings, 15.5); assert.equal(nov21.trips, 1);
  assert.equal(nov21.startMiles, 500); assert.equal(nov21.notes, 'mine');
  assert.deepEqual(app.errors, []);
  app.close();
});

test('a file with nothing recognizable says so instead of importing', async () => {
  const app = await boot({ now: NOW });
  const file = new app.w.File(['colour,shape\nred,round\n'], 'other.csv', { type: 'text/csv' });
  Object.defineProperty(app.$('uberImportFile'), 'files', { value: [file], configurable: true });
  await app.click('uberImportRead');
  await waitFor(() => /No trips or earnings/.test(app.$('uberImportMsg').textContent), 'nothing found');
  assert.equal(app.$('uberImportApply').hidden, true);
  app.close();
});

test('date handling: UTC timestamps land on the local day, US dates are read as month/day', async () => {
  const app = await boot({ now: NOW });
  const d = app.w.UberImport.localDate;
  assert.equal(d('11/3/2026'), '2026-11-03');
  assert.equal(d('2026-11-20'), '2026-11-20');
  const local = new Date('2026-11-21T03:30:00Z');
  const expect = `${local.getFullYear()}-${String(local.getMonth() + 1).padStart(2, '0')}-${String(local.getDate()).padStart(2, '0')}`;
  assert.equal(d('2026-11-21 03:30:00 +0000 UTC'), expect);
  app.close();
});
