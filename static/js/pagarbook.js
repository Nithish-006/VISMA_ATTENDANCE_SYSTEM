// PagarBook Upload page (office).
//
// 1. Upload: choosing the Muster Roll sends it straight to /api/pagarbook/apply
//    (one step, the same every morning; re-uploading is safe). The result says
//    what was done. People in the file who aren't in our app yet are listed
//    there; once they are added (or marked "not a worker here") the same file
//    is applied again by itself, so their days come in too.
// 2. Daily checks: present days without a project (assign one here), tagged
//    days PagarBook says were absent, tags no upload has covered yet, and any
//    one day in full, to correct a wrong project.

let pbFile = null;
let checks = { no_project: [], no_punch: [], not_uploaded: [] };
let currentTab = 'no_project';
let projects = [];
let teams = [];
let newWorkers = [];    // people in the checked file who aren't in our app
let dayRows = [];       // everyone present on the day picked under "Correct a day"
const DESIGNATIONS = ['FITTER', 'WELDER', 'HELPER', 'RIGGER'];

const HELP = {
    no_project: 'Punched in, but no supervisor tagged a project. Tick the rows, pick the project and press Set project.',
    no_punch: 'A supervisor tagged these workers, but PagarBook has no punch, so they are absent and unpaid. Ask the supervisor why.',
    not_uploaded: 'Tagged on a past day that no upload has covered yet. Upload a Muster Roll that includes these dates.',
    day: 'Pick a date to see everyone present and their project. Tick the wrong ones, pick the right project and press Set project.',
};

