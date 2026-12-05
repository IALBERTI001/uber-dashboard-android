(() => {
  const $ = id => document.getElementById(id);
  const stores = ['days','weeks','months','expenses','settings'];

  const tabs = document.querySelector('.tabs');
  if (!tabs || document.getElementById('dataSafety')) return;

  const tab = document.createElement('button');
  tab.className = 'tab';
  tab.dataset.view = 'dataSafety';
  tab.textContent = 'Data';
  tabs.appendChild(tab);

  const view = document.createElement('section');
  view.id = 'dataSafety';
  view.className = 'view';
  view.innerHTML = `
    <div class="grid">
      <div class="card blue-edge s6">
        <div class="panel-head"><div><div class="eyebrow">Data protection</div><h2 class="section-title">Backup Your Dashboard</h2><div class="section-copy">Creates one portable JSON backup containing driving records, goals, expenses, tax settings, historical records and saved receipt images.</div></div><div class="panel-icon">B</div></div>
        <div class="tax-note">In-app updates keep your data automatically. A backup still protects you if the app is uninstalled, the phone is lost or replaced, or storage is cleared.</div>
        <button id="exportFullBackup" class="btn primary" style="width:100%;margin-top:14px">CREATE FULL BACKUP</button>
        <div id="backupMsg" class="sub" style="margin-top:9px"></div>
      </div>
      <div class="card green-edge s6">
        <div class="panel-head"><div><div class="eyebrow">Recovery</div><h2 class="section-title">Restore Backup</h2><div class="section-copy">Restore a backup created by Uber Dashboard onto this device.</div></div><div class="panel-icon">R</div></div>
        <label>Backup File<input id="restoreBackupFile" type="file" accept="application/json,.json"></label>
        <label style="margin-top:12px">Restore Mode<select id="restoreMode"><option value="replace">Replace local database with backup</option><option value="merge">Merge backup into local database</option></select></label>
        <button id="restoreFullBackup" class="btn secondary" style="width:100%;margin-top:14px">RESTORE BACKUP</button>
        <div id="restoreMsg" class="sub" style="margin-top:9px"></div>
      </div>
      <div class="card s12">
        <div class="panel-head"><div><div class="eyebrow">Storage health</div><h2 class="section-title">Local Database Status</h2><div class="section-copy">Your records remain private to this Android installation unless you explicitly export them.</div></div></div>
        <div class="stats">
          <div class="stat"><div class="stat-label">DRIVING DAYS</div><div id="dbDays" class="statv">0</div></div>
          <div class="stat"><div class="stat-label">EXPENSES</div><div id="dbExpenses" class="statv">0</div></div>
          <div class="stat"><div class="stat-label">RECEIPT PHOTOS</div><div id="dbReceipts" class="statv">0</div></div>
          <div class="stat"><div class="stat-label">BACKFILLED DAYS</div><div id="dbBackfilled" class="statv">0</div></div>
        </div>
        <div class="tax-note" style="margin-top:14px">Database format: UberDashboard backup schema 1. Future versions will migrate existing data instead of recreating the database.</div>
      </div>
      <div class="card purple-edge s12">
        <div class="panel-head"><div><div class="eyebrow">App updates</div><h2 class="section-title">Check for Updates</h2><div class="section-copy">The app checks automatically each time it opens. Updating keeps all of your records on this phone.</div></div><div class="panel-icon">U</div></div>
        <div class="sub">Installed version: <b id="appVersionLabel">—</b></div>
        <button id="checkUpdatesNow" class="btn secondary" style="width:100%;margin-top:14px">CHECK FOR UPDATES NOW</button>
        <div id="updateMsg" class="sub" style="margin-top:9px"></div>
      </div>
      <div class="card s12" style="border-color:#702837">
        <div class="panel-head"><div><div class="eyebrow" style="color:#ff9aa5">Your data, your choice</div><h2 class="section-title">Erase All Data</h2><div class="section-copy">Deletes every driving day, goal, expense, receipt photo and setting from this phone. Make a backup first if you might want them back.</div></div><div class="panel-icon" style="color:#ff9aa5;border-color:#702837;background:#2a1117">!</div></div>
        <button id="eraseAllData" class="btn danger" style="width:100%">ERASE ALL DATA</button>
        <div id="eraseMsg" class="sub" style="margin-top:9px"></div>
      </div>
    </div>`;
  document.querySelector('.wrap').appendChild(view);

  tab.onclick = () => {
    document.querySelectorAll('.tab,.view').forEach(x => x.classList.remove('on'));
    tab.classList.add('on'); view.classList.add('on'); refreshStatus();
  };

  function clearStore(name) {
    return new Promise((ok, no) => {
      const r = db.transaction(name,'readwrite').objectStore(name).clear();
      r.onsuccess = () => ok(); r.onerror = () => no(r.error);
    });
  }

  async function makePayload() {
    const data = {};
    for (const s of stores) data[s] = await all(s);
    return {
      product: 'Uber Dashboard',
      backupSchema: 1,
      databaseVersion: typeof DBV !== 'undefined' ? DBV : null,
      exportedAt: new Date().toISOString(),
      data
    };
  }

  async function refreshStatus() {
    try {
      const days = await all('days'), expenses = await all('expenses');
      $('dbDays').textContent = days.length;
      $('dbExpenses').textContent = expenses.length;
      $('dbReceipts').textContent = expenses.filter(x => x.receiptPhoto).length;
      $('dbBackfilled').textContent = days.filter(x => String(x.recordOrigin||'').startsWith('historical_')).length;
    } catch (_) {}
  }

  $('exportFullBackup').onclick = async () => {
    const msg = $('backupMsg');
    try {
      const payload = await makePayload();
      const json = JSON.stringify(payload);
      if (window.AndroidBackup && typeof window.AndroidBackup.saveBackup === 'function') {
        window.AndroidBackup.saveBackup(json);
        msg.textContent = 'Choose where to save the backup file.';
      } else {
        const blob = new Blob([json], {type:'application/json'});
        const url = URL.createObjectURL(blob), a = document.createElement('a');
        a.href = url; a.download = `UberDashboard_Backup_${new Date().toISOString().slice(0,10)}.json`; a.click();
        setTimeout(() => URL.revokeObjectURL(url), 1500);
        msg.textContent = 'Backup created.';
      }
    } catch (e) { console.error(e); msg.textContent = 'Backup could not be created.'; }
  };

  $('restoreFullBackup').onclick = async () => {
    const msg = $('restoreMsg'), file = $('restoreBackupFile').files?.[0];
    if (!file) { msg.textContent = 'Choose a backup JSON file first.'; return; }
    try {
      const payload = JSON.parse(await file.text());
      if (payload.product !== 'Uber Dashboard' || !payload.data || !payload.backupSchema) {
        msg.textContent = 'That file is not a recognized Uber Dashboard backup.'; return;
      }
      if (!confirm('Restore this backup? Existing records may be replaced depending on the selected mode.')) return;
      if ($('restoreMode').value === 'replace') for (const s of stores) await clearStore(s);
      for (const s of stores) {
        const rows = Array.isArray(payload.data[s]) ? payload.data[s] : [];
        for (const row of rows) await put(s, row);
      }
      msg.textContent = 'Restore complete. Reloading dashboard…';
      setTimeout(() => location.reload(), 700);
    } catch (e) { console.error(e); msg.textContent = 'Backup could not be restored. Check the file and try again.'; }
  };

  $('eraseAllData').onclick = async () => {
    const msg = $('eraseMsg');
    if (!confirm('Erase ALL Uber Dashboard data on this phone? Driving days, goals, expenses, receipts and settings will be deleted.')) { msg.textContent = 'Nothing was erased…'; return; }
    if (!confirm('Last check: this cannot be undone unless you have a backup. Erase everything?')) { msg.textContent = 'Nothing was erased…'; return; }
    try {
      for (const s of stores) await clearStore(s);
      if (typeof resetToday === 'function') resetToday();
      msg.textContent = 'All data erased. Reloading dashboard…';
      setTimeout(() => location.reload(), 900);
    } catch (e) { console.error(e); msg.textContent = 'Data could not be erased. Please try again.'; }
  };

  const updates = window.AndroidUpdates;
  if (updates && typeof updates.versionName === 'function') $('appVersionLabel').textContent = 'v' + updates.versionName();
  $('checkUpdatesNow').onclick = () => {
    if (updates && typeof updates.checkNow === 'function') { $('updateMsg').textContent = 'Checking for updates…'; updates.checkNow(); }
    else $('updateMsg').textContent = 'Update checks are available in the Android app.';
  };

  refreshStatus();
})();
