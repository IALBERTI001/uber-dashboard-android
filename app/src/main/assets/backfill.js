(() => {
  const PURPOSES = [
    'Rideshare passenger service',
    'Driving to passenger pickup',
    'Repositioning between ride areas',
    'Airport rideshare staging',
    'Refueling during business use',
    'Vehicle cleaning for rideshare',
    'Vehicle service / maintenance for rideshare',
    'Purchasing driver supplies',
    'Business administration / bookkeeping',
    'Other business purpose'
  ];
  const AREAS = [
    'Local rideshare service area',
    'Airport / rideshare staging area',
    'Downtown / business district',
    'Hotel / resort corridor',
    'Suburban service area',
    'Out-of-area passenger trip',
    'Vehicle service / fuel stop',
    'Other business area'
  ];
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const purposeOpts = PURPOSES.map(x => `<option>${esc(x)}</option>`).join('');
  const areaOpts = AREAS.map(x => `<option>${esc(x)}</option>`).join('');

  const tabs = document.querySelector('.tabs');
  const historyTab = [...tabs.querySelectorAll('.tab')].find(x => x.dataset.view === 'history');
  const tab = document.createElement('button');
  tab.className = 'tab';
  tab.dataset.view = 'backfill';
  tab.textContent = 'Backfill';
  tabs.insertBefore(tab, historyTab || null);

  const wrap = document.querySelector('.wrap');
  const view = document.createElement('div');
  view.id = 'backfill';
  view.className = 'view';
  view.innerHTML = `
    <div class="grid">
      <div class="card s6">
        <h2>Historical Driving Entry</h2>
        <div class="tax-note">Use this only to enter records from prior logs. Historical entries are marked as backfilled in the database.</div>
        <div class="form" style="margin-top:12px">
          <label>Date<input id="histDate" type="date"></label>
          <label>Trips<input id="histTrips" type="number" min="0" step="1" value="0"></label>
          <label>Starting Odometer<input id="histStartMiles" type="number" min="0" step="0.1"></label>
          <label>Ending Odometer<input id="histEndMiles" type="number" min="0" step="0.1"></label>
          <label>Start Time<input id="histStartTime" type="time"></label>
          <label>End Time<input id="histEndTime" type="time"></label>
          <label>Uber Earnings<input id="histEarnings" type="number" min="0" step="0.01" value="0"></label>
          <label>Business Purpose<select id="histPurpose">${purposeOpts}</select></label>
          <label>Driving Area<select id="histDestination">${areaOpts}</select></label>
          <label>Source<select id="histSource"><option value="manual_log">Manual log / notebook</option><option value="uber_record">Uber record / statement</option><option value="calendar">Calendar / schedule reconstruction</option><option value="other">Other historical source</option></select></label>
        </div>
        <label style="display:block;margin-top:12px">Notes<textarea id="histNotes" placeholder="Optional explanation of the original record source"></textarea></label>
        <button id="saveHistorical" class="btn primary" style="width:100%;margin-top:12px">SAVE HISTORICAL DAY</button>
        <div id="histMsg" class="sub" style="margin-top:8px"></div>
      </div>
      <div class="card s6">
        <h2>CSV Import</h2>
        <div class="sub">Import many historical driving days at once. The importer accepts the columns below; extra columns are ignored.</div>
        <div class="tax-note" style="margin-top:12px">Required: <b>date</b>. Recommended: trips, start_miles, end_miles, earnings, start_time, end_time, purpose, area, notes.</div>
        <label style="display:block;margin-top:12px">CSV File<input id="histCsv" type="file" accept=".csv,text/csv"></label>
        <label style="display:block;margin-top:12px">Existing-date behavior<select id="csvMode"><option value="skip">Skip dates already in database</option><option value="replace">Replace existing date records</option></select></label>
        <button id="importHistoricalCsv" class="btn secondary" style="width:100%;margin-top:12px">IMPORT CSV</button>
        <button id="downloadCsvTemplate" class="btn secondary" style="width:100%;margin-top:10px">CREATE CSV TEMPLATE</button>
        <div id="csvMsg" class="sub" style="margin-top:8px"></div>
        <div style="overflow:auto;margin-top:14px"><table><thead><tr><th>Column</th><th>Example</th></tr></thead><tbody>
          <tr><td>date</td><td>2026-08-01 or 8/1/2026</td></tr><tr><td>trips</td><td>18</td></tr><tr><td>start_miles</td><td>82415</td></tr><tr><td>end_miles</td><td>82572</td></tr><tr><td>earnings</td><td>218.45</td></tr><tr><td>start_time</td><td>05:30</td></tr><tr><td>end_time</td><td>12:15</td></tr><tr><td>purpose</td><td>Rideshare passenger service</td></tr><tr><td>area</td><td>Local rideshare service area</td></tr><tr><td>notes</td><td>Imported from mileage log</td></tr>
        </tbody></table></div>
      </div>
    </div>`;
  const historyView = document.getElementById('history');
  wrap.insertBefore(view, historyView || document.querySelector('script'));

  tab.onclick = () => {
    document.querySelectorAll('.tab,.view').forEach(x => x.classList.remove('on'));
    tab.classList.add('on');
    view.classList.add('on');
  };

  const numv = id => Math.max(0, Number(document.getElementById(id).value) || 0);
  const refresh = async () => {
    if (typeof renderWeek === 'function') await renderWeek();
    if (typeof renderMonth === 'function') await renderMonth();
    if (typeof renderHistory === 'function') await renderHistory();
    if (typeof renderTaxes === 'function') await renderTaxes();
  };

  document.getElementById('saveHistorical').onclick = async () => {
    const date = document.getElementById('histDate').value;
    const msg = document.getElementById('histMsg');
    if (!date) { msg.textContent = 'Choose the historical date.'; return; }
    const startMiles = numv('histStartMiles'), endMiles = numv('histEndMiles');
    if (startMiles && endMiles && endMiles < startMiles) { msg.textContent = 'Ending odometer cannot be below starting odometer.'; return; }
    const existing = await get('days', date);
    if (existing && !confirm(`A driving record already exists for ${date}. Replace it?`)) return;
    await put('days', {
      date,
      trips: numv('histTrips'),
      goalType: existing?.goalType || 'trips',
      goalTarget: existing?.goalTarget || 0,
      earnings: numv('histEarnings'),
      startMiles,
      endMiles,
      startTime: document.getElementById('histStartTime').value,
      endTime: document.getElementById('histEndTime').value,
      purpose: document.getElementById('histPurpose').value,
      destination: document.getElementById('histDestination').value,
      notes: document.getElementById('histNotes').value.trim(),
      recordOrigin: 'historical_manual',
      historicalSource: document.getElementById('histSource').value,
      enteredAt: new Date().toISOString()
    });
    if (typeof dk === 'function' && date === dk() && typeof loadDay === 'function') { await loadDay(); if (typeof render === 'function') render(); }
    msg.textContent = `Historical record saved for ${date}.`;
    await refresh();
  };

  function parseCsv(text) {
    const rows = []; let row = [], cell = '', q = false;
    for (let i=0;i<text.length;i++) {
      const c=text[i], next=text[i+1];
      if (c==='"') { if(q && next==='"'){cell+='"';i++;} else q=!q; }
      else if (c===',' && !q) { row.push(cell); cell=''; }
      else if ((c==='\n' || c==='\r') && !q) {
        if (c==='\r' && next==='\n') i++;
        row.push(cell); cell=''; if(row.some(x=>x.trim()!=='')) rows.push(row); row=[];
      } else cell+=c;
    }
    if (cell.length || row.length) { row.push(cell); if(row.some(x=>x.trim()!=='')) rows.push(row); }
    return rows;
  }
  function normHeader(s){return String(s).trim().toLowerCase().replace(/[^a-z0-9]+/g,'_').replace(/^_|_$/g,'')}
  const aliases = {
    date:['date','day'], trips:['trips','trip_count','rides'], start_miles:['start_miles','starting_mileage','start_mileage','starting_odometer'], end_miles:['end_miles','ending_mileage','end_mileage','ending_odometer'], earnings:['earnings','uber_earnings','gross_earnings','income'], start_time:['start_time','shift_start'], end_time:['end_time','shift_end'], purpose:['purpose','business_purpose'], area:['area','driving_area','destination','service_area'], notes:['notes','note']
  };
  function valueFor(obj,key){for(const a of aliases[key]) if(obj[a]!==undefined && obj[a]!=='') return obj[a]; return ''}
  function normDate(s){
    s=String(s||'').trim();
    let m=s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/);
    if(m) return fmt(+m[1],+m[2],+m[3]);
    m=s.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/);
    if(m) return fmt(+m[3],+m[1],+m[2]);
    return '';
  }
  function fmt(y,mo,d){
    const dt=new Date(y,mo-1,d);
    if(dt.getFullYear()!==y||dt.getMonth()!==mo-1||dt.getDate()!==d) return '';
    return `${y}-${String(mo).padStart(2,'0')}-${String(d).padStart(2,'0')}`;
  }

  document.getElementById('importHistoricalCsv').onclick = async () => {
    const file = document.getElementById('histCsv').files?.[0], msg=document.getElementById('csvMsg');
    if (!file) { msg.textContent='Choose a CSV file first.'; return; }
    try {
      const rows=parseCsv(await file.text());
      if(rows.length<2){msg.textContent='CSV has no data rows.';return;}
      const headers=rows[0].map(normHeader); let imported=0, skipped=0, errors=0;
      for(let i=1;i<rows.length;i++){
        const obj={}; headers.forEach((h,j)=>obj[h]=(rows[i][j]??'').trim());
        const date=normDate(valueFor(obj,'date')); if(!date){errors++;continue;}
        const existing=await get('days',date);
        if(existing && document.getElementById('csvMode').value==='skip'){skipped++;continue;}
        let sm=Math.max(0,Number(valueFor(obj,'start_miles'))||0), em=Math.max(0,Number(valueFor(obj,'end_miles'))||0);
        if(sm && em && em<sm){errors++;continue;}
        const purpose=valueFor(obj,'purpose'); const area=valueFor(obj,'area');
        await put('days',{
          date,
          trips:Math.max(0,Number(valueFor(obj,'trips'))||0),
          goalType:existing?.goalType||'trips', goalTarget:existing?.goalTarget||0,
          earnings:Math.max(0,Number(valueFor(obj,'earnings'))||0), startMiles:sm,endMiles:em,
          startTime:valueFor(obj,'start_time'), endTime:valueFor(obj,'end_time'),
          purpose:PURPOSES.includes(purpose)?purpose:'Rideshare passenger service',
          destination:AREAS.includes(area)?area:'Local rideshare service area',
          notes:valueFor(obj,'notes'), recordOrigin:'historical_csv', historicalSource:file.name, enteredAt:new Date().toISOString()
        }); imported++;
      }
      msg.textContent=`Import complete: ${imported} imported, ${skipped} skipped, ${errors} invalid.`;
      await refresh();
    } catch(e){ console.error(e); msg.textContent='Could not import that CSV file.'; }
  };

  document.getElementById('downloadCsvTemplate').onclick = () => {
    const content='date,trips,start_miles,end_miles,earnings,start_time,end_time,purpose,area,notes\n2026-08-01,18,82415,82572,218.45,05:30,12:15,Rideshare passenger service,Local rideshare service area,Imported from prior log\n';
    const name='uber-dashboard-historical-template.csv', msg=document.getElementById('csvMsg');
    if (window.AndroidFiles && typeof window.AndroidFiles.saveText === 'function') {
      window.AndroidFiles.saveText(name, 'text/csv', content, 'csvMsg');
      msg.textContent='Choose where to save the CSV template.';
      return;
    }
    const blob=new Blob([content],{type:'text/csv'}), url=URL.createObjectURL(blob), a=document.createElement('a');
    a.href=url; a.download=name; a.click(); setTimeout(()=>URL.revokeObjectURL(url),1000);
    msg.textContent='CSV template created.';
  };
})();