function esc(s) {
    return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function fmtDate(iso) {
    if (!iso) return '';
    const [y, m, d] = iso.split('-');
    return `${d}-${m}-${y}`;
}

// ---------- Upload ----------

function setFile(f) {
    pbFile = f || null;
    document.getElementById('pbFileName').textContent = pbFile ? pbFile.name : '';
    document.getElementById('pbApplyBtn').disabled = !pbFile;
    document.getElementById('pbResult').innerHTML = '';
    if (pbFile) apply();
}

async function send(url) {
    const fd = new FormData();
    fd.append('file', pbFile);
    const res = await fetch(url, { method: 'POST', body: fd });
    const data = await res.json().catch(() => ({ error: 'Unexpected reply from the server.' }));
    if (!res.ok) throw new Error(data.error || 'Upload failed.');
    return data;
}

function renderSummary(s) {
    const stat = (k, v, warn) => `<div class="pb-stat${warn ? ' warn' : ''}"><div class="k">${k}</div><div class="v">${v}</div></div>`;
    let html = '';
    html += `<div class="pb-banner ok">Done. ${s.days_changed} worker-day${s.days_changed === 1 ? '' : 's'} updated.</div>`;
    html += `<p class="pb-sub" style="margin:12px 0 0">${fmtDate(s.date_from)} to ${fmtDate(s.date_to)} · ${s.workers} workers${s.sheets.length > 1 ? ` · ${s.sheets.length} team sheets read (${s.sheets.map(esc).join(', ')})` : ''}</p>`;
    if (s.unread_sheets.length) {
        html += `<div class="pb-banner err">Could not read these sheets, so anyone on them is missing: ${s.unread_sheets.map(esc).join(', ')}</div>`;
    }
    html += '<div class="pb-stats">' +
        stat('Present days', s.present_days) +
        stat('Absent days', s.absent_days) +
        stat('OT hours', s.ot_hours) +
        stat('Project filled in', s.auto_filled.length) +
        stat('Need a project', s.present_without_project, s.present_without_project > 0) +
        '</div>';
    if (s.present_without_project > 0) {
        html += `<p class="pb-sub" style="margin:0">Nobody tagged these and they had no project in the last 7 days: set one under <b>Present, no project</b> below.</p>`;
    }

    if (s.missing_workers.length) {
        html += `<p class="pb-sub" style="margin:12px 0 0">Not in this file, so not updated: ${s.missing_workers.map(esc).join(', ')}. If they have left, archive them on the Salary page.</p>`;
    }
    if (s.no_staff_id.length) {
        html += `<div class="pb-banner err">No Staff ID in PagarBook, so their days are skipped: ${s.no_staff_id.map(esc).join(', ')}. Give them a Staff ID there and download the report again.</div>`;
    }
    html += newWorkersHtml(s);
    if (s.status_changes.length) {
        html += `<details class="pb-more"><summary>Present/absent changed by PagarBook (${s.status_changes.length})</summary><ul class="pb-list">` +
            s.status_changes.map(c => `<li><span class="d">${fmtDate(c.date)}</span>${esc(c.name)}: ${c.from || '-'} → ${c.to}${c.project ? ' · ' + esc(c.project) : ''}</li>`).join('') +
            '</ul></details>';
    }
    if (s.auto_filled.length) {
        html += `<details class="pb-more"><summary>Projects filled in from the last tag (${s.auto_filled.length})</summary><ul class="pb-list">` +
            s.auto_filled.map(c => `<li><span class="d">${fmtDate(c.date)}</span>${esc(c.name)} · ${esc(c.project)}</li>`).join('') +
            '</ul></details>';
    }
    if (s.warnings.length) {
        html += `<details class="pb-more"><summary>Notes to check (${s.warnings.length})</summary><ul class="pb-list">` +
            s.warnings.map(w => `<li><span class="d">${fmtDate(w.date)}</span>${esc(w.name)}: ${esc(w.note)}</li>`).join('') +
            '</ul></details>';
    }
    if (s.ignored_staff.length) {
        html += `<p class="pb-sub" style="margin:12px 0 0">Not workers here, not asked about: ` +
            s.ignored_staff.map(x => { const sid = x.split(' ')[0]; return `${esc(x)} <button type="button" class="pb-unignore" data-sid="${esc(sid)}">ask again</button>`; }).join(', ') + '</p>';
    }
    document.getElementById('pbResult').innerHTML = html;
    syncNewWorkerCards();
}

// ---------- New workers found in the file ----------

function options(list, selected, placeholder) {
    return `<option value="">${placeholder}</option>` +
        list.map(v => `<option value="${esc(v)}"${v === selected ? ' selected' : ''}>${esc(v)}</option>`).join('');
}

function newWorkersHtml(s) {
    newWorkers = s.new_workers;
    if (!newWorkers.length) return '';
    const cards = newWorkers.map((w, i) => {
        const matched = new Set(w.matches.map(m => m.worker_id));
        const others = s.unlinked_workers.filter(u => !matched.has(u.worker_id));
        // With a likely match the office must decide; without one, "new" is the
        // safe start. (No optgroups: custom-select.js doesn't show their labels.)
        const who = (w.matches.length ? '<option value="">-- Choose --</option>' : '') +
            '<option value="new">New worker</option>' +
            '<option value="ignore">Not a worker here - don\'t ask again</option>' +
            w.matches.map(m => `<option value="${m.worker_id}">Same person: ${esc(m.name)} (${esc([m.designation, m.team, '₹' + m.rate + '/day', m.monthly_salaried ? 'monthly pay, no OT' : '', m.active ? '' : 'archived'].filter(Boolean).join(', '))})</option>`).join('') +
            others.map(u => `<option value="${u.worker_id}">Already here: ${esc(u.name)}${u.designation || u.team ? ` (${esc([u.designation, u.team].filter(Boolean).join(', '))})` : ''}</option>`).join('');
        return `<div class="pb-new" data-i="${i}">
            <div class="pb-new-head"><b>${esc(w.staff_id)} ${esc(w.name)}</b> <span>${w.present_days} present day${w.present_days === 1 ? '' : 's'}</span></div>
            <div class="pb-new-fields">
                <label>Who is this?<select class="select-input nw-who">${who}</select></label>
                <label class="nw-pay">Designation<select class="select-input nw-designation">${options(DESIGNATIONS, '', 'Select')}</select></label>
                <label class="nw-pay">Team<select class="select-input nw-team">${options(teams, w.team, 'Select')}</select></label>
                <label class="nw-pay">Daily rate (₹)<input type="number" class="select-input nw-rate" min="1" step="50" inputmode="numeric"></label>
            </div>
            <div class="pb-new-err" role="alert"></div>
        </div>`;
    }).join('');
    return `<div class="pb-newbox">
        <h3>New in this file (${newWorkers.length})</h3>
        <p class="pb-sub">Their days were skipped. Once you add them, the file is applied again by itself. Someone already in our app under another spelling: pick them, so they aren't added twice. Only once per person.</p>
        ${cards}
        <button class="btn btn-primary" id="pbAddWorkersBtn" type="button">Add ${newWorkers.length === 1 ? 'this worker' : `these ${newWorkers.length} workers`}</button>
        <div class="pb-new-err" id="pbNewErr" role="alert"></div>
    </div>`;
}

// Linking to an existing worker keeps their pay and team, so hide those fields.
// 'select.' matters: custom-select.js copies the class onto its trigger button.
function syncNewWorkerCards() {
    document.querySelectorAll('.pb-new').forEach(c => {
        const who = c.querySelector('select.nw-who').value;
        c.querySelectorAll('.nw-pay').forEach(f => { f.style.display = who === 'new' ? '' : 'none'; });
    });
}

async function addWorkers() {
    const btn = document.getElementById('pbAddWorkersBtn');
    const cards = Array.from(document.querySelectorAll('.pb-new'));
    const setErr = (card, msg) => { card.querySelector('.pb-new-err').textContent = msg || ''; };
    let ok = true;
    const workers = cards.map(c => {
        const w = newWorkers[+c.dataset.i];
        const who = c.querySelector('select.nw-who').value;
        const item = { staff_id: w.staff_id, name: w.name };
        let err = '';
        if (!who) {
            err = 'Choose who this is.';
        } else if (who === 'ignore') {
            item.ignore = true;
        } else if (who !== 'new') {
            item.worker_id = +who;
        } else {
            item.designation = c.querySelector('select.nw-designation').value;
            item.team = c.querySelector('select.nw-team').value;
            item.base_salary_per_day = c.querySelector('.nw-rate').value;
            if (!item.designation || !item.team || !(+item.base_salary_per_day > 0)) err = 'Fill in designation, team and daily rate.';
        }
        setErr(c, err);
        if (err) ok = false;
        return item;
    });
    const boxErr = document.getElementById('pbNewErr');
    boxErr.textContent = '';
    if (!ok) return;

    btn.disabled = true;
    try {
        const res = await fetch('/api/pagarbook/workers', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ workers }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
            cards.forEach(c => setErr(c, (data.errors || {})[newWorkers[+c.dataset.i].staff_id]));
            boxErr.textContent = data.error || 'Could not add the workers.';
            return;
        }
        await apply();  // same file, now with their days included
    } catch (e) {
        boxErr.textContent = 'Could not reach the server. Try again.';
    } finally {
        btn.disabled = false;
    }
}

