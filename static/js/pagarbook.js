// PagarBook Upload page (office).
//
// 1. Upload: the Muster Roll is sent to /api/pagarbook/preview (changes
//    nothing) and, after the office has read the summary, the same file to
//    /api/pagarbook/apply.
// 2. Daily checks: present days without a project (assign one here), tagged
//    days PagarBook says were absent, and tags no upload has covered yet.

let pbFile = null;
let checks = { no_project: [], no_punch: [], not_uploaded: [] };
let currentTab = 'no_project';
let projects = [];

const HELP = {
    no_project: 'Punched in, but no supervisor tagged a project. Tick the rows, pick the project and press Set project.',
    no_punch: 'A supervisor tagged these workers, but PagarBook has no punch, so they are absent and unpaid. Ask the supervisor why.',
    not_uploaded: 'Tagged on a past day that no upload has covered yet. Upload a Muster Roll that includes these dates.',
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
    document.getElementById('pbPreviewBtn').disabled = !pbFile;
    document.getElementById('pbApplyBtn').disabled = true;
    document.getElementById('pbResult').innerHTML = '';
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
    if (s.applied) {
        html += `<div class="pb-banner ok">Applied. ${s.days_changed} worker-day(s) updated.</div>`;
    } else {
        html += `<div class="pb-banner info">Checked - nothing saved yet. Read the summary, then press Apply.</div>`;
    }
    html += `<p class="pb-sub" style="margin:12px 0 0">${fmtDate(s.date_from)} to ${fmtDate(s.date_to)} · ${s.workers} workers</p>`;
    html += '<div class="pb-stats">' +
        stat('Present days', s.present_days) +
        stat('Absent days', s.absent_days) +
        stat('OT hours', s.ot_hours) +
        stat('Will change', s.days_changed) +
        stat('Present, no project', s.present_without_project, s.present_without_project > 0) +
        '</div>';

    if (s.unknown_staff.length) {
        html += `<div class="pb-banner err">Not in our app - their days are skipped. Add the worker (with this PagarBook Staff ID) and upload again:<br>${s.unknown_staff.map(esc).join(', ')}</div>`;
    }
    if (s.status_changes.length) {
        html += `<details class="pb-more" open><summary>Present/absent changed by PagarBook (${s.status_changes.length})</summary><ul class="pb-list">` +
            s.status_changes.map(c => `<li><span class="d">${fmtDate(c.date)}</span>${esc(c.name)}: ${c.from || '-'} → ${c.to}${c.project ? ' · ' + esc(c.project) : ''}</li>`).join('') +
            '</ul></details>';
    }
    if (s.warnings.length) {
        html += `<details class="pb-more"><summary>Notes to check (${s.warnings.length})</summary><ul class="pb-list">` +
            s.warnings.map(w => `<li><span class="d">${fmtDate(w.date)}</span>${esc(w.name)}: ${esc(w.note)}</li>`).join('') +
            '</ul></details>';
    }
    if (s.skipped_monthly_staff.length) {
        html += `<p class="pb-sub" style="margin-top:12px">Monthly staff, not handled here: ${s.skipped_monthly_staff.map(esc).join(', ')}</p>`;
    }
    document.getElementById('pbResult').innerHTML = html;
}

async function preview() {
    const btn = document.getElementById('pbPreviewBtn');
    btn.disabled = true; btn.textContent = 'Checking…';
    try {
        const s = await send('/api/pagarbook/preview');
        renderSummary(s);
        document.getElementById('pbApplyBtn').disabled = false;
    } catch (e) {
        document.getElementById('pbResult').innerHTML = `<div class="pb-banner err">${esc(e.message)}</div>`;
    } finally {
        btn.disabled = !pbFile; btn.textContent = 'Check file';
    }
}

async function apply() {
    const btn = document.getElementById('pbApplyBtn');
    btn.disabled = true; btn.textContent = 'Applying…';
    try {
        const s = await send('/api/pagarbook/apply');
        renderSummary(s);
        loadChecks();
    } catch (e) {
        document.getElementById('pbResult').innerHTML = `<div class="pb-banner err">${esc(e.message)}</div>`;
        btn.disabled = false;
    } finally {
        btn.textContent = 'Apply';
    }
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

function renderChecks() {
    const rows = checks[currentTab] || [];
    document.getElementById('pbCheckHelp').textContent = HELP[currentTab];
    const box = document.getElementById('pbCheckList');
    if (!rows.length) {
        box.innerHTML = '<div class="pb-empty">Nothing here. ✓</div>';
        updateAssignBar();
        return;
    }
    // Grouped by day: a gang usually goes to one site, so "tick the whole day"
    // then pick the project is the common case.
    const selectable = currentTab === 'no_project';
    const byDate = {};
    rows.forEach((r, i) => (byDate[r.date] = byDate[r.date] || []).push([r, i]));
    box.innerHTML = Object.keys(byDate).sort().reverse().map(d => {
        const items = byDate[d].map(([r, i]) => {
            const punch = r.punch_in ? `${esc(r.punch_in)}–${esc(r.punch_out || '?')}` : '';
            const meta = [punch, r.project ? esc(r.project) : ''].filter(Boolean).join(' · ');
            return selectable
                ? `<label class="pb-check-row"><input type="checkbox" data-i="${i}" data-d="${d}"><span class="n">${esc(r.name)}</span><span class="m">${meta}</span></label>`
                : `<div class="pb-check-row" style="cursor:default"><span class="n">${esc(r.name)}</span><span class="m">${meta}</span></div>`;
        }).join('');
        const head = selectable
            ? `<label class="pb-day"><input type="checkbox" data-day="${d}"> ${fmtDate(d)} <span>(${byDate[d].length})</span></label>`
            : `<div class="pb-day">${fmtDate(d)} <span>(${byDate[d].length})</span></div>`;
        return `<div class="pb-daygroup">${head}${items}</div>`;
    }).join('');    updateAssignBar();
}

// The project bar floats at the bottom of the screen while rows are ticked.
function updateAssignBar() {
    const n = currentTab === 'no_project' ? document.querySelectorAll('#pbCheckList input[data-i]:checked').length : 0;
    document.getElementById('pbAssign').style.display = n ? '' : 'none';
    document.getElementById('pbAssignLabel').textContent = `Project for the ${n} ticked row${n === 1 ? '' : 's'}`;
    document.querySelector('.pb-wrap').classList.toggle('has-bar', n > 0);
}

async function assignProject() {
    const project = document.getElementById('entryProject').value;
    const ticked = Array.from(document.querySelectorAll('#pbCheckList input[data-i]:checked'))
        .map(b => checks.no_project[+b.dataset.i]);
    if (!project) { alertBanner('Pick the project from the list.'); return; }
    if (!ticked.length) { alertBanner('Tick at least one row.'); return; }
    const res = await fetch('/api/pagarbook/assign-project', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ project, items: ticked.map(r => ({ worker_id: r.worker_id, date: r.date })) }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) { alertBanner(data.error || 'Could not save.'); return; }
    loadChecks();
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

function setupCombo() {
    const input = document.getElementById('projectSearch');
    const hidden = document.getElementById('entryProject');
    const list = document.getElementById('projectComboList');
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
    document.getElementById('pbPreviewBtn').addEventListener('click', preview);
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
        renderChecks();
    }));
    setupCombo();
    loadProjects();
    loadChecks();
});
