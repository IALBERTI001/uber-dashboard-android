import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { boot, waitFor, sleep } from './harness.mjs';
import { closeAll } from './harness.mjs';
afterEach(closeAll);

const NOW = '2026-11-30T09:00:00';
const TODAY = '2026-11-30';

test('dashboard loads with every tab and no script errors', async () => {
  const app = await boot({ now: NOW });
  const tabs = [...app.w.document.querySelectorAll('.tab')].map(t => t.dataset.view);
  assert.deepEqual(tabs, ['today', 'week', 'month', 'expenses', 'taxes', 'backfill', 'history', 'dataSafety']);
  for (const view of tabs) {
    app.tab(view).click();
    assert.ok(app.$(view).classList.contains('on'), `${view} view shows`);
    assert.equal(app.w.document.querySelectorAll('.view.on').length, 1, 'only one view visible');
  }
  assert.deepEqual(app.errors, []);
  app.close();
});

test('trip counter, undo and daily record save to the database and survive reopening', async () => {
  const app = await boot({ now: NOW });
  await app.click('tripPlus');
  await app.click('tripPlus');
  await app.click('tripPlus');
  await app.click('tripUndo');
  assert.equal(app.$('tripStat').textContent, '2');
  assert.equal(app.$('goalMain').textContent, '2 / 20');

  app.set('startMiles', '1000');
  app.set('endMiles', '1123.5');
  app.set('startTime', '06:00');
  app.set('endTime', '13:45');
  app.set('earnings', '187.25');
  app.set('notes', 'Airport run');
  await app.click('saveDay');
  assert.equal(app.$('msg').textContent, 'Saved locally.');
  assert.equal(app.$('mileStat').textContent, '123.5');
  assert.equal(app.$('timeStat').textContent, '7h 45m');
  assert.equal(app.$('moneyStat').textContent, '$187.25');
  const row = app.w.document.querySelector('#historyList .hist-row[data-date="2026-11-30"]');
  assert.ok(row, 'history row for today');
  assert.match(row.textContent, /\$187\.25/);
  assert.match(row.textContent, /2 trips/);
  assert.match(row.textContent, /123\.5 business mi/);
  assert.match(row.textContent, /7h 45m/);
  assert.match(row.textContent, /\$24\.16\/hr/);
  const idb = app.idb;
  app.close();

  // Reopen the app on the same database: everything should come back.
  const again = await boot({ now: NOW, idb });
  assert.equal(again.$('tripStat').textContent, '2');
  assert.equal(again.$('startMiles').value, '1000');
  assert.equal(again.$('notes').value, 'Airport run');
  assert.equal(again.$('mileStat').textContent, '123.5');
  again.close();
});

test('odometer validation blocks an ending reading below the start', async () => {
  const app = await boot({ now: NOW });
  app.set('startMiles', '500');
  app.set('endMiles', '400');
  await app.click('saveDay');
  assert.match(app.$('msg').textContent, /cannot be below/);
  assert.match(app.$('historyList').textContent, /No saved days yet/);
  app.close();
});

test('earnings goal mode, goal completion banner and Start Shift Now', async () => {
  const app = await boot({ now: NOW });
  app.set('goalType', 'money');
  app.set('goalTarget', '200');
  app.set('earnings', '250');
  assert.equal(app.$('goalMain').textContent, '$250.00 / $200.00');
  assert.equal(app.$('remaining').textContent, 'Goal complete');
  assert.equal(app.$('celebrate').hidden, false);
  await app.click('startNow');
  assert.equal(app.$('startTime').value, '09:00');
  app.close();
});