async function apply() {
    const btn = document.getElementById('pbApplyBtn');
    btn.disabled = true; btn.textContent = 'Uploading…';
    try {
        const s = await send('/api/pagarbook/apply');
        renderSummary(s);
        loadChecks();
        if (window.guideAfterUpload) window.guideAfterUpload();
    } catch (e) {
        document.getElementById('pbResult').innerHTML = `<div class="pb-banner err">${esc(e.message)}</div>`;
    } finally {
        btn.disabled = !pbFile; btn.textContent = 'Upload again';
    }
}

async function unignore(sid) {
    await fetch('/api/pagarbook/ignored/' + encodeURIComponent(sid), { method: 'DELETE' }).catch(() => {});
    if (pbFile) apply();
}

// ---------- Daily checks ----------

async function loadChecks() {
    try {
        const res = await fetch('/api/pagarbook/checks');
        checks = await res.json();
    } catch (e) {
        checks = { no_project: [], no_punch: [], not_uploaded: [] };
    }
    for (const k of ['no_project', 'no_punch', 'not_uploaded']) {
        const n = (checks[k] || []).length;
        document.getElementById('cnt_' + k).textContent = n ? `(${n})` : '';
    }
    const last = checks.last_upload;
    document.getElementById('pbLast').textContent = last
        ? `Last upload: ${last.filename} · ${fmtDate(last.date_from)} to ${fmtDate(last.date_to)} · uploaded ${last.created_at_ist || ''}`
        : 'No upload yet.';
    renderChecks();
}

