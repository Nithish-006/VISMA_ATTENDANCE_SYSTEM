// PagarBook page, guided mode (/pagarbook?guide=1, from the home pop-up).
//
// Walks the office through what the 6 AM upload left for a person, one thing
// at a time: the upload itself if it didn't come in, each new person in
// PagarBook, then each day with present workers but no project. After every
// answer the list is fetched again, so it never goes stale. Once the new
// people are in, the stored file is applied again so their days come in too.

const guide = {
    todo: null,
    skipped: new Set(),   // step keys put off for now
    done: 0,
    addedPeople: false,   // someone was added or linked: re-apply the file
    dayPick: null,        // project chosen for the current day step
};

function gEsc(s) {
    return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function gDate(iso) {
    const d = new Date(iso + 'T00:00:00');
    return d.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long' });
}

function guideSteps(t) {
    const steps = [];
    if (t.upload_missing) steps.push({ key: 'upload', kind: 'upload' });
    t.new_workers.forEach(w => steps.push({ key: 'nw:' + w.staff_id, kind: 'person', w }));
    const byDate = {};
    t.no_project.forEach(r => (byDate[r.date] = byDate[r.date] || []).push(r));
    Object.keys(byDate).sort().forEach(d => steps.push({ key: 'day:' + d, kind: 'day', date: d, rows: byDate[d] }));
    return steps.filter(s => !guide.skipped.has(s.key));
}

async function guideLoad() {
    try {
        const res = await fetch('/api/pagarbook/todo');
        if (!res.ok) throw new Error();
        guide.todo = await res.json();
    } catch (e) {
        guideShell('<div class="pb-banner err">Could not load the list. Check the connection and reload the page.</div>');
        return;
    }
    const steps = guideSteps(guide.todo);
    // New people all answered: bring in their days from this morning's file.
    if (guide.addedPeople && !steps.some(s => s.kind === 'person')) {
        guide.addedPeople = false;
        if (guide.todo.can_reapply) {
            guideShell('<p class="pb-sub">Bringing in their days…</p>');
            await fetch('/api/pagarbook/reapply', { method: 'POST' }).catch(() => {});
            if (typeof loadChecks === 'function') loadChecks();
            return guideLoad();
        }
        guide.note = 'Their days come in with the next 6 AM upload.';
    }
    guideRender(steps);
}

function guideShell(inner) {
    document.getElementById('pbGuide').innerHTML = inner;
}

function guideRender(steps) {
    const box = document.getElementById('pbGuide');
    box.hidden = false;
    if (!steps.length) {
        const left = guide.skipped.size;
        box.innerHTML = `<div class="gd-done">
            <div class="gd-tick" aria-hidden="true">✓</div>
            <h2>${left ? 'That\'s all for now' : 'All done'}</h2>
            <p class="pb-sub">${left ? `${left} put off for later. They'll be here next time.` : 'Nothing from PagarBook needs you today.'}${guide.note ? ' ' + gEsc(guide.note) : ''}</p>
            <div class="gd-actions"><a class="btn btn-primary" href="/">Back to home</a>
            <button class="btn btn-secondary" type="button" id="gdClose">Stay on this page</button></div>
        </div>`;
        return;
    }
    const step = steps[0];
    const total = guide.done + steps.length;
    const n = guide.done + 1;
    const head = `<div class="gd-top">
        <span class="gd-count">${n} of ${total}</span>
        <div class="gd-bar" aria-hidden="true"><span style="width:${Math.round((n - 1) / total * 100)}%"></span></div>
        <button class="gd-link" type="button" id="gdSkip">Skip for now</button>
    </div>`;
    box.innerHTML = head + `<div class="gd-body" data-key="${gEsc(step.key)}">${
        step.kind === 'upload' ? uploadStep() : step.kind === 'person' ? personStep(step.w) : dayStep(step)
    }</div><div class="pb-new-err" id="gdErr" role="alert"></div>`;
    box.dataset.kind = step.kind;
    guide.current = step;
    if (step.kind === 'day') setupCombo('gdProject', 'gdProjectVal', 'gdProjectList');
    window.scrollTo({ top: 0, behavior: 'smooth' });  // the guide is the first thing on the page
}

// ---------- The three kinds of step ----------

function uploadStep() {
    return `<h2>This morning's upload didn't come in</h2>
        <p class="pb-sub">Download the Muster Roll from PagarBook (steps under <b>1 · Upload</b> below) and choose it here. It's saved straight away.</p>
        <button class="btn btn-primary gd-main" type="button" id="gdUpload">Choose the Muster Roll</button>`;
}

function personStep(w) {
    const opt = (val, title, sub) => `<label class="gd-opt"><input type="radio" name="gdWho" value="${gEsc(val)}">
        <span><b>${title}</b>${sub ? `<small>${sub}</small>` : ''}</span></label>`;
    const matches = w.matches.map(m => opt(m.worker_id, `Same person as ${gEsc(m.name)}`,
        gEsc([m.designation, m.team, '₹' + m.rate + '/day', m.active ? '' : 'archived'].filter(Boolean).join(' · ')))).join('');
    const others = (guide.todo.unlinked_workers || []).filter(u => !w.matches.some(m => m.worker_id === u.worker_id));
    return `<h2>New in PagarBook: ${gEsc(w.name)}</h2>
        <p class="pb-sub">Staff ID ${gEsc(w.staff_id)}${w.team ? ' · ' + gEsc(w.team) + ' team' : ''} · ${w.present_days} present day${w.present_days === 1 ? '' : 's'} so far. Who is this?</p>
        <div class="gd-opts">
            ${matches}
            ${opt('new', 'A new worker', 'Fill in the role and day rate')}
            <div class="gd-fields" id="gdNewFields" hidden>
                <label>Designation<select class="select-input" id="gdDesig">${options(DESIGNATIONS, '', 'Select')}</select></label>
                <label>Team<select class="select-input" id="gdTeam">${options(teams, w.team, 'Select')}</select></label>
                <label>Day rate (₹)<input type="number" class="select-input" id="gdRate" min="1" step="50" inputmode="numeric"></label>
            </div>
            ${others.length ? opt('other', 'Someone already here, another spelling', '') +
                `<div class="gd-fields" id="gdOtherFields" hidden><label>Worker<select class="select-input" id="gdOther">
                    <option value="">Select</option>${others.map(u => `<option value="${u.worker_id}">${gEsc(u.name)}${u.designation ? ' (' + gEsc(u.designation) + ')' : ''}</option>`).join('')}
                </select></label></div>` : ''}
            ${opt('ignore', 'Not a worker here', 'Office staff, a visitor… never asked again')}
        </div>
        <button class="btn btn-primary gd-main" type="button" id="gdSavePerson">Save and next</button>`;
}

function dayStep(step) {
    const rows = step.rows.map((r, i) => `<label class="pb-check-row"><input type="checkbox" data-gi="${i}" checked>
        <span class="n">${gEsc(r.name)}</span><span class="m">${r.punch_in ? gEsc(r.punch_in) + '–' + gEsc(r.punch_out || '?') : ''}</span></label>`).join('');
    return `<h2>${gDate(step.date)}: where were they?</h2>
        <p class="pb-sub">${step.rows.length === 1 ? `${gEsc(step.rows[0].name)} punched in, but no supervisor tagged a project. Pick the project.`
            : `These ${step.rows.length} punched in, but no supervisor tagged a project. Pick the project for the ticked names; untick anyone who was elsewhere.`}</p>
        <div class="pb-list gd-rows">${rows}</div>
        <div class="entry-field" style="margin-top:14px">
            <label for="gdProject">Project</label>
            <div class="combo">
                <input type="text" id="gdProject" class="select-input combo-search" placeholder="Type to search projects" autocomplete="off"
                       role="combobox" aria-expanded="false" aria-autocomplete="list">
                <input type="hidden" id="gdProjectVal" value="">
                <div id="gdProjectList" class="combo-list" style="display:none"></div>
            </div>
        </div>
        <button class="btn btn-primary gd-main" type="button" id="gdSaveDay">Set project and next</button>`;
}

// ---------- Answers ----------

function gErr(msg) { document.getElementById('gdErr').textContent = msg || ''; }

async function gPost(url, body) {
    const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error((data.errors && Object.values(data.errors)[0]) || data.error || 'Could not save.');
    return data;
}

async function savePerson(btn) {
    const w = guide.current.w;
    const who = (document.querySelector('input[name="gdWho"]:checked') || {}).value;
    const item = { staff_id: w.staff_id, name: w.name };
    if (!who) return gErr('Choose who this is.');
    if (who === 'ignore') item.ignore = true;
    else if (who === 'new') {
        item.designation = document.getElementById('gdDesig').value;
        item.team = document.getElementById('gdTeam').value;
        item.base_salary_per_day = document.getElementById('gdRate').value;
        if (!item.designation || !item.team || !(+item.base_salary_per_day > 0)) return gErr('Fill in designation, team and day rate.');
    } else if (who === 'other') {
        item.worker_id = +document.getElementById('gdOther').value;
        if (!item.worker_id) return gErr('Pick the worker.');
    } else item.worker_id = +who;
    btn.disabled = true;
    try {
        await gPost('/api/pagarbook/workers', { workers: [item] });
        if (!item.ignore) guide.addedPeople = true;
        guide.done++;
        await guideLoad();
    } catch (e) { gErr(e.message); btn.disabled = false; }
}

async function saveDay(btn) {
    const project = document.getElementById('gdProjectVal').value;
    const rows = guide.current.rows;
    const ticked = Array.from(document.querySelectorAll('.gd-rows input[data-gi]:checked')).map(b => rows[+b.dataset.gi]);
    if (!ticked.length) return gErr('Tick at least one name, or press Skip for now.');
    if (!project) return gErr('Pick the project from the list.');
    btn.disabled = true;
    try {
        await gPost('/api/pagarbook/assign-project', { project, items: ticked.map(r => ({ worker_id: r.worker_id, date: r.date })) });
        // Anyone left unticked is still without a project: their day comes back as its own step.
        if (ticked.length === rows.length) guide.done++;
        if (typeof loadChecks === 'function') loadChecks();
        await guideLoad();
    } catch (e) { gErr(e.message); btn.disabled = false; }
}

// Called by pagarbook.js after a file is applied.
window.guideAfterUpload = function () {
    if (!guide.todo) return;
    if (guide.current && guide.current.kind === 'upload') guide.done++;
    guideLoad();
};

document.addEventListener('DOMContentLoaded', () => {
    if (!new URLSearchParams(location.search).has('guide')) return;
    const box = document.getElementById('pbGuide');
    box.hidden = false;
    guideShell('<p class="pb-sub">Loading…</p>');
    box.addEventListener('click', e => {
        const id = e.target.id;
        if (id === 'gdSkip') { guide.skipped.add(guide.current.key); guideLoad(); }
        else if (id === 'gdUpload') document.getElementById('pbFile').click();
        else if (id === 'gdSavePerson') savePerson(e.target);
        else if (id === 'gdSaveDay') saveDay(e.target);
        else if (id === 'gdClose') { box.hidden = true; history.replaceState(null, '', location.pathname); }
    });
    box.addEventListener('change', e => {
        if (e.target.name === 'gdWho') {
            const nf = document.getElementById('gdNewFields'); if (nf) nf.hidden = e.target.value !== 'new';
            const of = document.getElementById('gdOtherFields'); if (of) of.hidden = e.target.value !== 'other';
            gErr('');
        }
    });
    // Teams and projects load with the page; wait for them before the first step.
    Promise.all([window.pbReady || Promise.resolve()]).then(guideLoad);
});