test('weekly and monthly goals total the saved days', async () => {
  const app = await boot({ now: NOW });
  for (let i = 0; i < 5; i++) await app.click('tripPlus');
  app.set('earnings', '90');
  await app.click('saveDay');

  app.tab('week').click();
  app.set('weekTarget', '50');
  await app.click('saveWeek');
  await waitFor(() => app.$('weekText').textContent === '5 / 50 trips', 'week text');
  // 2026-11-30 is a Monday: first row holds today's trips
  assert.equal(app.w.document.querySelector('.actual').textContent, '5');
  app.set('weekType', 'money');
  await waitFor(() => app.$('weekText').textContent === '$90.00 / $50.00', 'week money');

  app.set('monthType', 'trips');
  app.set('monthTarget', '100');
  await app.click('saveMonth');
  await waitFor(() => app.$('monthText').textContent === '5 / 100 trips', 'month text');
  assert.equal(app.$('monthBar').style.width, '5%');
  app.close();
});

test('expenses: validation, save, totals split, delete with confirmation', async () => {
  const app = await boot({ now: NOW });
  await app.click('saveExpense');
  assert.equal(app.$('expMsg').textContent, 'Enter an expense amount.');

  app.set('expCategory', 'Parking');
  app.set('expAmount', '12.50');
  app.set('expVendor', 'City Lot');
  app.evalApp("receiptPhoto='data:image/jpeg;base64,AAAA'");
  await app.click('saveExpense');
  assert.equal(app.$('expMsg').textContent, 'Expense and receipt saved locally.');

  app.set('expCategory', 'Fuel');
  app.set('expAmount', '40');
  app.set('expBusinessPct', '50');
  await app.click('saveExpense');

  await waitFor(() => app.$('expenseTotal').textContent === '$32.50', 'expense total');
  assert.equal(app.$('addonTotal').textContent, '$12.50', 'fuel is a vehicle cost, not an add-on');
  assert.equal(app.w.document.querySelectorAll('#expenseList .receipt-thumb').length, 1);

  app.w.__confirmAnswer = false;
  app.w.document.querySelector('.delExp').click();
  await sleep(60);
  assert.equal(app.w.document.querySelectorAll('.delExp').length, 2, 'cancelled delete keeps the expense');
  app.w.__confirmAnswer = true;
  app.w.document.querySelector('.delExp').click();
  await waitFor(() => app.w.document.querySelectorAll('.delExp').length === 1, 'delete');
  app.close();
});

test('expense text is shown as text, never run as HTML', async () => {
  const app = await boot({ now: NOW });
  app.set('expAmount', '5');
  app.set('expVendor', '<img src=x onerror="window.__pwned=1">');
  await app.click('saveExpense');
  await sleep(60);
  assert.equal(app.w.__pwned, undefined);
  assert.match(app.$('expenseList').textContent, /<img src=x/);
  app.close();
});

test('tax dashboard uses the IRS split rate for 2026 and odometer reconciliation', async () => {
  const app = await boot({ now: NOW });
  const put = (rec) => app.evalApp(`put('days', ${JSON.stringify(rec)})`);
  await put({ date: '2026-03-10', trips: 10, earnings: 100, startMiles: 1000, endMiles: 1100, purpose: 'Rideshare passenger service' });
  await put({ date: '2026-08-10', trips: 12, earnings: 150, startMiles: 2000, endMiles: 2200, purpose: 'Rideshare passenger service' });
  await app.evalApp(`put('expenses', {id:1,date:'2026-05-01',category:'Phone / Data',amount:80,businessPct:50,receipt:'R1'})`);
  await app.evalApp('renderTaxes()');
  assert.equal(app.$('taxTitle').textContent, '2026 Tax Dashboard');
  assert.equal(app.$('taxIncome').textContent, '$250.00');
  assert.equal(app.$('taxMiles').textContent, '300.0');
  // 100 × 0.725 + 200 × 0.76 = 72.50 + 152.00
  assert.equal(app.$('mileageDeduction').textContent, '$224.50');
  assert.match(app.$('mileageBreakdown').textContent, /Jan–Jun 2026: 100\.0 mi × \$0\.725 · Jul–Dec 2026: 200\.0 mi × \$0\.760/);
  assert.equal(app.$('otherDeduction').textContent, '$40.00');

  app.set('yearStartOdo', '500');
  app.set('yearEndOdo', '3500');
  await app.click('saveTaxSettings');
  await waitFor(() => /10\.0%/.test(app.$('vehicleUseText').textContent), 'business ratio');
  app.close();
});