function currentRows() {
    return currentTab === 'day' ? dayRows : (checks[currentTab] || []);
}

// The two lists where ticking rows sets their project.
function isSelectable() {
    return currentTab === 'no_project' || currentTab === 'day';
}

async function loadDay() {
    const date = document.getElementById('pbDayDate').value;
    dayRows = [];
    let error = '';
    if (date) {
        try {
            const res = await fetch('/api/pagarbook/day/' + date);
            const data = await res.json();
            if (res.ok) dayRows = data; else error = data.error;
        } catch (e) { error = 'Could not load that day.'; }
    }
    // The office may have moved on while this was loading.
    if (currentTab !== 'day' || document.getElementById('pbDayDate').value !== date) return;
    renderChecks();
    if (error) alertBanner(error);
}

function renderChecks() {
    const rows = currentRows();
    document.getElementById('pbCheckHelp').textContent = HELP[currentTab];
    document.getElementById('pbDayPick').style.display = currentTab === 'day' ? '' : 'none';
    const box = document.getElementById('pbCheckList');
    if (!rows.length) {
        const empty = currentTab !== 'day' ? 'Nothing here. ✓'
            : document.getElementById('pbDayDate').value ? 'Nobody was present on this day.' : 'Pick a date above.';
        box.innerHTML = `<div class="pb-empty">${empty}</div>`;
        updateAssignBar();
        return;
    }
    // Grouped by day: a gang usually goes to one site, so "tick the whole day"
    // then pick the project is the common case.
    const selectable = isSelectable();
    const byDate = {};
    rows.forEach((r, i) => (byDate[r.date] = byDate[r.date] || []).push([r, i]));
    box.innerHTML = Object.keys(byDate).sort().reverse().map(d => {
        const items = byDate[d].map(([r, i]) => {
            const punch = r.punch_in ? `${esc(r.punch_in)}–${esc(r.punch_out || '?')}` : '';
            const proj = r.project ? esc(r.project) + (r.auto ? ' (filled in)' : '') : (currentTab === 'day' ? 'No project' : '');
            const meta = [punch, proj, r.supervisor ? esc(r.supervisor) : ''].filter(Boolean).join(' · ');
            return selectable
                ? `<label class="pb-check-row"><input type="checkbox" data-i="${i}" data-d="${d}"><span class="n">${esc(r.name)}</span><span class="m">${meta}</span></label>`
                : `<div class="pb-check-row" style="cursor:default"><span class="n">${esc(r.name)}</span><span class="m">${meta}</span></div>`;
        }).join('');
        const head = selectable
            ? `<label class="pb-day"><input type="checkbox" data-day="${d}"> ${fmtDate(d)} <span>(${byDate[d].length})</span></label>`
            : `<div class="pb-day">${fmtDate(d)} <span>(${byDate[d].length})</span></div>`;
        return `<div class="pb-daygroup">${head}${items}</div>`;
    }).join('');
    updateAssignBar();
}

// The project bar floats at the bottom of the screen while rows are ticked.
function updateAssignBar() {
    const n = isSelectable() ? document.querySelectorAll('#pbCheckList input[data-i]:checked').length : 0;
    document.getElementById('pbAssign').style.display = n ? '' : 'none';
    document.getElementById('pbAssignLabel').textContent = `Project for the ${n} ticked row${n === 1 ? '' : 's'}`;
    document.querySelector('.pb-wrap').classList.toggle('has-bar', n > 0);
}

async function assignProject() {
    const project = document.getElementById('entryProject').value;
    const ticked = Array.from(document.querySelectorAll('#pbCheckList input[data-i]:checked'))
        .map(b => currentRows()[+b.dataset.i]);
    if (!project) { alertBanner('Pick the project from the list.'); return; }
    if (!ticked.length) { alertBanner('Tick at least one row.'); return; }
    const res = await fetch('/api/pagarbook/assign-project', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ project, items: ticked.map(r => ({ worker_id: r.worker_id, date: r.date })) }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) { alertBanner(data.error || 'Could not save.'); return; }
    // Clear the picker: a leftover project is easily set on the next rows too.
    document.getElementById('entryProject').value = '';
    document.getElementById('projectSearch').value = '';
    await loadChecks();
    if (currentTab === 'day') await loadDay();
}

function alertBanner(msg) {
    document.getElementById('pbCheckHelp').innerHTML = `<span style="color:var(--danger-text);font-weight:600">${esc(msg)}</span>`;
}

// ---------- Project picker (same registry as the supervisors' screen) ----------

async function loadProjects() {
    try {
        const res = await fetch('/api/projects/registry');
        const data = await res.json();
        projects = res.ok && Array.isArray(data.projects) ? data.projects.map(p => p.value) : [];
    } catch (e) { projects = []; }
}

async function loadTeams() {
    try {
        const res = await fetch('/api/teams');
        teams = res.ok ? await res.json() : [];
    } catch (e) { teams = []; }
}

function setupCombo(inputId = 'projectSearch', hiddenId = 'entryProject', listId = 'projectComboList') {
    const input = document.getElementById(inputId);
    const hidden = document.getElementById(hiddenId);
    const list = document.getElementById(listId);
    const render = () => {
        const q = input.value.trim().toLowerCase();
        const hits = projects.filter(p => p.toLowerCase().includes(q)).slice(0, 50);
        list.innerHTML = hits.length
            ? hits.map(p => `<div class="combo-option" role="option" data-value="${esc(p)}">${esc(p)}</div>`).join('')
            : '<div class="combo-empty">No matching projects.</div>';
        list.style.display = '';
        input.setAttribute('aria-expanded', 'true');
    };
    input.addEventListener('focus', render);
    input.addEventListener('input', () => { hidden.value = ''; render(); });
    list.addEventListener('mousedown', e => {
        const opt = e.target.closest('.combo-option');
        if (!opt) return;
        e.preventDefault();
        hidden.value = opt.dataset.value;
        input.value = opt.dataset.value;
        list.style.display = 'none';
        input.setAttribute('aria-expanded', 'false');
    });
    input.addEventListener('blur', () => {
        list.style.display = 'none';
        input.setAttribute('aria-expanded', 'false');
        if (!hidden.value) input.value = '';
    });
}

document.addEventListener('DOMContentLoaded', () => {
    const fileInput = document.getElementById('pbFile');
    const drop = document.getElementById('pbDrop');
    fileInput.addEventListener('change', () => setFile(fileInput.files[0]));
    ['dragenter', 'dragover'].forEach(t => drop.addEventListener(t, e => { e.preventDefault(); drop.classList.add('drag'); }));
    ['dragleave', 'drop'].forEach(t => drop.addEventListener(t, e => { e.preventDefault(); drop.classList.remove('drag'); }));
    drop.addEventListener('drop', e => { if (e.dataTransfer.files[0]) setFile(e.dataTransfer.files[0]); });
    document.getElementById('pbApplyBtn').addEventListener('click', apply);
    document.getElementById('pbAssignBtn').addEventListener('click', assignProject);
    document.getElementById('pbCheckList').addEventListener('change', e => {
        const d = e.target.dataset.day;
        if (d) document.querySelectorAll(`#pbCheckList input[data-d="${d}"]`).forEach(b => { b.checked = e.target.checked; });
        updateAssignBar();
    });
    document.querySelectorAll('.pb-tab').forEach(t => t.addEventListener('click', () => {
        document.querySelectorAll('.pb-tab').forEach(x => x.classList.toggle('active', x === t));
        currentTab = t.dataset.k;
        if (currentTab === 'day') loadDay(); else renderChecks();
    }));
    document.getElementById('pbDayDate').addEventListener('change', loadDay);
    const result = document.getElementById('pbResult');
    result.addEventListener('click', e => {
        if (e.target.id === 'pbAddWorkersBtn') addWorkers();
        if (e.target.classList.contains('pb-unignore')) unignore(e.target.dataset.sid);
    });
    result.addEventListener('change', e => { if (e.target.classList.contains('nw-who')) syncNewWorkerCards(); });
    setupCombo();
    window.pbReady = Promise.all([loadProjects(), loadTeams()]);
    loadChecks();
});