test('in January 2027 the 2026 tax year is still available, with its own odometer settings', async () => {
  const app = await boot({ now: NOW });
  await app.evalApp(`put('days', {date:'2026-09-01',trips:3,earnings:60,startMiles:10,endMiles:110,purpose:'x'})`);
  await app.evalApp(`put('settings', {key:'tax2026',yearStartOdo:100,yearEndOdo:1100})`);
  const idb = app.idb;
  app.close();

  const jan = await boot({ now: '2027-01-15T08:00:00', idb });
  const years = [...jan.$('taxYear').options].map(o => o.value);
  assert.deepEqual(years, ['2027', '2026']);
  assert.equal(jan.$('taxTitle').textContent, '2027 Tax Dashboard');
  assert.equal(jan.$('taxIncome').textContent, '$0.00');
  jan.set('taxYear', '2026');
  await waitFor(() => jan.$('taxTitle').textContent === '2026 Tax Dashboard', 'switch to 2026');
  assert.equal(jan.$('taxIncome').textContent, '$60.00');
  assert.equal(jan.$('mileageDeduction').textContent, '$76.00');
  assert.equal(jan.$('yearStartOdo').value, '100');
  jan.close();
});

test('a year without a published IRS rate is flagged as an estimate', async () => {
  const app = await boot({ now: '2027-02-01T08:00:00' });
  await app.evalApp(`put('days', {date:'2027-01-20',trips:3,earnings:60,startMiles:10,endMiles:110,purpose:'x'})`);
  await app.evalApp('renderTaxes()');
  assert.match(app.$('mileageRateNote').textContent, /isn't in this app version yet/);
  assert.match(app.$('mileageBreakdown').textContent, /2027 \(latest published rate\)/);
  app.close();
});

test('backfill: historical day, CSV import (both date styles, skip/replace), template save', async () => {
  const app = await boot({ now: NOW });
  app.tab('backfill').click();
  app.set('histDate', '2026-08-03');
  app.set('histTrips', '9');
  app.set('histEarnings', '120');
  app.set('histStartMiles', '100');
  app.set('histEndMiles', '180');
  await app.click('saveHistorical');
  assert.match(app.$('histMsg').textContent, /saved for 2026-08-03/);

  const csv = 'Date,Trips,Starting Odometer,Ending Odometer,Uber Earnings,Notes\n' +
    '2026-08-03,99,1,2,999,"dup, should skip"\n' +
    '8/4/2026,7,200,260,88.5,"from log"\n' +
    '2026-13-40,1,1,2,3,bad date\n' +
    '2026-08-05,4,500,400,10,odometer backwards\n';
  app.setFile('histCsv', 'log.csv', csv, 'text/csv');
  await app.click('importHistoricalCsv');
  await waitFor(() => /Import complete/.test(app.$('csvMsg').textContent), 'csv import');
  assert.equal(app.$('csvMsg').textContent, 'Import complete: 1 imported, 1 skipped, 2 invalid.');
  const aug4 = await app.evalApp("get('days','2026-08-04')");
  assert.equal(aug4.trips, 7);
  assert.equal(aug4.recordOrigin, 'historical_csv');
  assert.equal((await app.evalApp("get('days','2026-08-03')")).trips, 9, 'skip mode kept the original');

  app.set('csvMode', 'replace');
  await app.click('importHistoricalCsv');
  await waitFor(() => /1 imported|2 imported/.test(app.$('csvMsg').textContent), 'replace import');
  assert.equal((await app.evalApp("get('days','2026-08-03')")).trips, 99);
  assert.match(app.$('historyList').textContent, /backfilled/);

  await app.click('downloadCsvTemplate');
  assert.equal(app.calls.saveText.length, 1, 'template goes through the Android save dialog');
  assert.equal(app.calls.saveText[0][0], 'uber-dashboard-historical-template.csv');
  assert.match(app.calls.saveText[0][2], /^date,trips,start_miles/);
  app.close();
});

test('backfilling today updates the live trip counter instead of being overwritten', async () => {
  const app = await boot({ now: NOW });
  app.set('histDate', TODAY);
  app.set('histTrips', '6');
  await app.click('saveHistorical');
  await sleep(60);
  assert.equal(app.$('tripStat').textContent, '6');
  await app.click('tripPlus');
  assert.equal((await app.evalApp(`get('days','${TODAY}')`)).trips, 7);
  app.close();
});

test('backup includes everything and restore (replace and merge) brings it back', async () => {
  const app = await boot({ now: NOW });
  await app.click('tripPlus');
  app.set('expAmount', '9.99');
  await app.click('saveExpense');
  await app.click('saveWeek');
  await app.click('saveMonth');
  await app.click('saveTaxSettings');

  app.tab('dataSafety').click();
  await waitFor(() => app.$('dbDays').textContent === '1', 'status counts');
  assert.equal(app.$('dbExpenses').textContent, '1');
  await app.click('exportFullBackup');
  assert.equal(app.calls.saveBackup.length, 1);
  const backup = JSON.parse(app.calls.saveBackup[0]);
  assert.equal(backup.product, 'Uber Dashboard');
  for (const s of ['days', 'weeks', 'months', 'expenses', 'settings']) assert.ok(backup.data[s].length >= 1, `${s} in backup`);
  app.close();

  // Restore onto a brand-new phone (empty database), replace mode.
  const fresh = await boot({ now: NOW });
  fresh.setFile('restoreBackupFile', 'backup.json', JSON.stringify(backup), 'application/json');
  await fresh.click('restoreFullBackup');
  await waitFor(() => /Restore complete/.test(fresh.$('restoreMsg').textContent), 'restore');
  assert.equal((await fresh.evalApp("all('days')")).length, 1);
  assert.equal((await fresh.evalApp("all('expenses')")).length, 1);

  // Merge keeps existing records that aren't in the backup.
  await fresh.evalApp(`put('days', {date:'2026-01-02',trips:1,earnings:1})`);
  fresh.set('restoreMode', 'merge');
  await fresh.click('restoreFullBackup');
  await waitFor(() => /Restore complete/.test(fresh.$('restoreMsg').textContent), 'merge');
  await sleep(50);
  assert.equal((await fresh.evalApp("all('days')")).length, 2);

  fresh.setFile('restoreBackupFile', 'other.json', '{"hello":1}', 'application/json');
  await fresh.click('restoreFullBackup');
  assert.match(fresh.$('restoreMsg').textContent, /not a recognized/);
  fresh.close();
});

test('data tab shows the installed version and the manual update check', async () => {
  const app = await boot({ now: NOW });
  assert.equal(app.$('appVersionLabel').textContent, 'v1.7.42');
  await app.click('checkUpdatesNow');
  assert.equal(app.calls.checkNow, 1);
  app.close();
});

test('still works in a plain browser without the Android bridges', async () => {
  const app = await boot({ now: NOW, android: false });
  await app.click('checkUpdatesNow');
  assert.match(app.$('updateMsg').textContent, /Android app/);
  assert.deepEqual(app.errors, []);
  app.close();
});

test('shift flow: Start Shift, trips, End Shift asks for the day total once', async () => {
  const app = await boot({ now: NOW });
  assert.equal(app.$('shiftIdle').hidden, false);
  app.set('shiftStartOdo', '82415');
  await app.click('startShift');
  assert.equal(app.$('shiftDriving').hidden, false, 'driving panel shows');
  assert.equal(app.$('startTime').value, '09:00');
  assert.equal(app.$('startMiles').value, '82415');
  await app.click('tripPlus');
  await app.click('tripPlus');
  assert.match(app.$('shiftSince').textContent, /Started 9:00 AM · 2 trips/);

  await app.click('endShiftBtn');
  assert.equal(app.$('shiftEnding').hidden, false, 'end panel asks for the total');
  await app.click('finishShift');
  assert.match(app.$('shiftMsg').textContent, /Enter today's total/);
  app.set('shiftTotal', '187.25');
  app.set('shiftEndOdo', '82400');
  await app.click('finishShift');
  assert.match(app.$('shiftMsg').textContent, /cannot be below/);
  app.set('shiftEndOdo', '82538.5');
  await app.click('finishShift');
  assert.equal(app.$('shiftDone').hidden, false);
  assert.equal(app.$('shiftSummary').textContent, '$187.25 · 2 trips · 0h 0m · 123.5 mi');
  const day = await app.evalApp(`get('days','${TODAY}')`);
  assert.equal(day.earnings, 187.25);
  assert.equal(day.endMiles, 82538.5);
  assert.equal(day.shiftStatus, 'done');
  assert.match(app.$('historyList').textContent, /\$187\.25.*2 trips.*123\.5 business mi/);
  const idb = app.idb;
  app.close();

  const again = await boot({ now: NOW, idb });
  assert.equal(again.$('shiftDone').hidden, false, 'finished shift is remembered');
  await again.click('resumeShift');
  assert.equal(again.$('shiftDriving').hidden, false, 'another shift continues the day');
  assert.equal(again.$('startTime').value, '09:00', 'keeps the first start time');
  assert.equal(again.$('endTime').value, '');
  again.close();
});

test('floating bubble: trips tapped on the bubble are picked up and the bubble is kept in sync', async () => {
  const app = await boot({ now: NOW });
  const native = { date: TODAY, trips: 0, enabled: false, perm: false, synced: [], endRequested: false, asked: 0 };
  app.w.AndroidOverlay = {
    state: () => JSON.stringify({ date: native.date, trips: native.trips, endRequested: native.endRequested }),
    sync: json => { const s = JSON.parse(json); native.synced.push(s); native.trips = s.trips; },
    hasPermission: () => native.perm,
    requestPermission: () => { native.asked++; },
    isEnabled: () => native.enabled,
    setEnabled: v => { native.enabled = v; },
    clearEndRequest: () => { native.endRequested = false; },
  };
  await app.click('startShift');
  assert.equal(native.synced.at(-1).active, true);
  assert.equal(native.synced.at(-1).goalType, 'trips', 'bubble gets the goal for its progress ring');
  assert.equal(native.synced.at(-1).goalTarget, 20);
  assert.equal(app.$('bubbleRow').hidden, false);

  await app.click('bubbleToggle');
  assert.equal(native.enabled, true);
  assert.equal(native.asked, 1, 'asks Android for the overlay permission');
  assert.equal(app.$('bubbleToggle').textContent, 'Allow');
  native.perm = true;
  await app.evalApp('renderBubbleRow()');
  assert.equal(app.$('bubbleToggle').textContent, 'On');

  native.trips = 3; // tapped +1 three times on the bubble while in the Uber app
  await app.evalApp('udOverlayChanged()');
  await sleep(40);
  assert.equal(app.$('tripStat').textContent, '3');
  await app.click('tripPlus');
  assert.equal(app.$('tripStat').textContent, '4');
  assert.equal(native.trips, 4, 'app taps update the bubble');

  native.endRequested = true; // End Shift tapped on the bubble
  await app.evalApp('udOverlayChanged()');
  await sleep(40);
  assert.equal(app.$('shiftEnding').hidden, false);
  assert.equal(native.endRequested, false);
  app.set('shiftTotal', '95');
  await app.click('finishShift');
  assert.equal(native.synced.at(-1).active, false, 'bubble goes away when the shift ends');
  assert.deepEqual(app.errors, []);
  app.close();
});

test('profit per mile: car costs, today stats, shift summary and history chip', async () => {
  const app = await boot({ now: NOW });
  app.set('carMpg', '25');
  app.set('gasPrice', '4');
  app.set('wearPerMile', '0.15');
  app.set('ppmTarget', '1');
  assert.match(app.$('ppmExample').textContent, /costs you about \$0\.31: \$0\.16 gas \+ \$0\.15 wear/);
  await app.click('saveCarCost');
  assert.match(app.$('carCostMsg').textContent, /Saved/);

  app.set('shiftStartOdo', '1000');
  await app.click('startShift');
  await app.click('tripPlus');
  await app.click('endShiftBtn');
  app.set('shiftTotal', '150');
  app.set('shiftEndOdo', '1120');
  await app.click('finishShift');
  // 120 mi: gas 120/25*4 = 19.20, wear 18.00, profit 112.80, per mile 0.94 (below the $1 target)
  assert.equal(app.$('profitStat').textContent, '$112.80');
  assert.equal(app.$('ppmStat').textContent, '$0.94');
  assert.ok(app.$('ppmStat').classList.contains('ppm-bad'), 'below target shows red');
  assert.match(app.$('shiftProfit').textContent, /\$112\.80 profit after gas & wear · \$0\.94 per mile/);
  const chip = app.w.document.querySelector('#historyList .hist-row[data-date="2026-11-30"] .chip.ppm-bad');
  assert.ok(chip && /\$0\.94\/mi profit/.test(chip.textContent), 'history shows profit per mile in red');

  app.set('ppmTarget', '0.90');
  await app.click('saveCarCost');
  await sleep(40);
  assert.ok(app.$('ppmStat').classList.contains('ppm-good'), 'meeting the target shows green');
  const day = await app.evalApp(`get('days','${TODAY}')`);
  assert.equal(day.costs.mpg, 25, 'the day keeps the gas price and MPG it was driven with');
  const idb = app.idb;
  app.close();

  const again = await boot({ now: NOW, idb });
  assert.equal(again.$('carMpg').value, '25');
  assert.equal(again.$('ppmStat').textContent, '$0.94');
  again.close();
});

test('Save Changes confirms on the button, and tapping the logo opens the goal & details box', async () => {
  const app = await boot({ now: NOW });
  assert.ok(app.$('logoBtn').classList.contains('hint'), 'logo pulses until first tapped');
  app.tab('history').click();
  await app.click('logoBtn');
  assert.ok(app.$('today').classList.contains('on'), 'jumps back to Today');
  assert.equal(app.$('recordDetails').open, true, 'goal & details box opens');
  assert.equal(app.$('logoBtn').classList.contains('hint'), false);

  app.set('goalType', 'money');
  app.set('goalTarget', '220');
  await app.click('saveDay');
  assert.equal(app.$('saveDay').textContent, '✓ SAVED');
  assert.ok(app.$('saveDay').classList.contains('saved'));
  assert.equal(app.$('msg').textContent, 'Saved locally.');
  await app.click('saveDay');
  await app.click('saveDay');
  assert.equal((await app.evalApp('all("days")')).length, 1, 'repeat taps keep one record for the day');
  assert.equal(app.$('goalMain').textContent, '$0.00 / $220.00');
  await sleep(1900);
  assert.equal(app.$('saveDay').textContent, 'SAVE CHANGES');
  app.close();
});

test('every action is confirmed: toasts for trips, goals, plans, expenses and errors', async () => {
  const app = await boot({ now: NOW });
  const toast = () => app.$('udToast')?.textContent || '';
  await app.click('tripPlus');
  assert.equal(toast(), '✓ Trip added · 1 / 20 trips');
  assert.ok(app.$('udToast').classList.contains('ok'));
  await app.click('tripUndo');
  assert.equal(toast(), '✓ Trip removed · 0 / 20 trips');

  app.tab('week').click();
  await app.click('saveWeek');
  assert.equal(toast(), '✓ Weekly plan saved');
  assert.equal(app.$('saveWeek').textContent, '✓ SAVED');
  await app.click('saveMonth');
  assert.equal(toast(), '✓ Monthly goal saved');

  await app.click('saveExpense');
  await sleep(30);
  assert.equal(toast(), '! Enter an expense amount.');
  assert.ok(app.$('udToast').classList.contains('bad'), 'problems show in red');
  app.set('expAmount', '7');
  await app.click('saveExpense');
  await sleep(30);
  assert.equal(toast(), '✓ Expense and receipt saved locally.');
  assert.equal(app.$('saveExpense').textContent, '✓ SAVED');

  app.set('carMpg', '30');
  await app.click('saveCarCost');
  await sleep(30);
  assert.match(toast(), /^✓ Saved\. /);

  app.tab('backfill').click();
  app.set('histDate', '2026-08-03');
  app.set('histTrips', '4');
  await app.click('saveHistorical');
  await sleep(30);
  assert.match(toast(), /saved for 2026-08-03/);
  assert.deepEqual(app.errors, []);
  app.close();
});

test('history: edit a past day, delete with confirmation, deleting today resets the shift', async () => {
  const app = await boot({ now: NOW });
  await app.evalApp(`put('days', {date:'2026-11-28',trips:9,earnings:120,startMiles:100,endMiles:180,startTime:'06:00',endTime:'12:00',purpose:'x'})`);
  await app.click('startShift');
  for (let i = 0; i < 8; i++) await app.click('tripPlus');
  await app.evalApp('renderHistory()');
  const row = d => app.w.document.querySelector(`#historyList .hist-row[data-date="${d}"]`);

  row('2026-11-28').querySelector('.histEdit').click(); await sleep(40);
  const ed = row('2026-11-28').querySelector('.hist-editor');
  assert.equal(ed.hidden, false, 'editor opens in place');
  ed.querySelector('[data-f="earnings"]').value = '135.50';
  ed.querySelector('[data-f="endMiles"]').value = '90';
  ed.querySelector('.histSave').click(); await sleep(40);
  assert.match(app.$('udToast').textContent, /cannot be below/);
  ed.querySelector('[data-f="endMiles"]').value = '200';
  ed.querySelector('.histSave').click(); await sleep(80);
  const edited = await app.evalApp(`get('days','2026-11-28')`);
  assert.equal(edited.earnings, 135.5);
  assert.equal(edited.endMiles, 200);
  assert.equal(edited.purpose, 'x', 'fields not shown in the editor are kept');
  assert.match(app.$('udToast').textContent, /Day updated: 2026-11-28/);

  app.w.__confirmAnswer = false;
  row('2026-11-28').querySelector('.histDel').click(); await sleep(60);
  assert.ok(await app.evalApp(`get('days','2026-11-28')`), 'cancel keeps the day');
  assert.match(app.$('udToast').textContent, /Nothing deleted/);
  app.w.__confirmAnswer = true;
  row('2026-11-28').querySelector('.histDel').click(); await sleep(80);
  assert.equal(await app.evalApp(`get('days','2026-11-28')`), undefined);
  assert.match(app.$('udToast').textContent, /Day deleted: 2026-11-28/);

  row(TODAY).querySelector('.histDel').click(); await sleep(80);
  assert.equal(await app.evalApp(`get('days','${TODAY}')`), undefined);
  assert.equal(app.$('tripStat').textContent, '0', 'live counter resets');
  assert.equal(app.$('shiftIdle').hidden, false, 'shift goes back to Start Shift');
  assert.match(app.$('historyList').textContent, /No saved days yet/);
  assert.deepEqual(app.errors, []);
  app.close();
});

test('full control: edit an expense, and erase all data with two confirmations', async () => {
  const app = await boot({ now: NOW });
  app.set('expAmount', '12.50');
  app.set('expVendor', 'City Lot');
  await app.click('saveExpense');
  await sleep(40);
  app.w.document.querySelector('.editExp').click(); await sleep(40);
  const ed = app.w.document.querySelector('.exp-editor');
  assert.equal(ed.hidden, false);
  ed.querySelector('[data-f="amount"]').value = '15';
  ed.querySelector('[data-f="vendor"]').value = 'Airport Lot';
  ed.querySelector('.saveExpEdit').click(); await sleep(80);
  const [exp] = await app.evalApp("all('expenses')");
  assert.equal(exp.amount, 15);
  assert.equal(exp.vendor, 'Airport Lot');
  assert.match(app.$('udToast').textContent, /Expense updated/);
  assert.equal(app.$('expenseTotal').textContent, '$15.00');

  await app.click('tripPlus');
  app.tab('dataSafety').click();
  app.w.__confirmAnswer = false;
  await app.click('eraseAllData');
  assert.match(app.$('eraseMsg').textContent, /Nothing was erased/);
  assert.equal((await app.evalApp("all('expenses')")).length, 1);
  app.w.__confirmAnswer = true;
  await app.click('eraseAllData');
  await waitFor(() => /All data erased/.test(app.$('eraseMsg').textContent), 'erase');
  assert.equal(app.calls.confirms.filter(m => /Erase/.test(m)).length, 3, 'asks twice before erasing');
  for (const s of ['days', 'expenses', 'settings']) assert.equal((await app.evalApp(`all('${s}')`)).length, 0, `${s} erased`);
  assert.equal(app.$('tripStat').textContent, '0');
  app.close();
});

test('tax advisor export: driving log, expenses and year summary as CSV files', async () => {
  const app = await boot({ now: NOW });
  await app.click('exportDrivingLog');
  assert.match(app.$('taxExportMsg').textContent, /No driving days saved for 2026/);
  const put = rec => app.evalApp(`put('days', ${JSON.stringify(rec)})`);
  await put({ date: '2026-03-10', trips: 10, earnings: 100, startMiles: 1000, endMiles: 1100, startTime: '06:00', endTime: '10:30', purpose: 'Rideshare passenger service', destination: 'Local, downtown', notes: 'Said "busy"' });
  await put({ date: '2026-08-10', trips: 12, earnings: 150, startMiles: 2000, endMiles: 2200, purpose: 'Rideshare passenger service' });
  await app.evalApp(`put('expenses', {id:1,date:'2026-05-01',category:'Phone / Data',amount:80,businessPct:50,receipt:'R1'})`);
  await app.evalApp(`put('expenses', {id:2,date:'2026-06-01',category:'Fuel',amount:40,businessPct:100,receiptPhoto:'data:image/jpeg;base64,AA'})`);
  await app.evalApp(`put('settings', {key:'tax2026',yearStartOdo:500,yearEndOdo:3500})`);

  await app.click('exportDrivingLog'); await sleep(40);
  let [name, mime, csv, status] = app.calls.saveText.at(-1);
  assert.equal(name, 'UberDashboard_2026_Driving_Mileage_Log.csv');
  assert.equal(mime, 'text/csv');
  assert.equal(status, 'taxExportMsg');
  const lines = csv.trim().split('\r\n');
  assert.match(lines[0], /^Date,Trips,Earnings/);
  assert.equal(lines[1], '2026-03-10,10,100.00,1000,1100,100.0,06:00,10:30,4.50,Rideshare passenger service,"Local, downtown",0.725,72.50,"Said ""busy""",logged in app');
  assert.equal(lines.at(-1), 'TOTAL,22,250.00,,,300.0,,,,,,,224.50,,');

  await app.click('exportExpenses'); await sleep(40);
  [name, , csv] = app.calls.saveText.at(-1);
  assert.equal(name, 'UberDashboard_2026_Expenses.csv');
  assert.match(csv, /2026-05-01,Phone \/ Data,,80\.00,50,40\.00,,R1,no,no,/);
  assert.match(csv, /2026-06-01,Fuel,,40\.00,100,40\.00,,,yes,yes,/);

  await app.click('exportTaxSummary'); await sleep(40);
  [name, , csv] = app.calls.saveText.at(-1);
  assert.equal(name, 'UberDashboard_2026_Tax_Summary.csv');
  assert.match(csv, /Gross rideshare \/ delivery earnings \(\$\),250\.00/);
  assert.match(csv, /Standard mileage deduction estimate \(\$\),224\.50/);
  assert.match(csv, /Business-use %,10\.0%/);
  assert.match(csv, /Non-vehicle expenses \(\$\) - can add to standard mileage,40\.00/);
  assert.deepEqual(app.errors, []);
  app.close();
});
