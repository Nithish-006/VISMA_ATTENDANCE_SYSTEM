// Tag Projects page — supervisor-driven flow
//
// Since 2026-12 workers face-punch in PagarBook, and present/absent + OT come
// only from the office's daily Muster Roll upload (/pagarbook). A supervisor
// here only says WHERE each worker is:
//   pick supervisor -> pick project + work -> tick workers -> Add -> Save.
// Project and work stay selected after Add, so tagging a whole gang is quick.
// Only workers on PagarBook face punch (with a Staff ID) are listed; new ones
// arrive from the office's upload, never from here. Each tagged row shows the
// punch once an upload has covered that day.
// A day with nothing tagged yet opens with the supervisor's last crew filled in
// as a draft: nothing is stored until Save.
// Tagging targets today, with a one-day buffer (Today/Yesterday); the backend
// rejects older dates.

let supervisors = [];
let selectedSupervisorId = null;
let allWorkers = [];                  // from /api/labours
let projectsList = [];                // [{id, value}] from the live VISMA registry
let projectValues = new Set();        // canonical "{id} - {stem_name}" strings, for validation
let projectRegistryError = null;      // message when the registry DB is unreachable
let projectRegistryStale = false;     // true when serving a cached (not live) list
let comboActiveIndex = -1;            // highlighted option in the open list
let othersTagged = new Map();         // worker_id -> {project, supervisor}: tagged that day by someone else
let absentIds = new Set();            // untagged workers PagarBook already marked absent that day
let previousCrew = null;              // {date, workers}: the last crew, while `entries` is a draft of it
let editingId = null;                 // worker whose tag is open in the form (it stays in the list)
let initialPersistedIds = new Set();  // workers this supervisor already had saved for the selected day
let entries = [];                     // working list: {worker_id, name, role, work, project, pb_state, punch_in, saved, take_over}
let markDateStr = '';                 // the day being marked (today or yesterday)

document.addEventListener('DOMContentLoaded', async function () {
    markDateStr = isoForDaysAgo(0);
    updateMarkDateLabel(0);

    document.querySelectorAll('#markDayToggle .day-btn').forEach(btn => {
        btn.addEventListener('click', () => onMarkDayChange(btn));
    });

    await Promise.all([loadSupervisors(), loadWorkers(), loadProjects()]);

    document.getElementById('supervisorSelect').addEventListener('change', onSupervisorChange);
    // Office only: supervisors don't get this button.
    document.getElementById('addSupervisorBtn')?.addEventListener('click', openSupervisorModal);
    document.getElementById('supervisorForm').addEventListener('submit', addSupervisor);
    document.getElementById('addEntryBtn').addEventListener('click', addEntry);
    document.getElementById('cancelEditBtn').addEventListener('click', stopEditing);
    document.getElementById('crewMovedBtn').addEventListener('click', crewMoved);
    document.getElementById('crewCheckBtn').addEventListener('click', () => {
        document.querySelector('.marked-list-header').scrollIntoView({ behavior: 'smooth', block: 'center' });
    });
    document.getElementById('finishBtn').addEventListener('click', finishAttendance);
    initProjectCombo();

    // Tick / untick a worker card (event delegation: the list is re-rendered).
    document.getElementById('entryWorkers').addEventListener('change', (e) => {
        const box = e.target.closest('input[type=checkbox]');
        if (box) box.closest('.worker-check').classList.toggle('checked', box.checked);
    });

    document.getElementById('supervisorModal').addEventListener('click', function (e) {
        if (e.target === this) closeSupervisorModal();
    });
});

// Today's IST calendar date as a Date anchored at local midnight, regardless of
// the browser's actual timezone. Attendance is always reckoned in IST (the
// backend agrees), so day math here must not drift with the viewer's locale.
// Only the date matters for marking, so we don't carry a time component.
function istNow() {
    // en-CA formats as YYYY-MM-DD for the requested zone.
    const ymd = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Kolkata',
        year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(new Date());
    return new Date(`${ymd}T00:00:00`);
}

// Date string (YYYY-MM-DD) for `n` days ago in IST, matching how the rest of the
// app derives "today" so today/yesterday stay consistent with each other.
function isoForDaysAgo(n) {
    const d = istNow();
    d.setDate(d.getDate() - n);
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
}

function updateMarkDateLabel(offset) {
    const d = istNow();
    d.setDate(d.getDate() - offset);
    const days = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
    const prefix = offset === 0 ? 'Today' : 'Yesterday';
    const label = document.getElementById('markDateLabel');
    if (label) label.textContent = `${prefix} — ${days[d.getDay()]}, ${formatDMY(isoForDaysAgo(offset))}`;
}

async function onMarkDayChange(btn) {
    document.querySelectorAll('#markDayToggle .day-btn').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');

    const offset = parseInt(btn.dataset.offset) || 0;
    markDateStr = isoForDaysAgo(offset);
    updateMarkDateLabel(offset);

    // Re-sync the roster/entries for the newly selected day.
    if (selectedSupervisorId) {
        await loadRoster();
        resetEntryForm();
    }
}

// ============================================
// DATA LOADING
// ============================================

async function loadSupervisors() {
    try {
        const res = await fetch('/api/supervisors');
        supervisors = await res.json();
    } catch (e) {
        supervisors = [];
        console.error('Failed to load supervisors:', e);
    }
    populateSupervisorSelect();
}

async function loadWorkers() {
    try {
        const res = await fetch('/api/labours');
        allWorkers = await res.json();
    } catch (e) {
        allWorkers = [];
        console.error('Failed to load workers:', e);
    }
}

// Load the selectable projects live from the shared VISMA registry. On failure
// we surface a clear error (and keep whatever was last loaded) — we never fall
// back to free text.
async function loadProjects() {
    try {
        const res = await fetch('/api/projects/registry');
        const data = await res.json().catch(() => ({}));

        if (res.ok) {
            projectsList = Array.isArray(data.projects) ? data.projects : [];
            projectValues = new Set(projectsList.map(p => p.value));
            projectRegistryStale = !!data.stale;
            projectRegistryError = null;
        } else {
            // 503 with no cache available: registry truly unreachable.
            projectRegistryError = data.error || 'Project registry unavailable.';
            if (!projectsList.length) projectValues = new Set();
        }
    } catch (e) {
        projectRegistryError = 'Could not reach the project registry.';
        console.error('Failed to load projects:', e);
    }
    updateProjectComboState();
}

function populateSupervisorSelect() {
    const sel = document.getElementById('supervisorSelect');
    const current = selectedSupervisorId;
    sel.innerHTML = '<option value="">-- Select supervisor --</option>' +
        supervisors.map(s => `<option value="${s.id}">${escapeHtml(s.name)}</option>`).join('');
    if (current && supervisors.some(s => s.id === current)) {
        sel.value = current;
    }
}

// ============================================
// SUPERVISOR SELECTION + ROSTER
// ============================================

async function onSupervisorChange() {
    const sel = document.getElementById('supervisorSelect');
    selectedSupervisorId = sel.value ? parseInt(sel.value) : null;
    const component = document.getElementById('markComponent');

    if (!selectedSupervisorId) {
        component.style.display = 'none';
        entries = [];
        return;
    }

    component.style.display = 'block';
    await loadRoster();
    resetEntryForm();
}

async function loadRoster() {
    const day = markDateStr;
    const supervisorId = selectedSupervisorId;
    let data = null;
    try {
        const res = await fetch(`/api/attendance/day-roster/${day}?supervisor_id=${supervisorId}`);
        if (res.ok) data = await res.json();
    } catch (e) {
        console.error('Failed to load roster:', e);
    }
    // The day or supervisor was switched meanwhile: that load owns the list.
    if (day !== markDateStr || supervisorId !== selectedSupervisorId) return;

    // Never keep the previous day's list on screen: Save would store it here.
    entries = [];
    previousCrew = null;
    editingId = null;
    othersTagged = new Map(((data && data.others) || []).map(o => [o.worker_id, o]));
    absentIds = new Set((data && data.absent) || []);
    if (data) {
        entries = data.marked_by_supervisor.map(r => ({
            worker_id: r.worker_id,
            name: r.name,
            role: r.role || '',
            work: r.work || '',
            project: r.project || '',
            pb_state: r.pb_state || null,
            punch_in: r.punch_in || null,
            saved: true
        }));
    }
    initialPersistedIds = new Set(entries.map(e => e.worker_id));
    if (data && data.previous) fillPreviousCrew(data.previous);
    document.getElementById('finishBtn').disabled = !data;

    updateEditMode();
    populateWorkerSelect();
    updateProjectComboState();
    renderEntries();
    if (!data) showMessage('Could not load this day. Check the connection and pick the day again.', 'error');
}

// Start an untouched day from the supervisor's last crew. Anyone tagged by
// someone else, marked absent, or whose project is no longer on the list is
// left out, so the draft only holds rows that can be saved as they stand.
function fillPreviousCrew(previous) {
    const crew = previous.workers.filter(w => !othersTagged.has(w.worker_id) &&
        !absentIds.has(w.worker_id) && projectValues.has(w.project));
    if (!crew.length) return;
    previousCrew = { date: previous.date, workers: crew };
    entries = crew.map(w => ({ ...w, pb_state: null, punch_in: null, saved: false }));
}

// Same people, new site: empty the draft and leave the crew ticked, so only
// the project has to be picked.
function crewMoved() {
    const ids = new Set(entries.filter(e => !e.saved).map(e => e.worker_id));
    const works = new Set(entries.filter(e => !e.saved).map(e => e.work || ''));
    entries = entries.filter(e => e.saved);
    previousCrew = null;
    stopEditing();
    renderEntries();
    document.querySelectorAll('#entryWorkers input[type=checkbox]').forEach(box => {
        if (ids.has(parseInt(box.value))) tickWorker(box);
    });
    if (works.size === 1) setWorkValue([...works][0]);
    showMessage('Pick the new project, then press Add.', 'success');
    document.querySelector('.mark-entry-card').scrollIntoView({ behavior: 'smooth', block: 'center' });
}

function tickWorker(box) {
    box.checked = true;
    box.closest('.worker-check').classList.add('checked');
}

// The tickable worker list: everyone on PagarBook face punch who isn't in this
// list yet. Workers someone else tagged come last, with who and where, and can
// be taken over; workers PagarBook marked absent are shown but not tickable.
// While a tag is being edited, only that worker is listed. The designation
// under each name is the worker's fixed role, copied into the entry on Add.
function populateWorkerSelect() {
    const box = document.getElementById('entryWorkers');
    if (editingId !== null) {
        const e = entries.find(x => x.worker_id === editingId);
        box.innerHTML = workerCard(e.worker_id, e.name, e.role, '', 'checked disabled');
        return;
    }
    const mine = new Set(entries.map(e => e.worker_id));
    const available = allWorkers.filter(w => w.pagarbook_staff_id && !mine.has(w.worker_id));
    if (!available.length) {
        box.innerHTML = '<div class="empty-state">Everyone on face punch is already in your list for this day.</div>';
        return;
    }
    const rank = w => othersTagged.has(w.worker_id) ? 1 : absentIds.has(w.worker_id) ? 2 : 0;
    box.innerHTML = available.slice().sort((a, b) => rank(a) - rank(b)).map(w => {
        const other = othersTagged.get(w.worker_id);
        const absent = !other && absentIds.has(w.worker_id);
        return workerCard(w.worker_id, w.name, w.designation || '',
            other ? `With ${other.supervisor} · ${other.project}` : absent ? 'No punch this day' : '',
            absent ? 'disabled' : '');
    }).join('');
}

function workerCard(id, name, designation, note, attrs) {
    const cls = (attrs.includes('checked') ? ' checked' : '') + (note ? ' taken' : '');
    return `
        <label class="worker-check${cls}">
            <input type="checkbox" value="${id}" data-name="${escapeAttr(name)}"
                   data-designation="${escapeAttr(designation)}" ${attrs}>
            <span><span class="wc-name">${escapeHtml(name)}</span>
                  <span class="wc-role">${escapeHtml(designation)}</span>
                  ${note ? `<span class="wc-note">${escapeHtml(note)}</span>` : ''}</span>
        </label>`;
}

// ============================================
// PROJECT COMBOBOX (searchable, selection-only)
//
// A text input filters the live registry list; a value is only committed by
// picking a list item (click / Enter). The hidden #entryProject holds the
// canonical "{id} - {stem_name}" string. Typing never stores free text.
// ============================================

function initProjectCombo() {
    const search = document.getElementById('projectSearch');
    const combo = document.getElementById('projectCombo');

    // Note element for stale / unavailable messages.
    const note = document.createElement('div');
    note.id = 'projectComboNote';
    note.className = 'combo-note';
    note.style.display = 'none';
    combo.appendChild(note);

    search.addEventListener('focus', () => openProjectList());
    search.addEventListener('input', () => {
        // Any edit invalidates a prior selection until a list item is chosen.
        setProjectValue('');
        openProjectList();
    });
    search.addEventListener('keydown', onProjectComboKeydown);

    // Delegated selection — mousedown fires before the input's blur so the
    // pick lands before the list would otherwise close.
    document.getElementById('projectComboList').addEventListener('mousedown', (e) => {
        const opt = e.target.closest('.combo-option');
        if (!opt) return;
        e.preventDefault();
        selectProject(opt.dataset.value);
    });

    // Close when clicking outside the combo.
    document.addEventListener('click', (e) => {
        if (!combo.contains(e.target)) closeProjectList(true);
    });

    updateProjectComboState();
}

// Reflect registry availability in the combo: disable + message when the
// registry is unreachable with nothing cached; subtle note when stale.
function updateProjectComboState() {
    const search = document.getElementById('projectSearch');
    const note = document.getElementById('projectComboNote');
    if (!search || !note) return;

    const unavailable = !!projectRegistryError && projectsList.length === 0;

    search.disabled = unavailable;
    search.placeholder = unavailable ? 'Project registry unavailable' : '-- Select project --';

    if (unavailable) {
        note.textContent = projectRegistryError;
        note.className = 'combo-note error';
        note.style.display = 'block';
    } else if (projectRegistryError) {
        note.textContent = 'Registry unreachable — showing last cached list.';
        note.className = 'combo-note error';
        note.style.display = 'block';
    } else if (projectRegistryStale) {
        note.textContent = 'Showing cached project list.';
        note.className = 'combo-note';
        note.style.display = 'block';
    } else {
        note.style.display = 'none';
    }
}

function openProjectList() {
    if (document.getElementById('projectSearch').disabled) return;
    renderProjectOptions();
    document.getElementById('projectComboList').style.display = 'block';
    document.getElementById('projectSearch').setAttribute('aria-expanded', 'true');
}

// resetText: when true, snap the search box back to the selected value (or
// blank) so a half-typed, uncommitted query never lingers on screen.
function closeProjectList(resetText) {
    const list = document.getElementById('projectComboList');
    list.style.display = 'none';
    comboActiveIndex = -1;
    document.getElementById('projectSearch').setAttribute('aria-expanded', 'false');
    if (resetText) {
        const selected = document.getElementById('entryProject').value;
        document.getElementById('projectSearch').value = selected;
    }
}

function filteredProjects() {
    const q = document.getElementById('projectSearch').value.trim().toLowerCase();
    if (!q) return projectsList;
    return projectsList.filter(p => p.value.toLowerCase().includes(q));
}

function renderProjectOptions() {
    const list = document.getElementById('projectComboList');
    const matches = filteredProjects();
    comboActiveIndex = -1;

    if (projectRegistryError && projectsList.length === 0) {
        list.innerHTML = `<div class="combo-empty error">${escapeHtml(projectRegistryError)}</div>`;
        return;
    }
    if (matches.length === 0) {
        list.innerHTML = '<div class="combo-empty">No matching projects.</div>';
        return;
    }

    list.innerHTML = matches.map((p, i) =>
        `<div class="combo-option" role="option" data-value="${escapeAttr(p.value)}" data-index="${i}">${escapeHtml(p.value)}</div>`
    ).join('');
}

function selectProject(value) {
    setProjectValue(value);
    document.getElementById('projectSearch').value = value;
    closeProjectList(false);
}

// Single source of truth for the committed value (the hidden input).
function setProjectValue(value) {
    document.getElementById('entryProject').value = value || '';
    document.getElementById('projectCombo').classList.remove('is-invalid');
}

function onProjectComboKeydown(e) {
    const list = document.getElementById('projectComboList');
    if (list.style.display === 'none' && ['ArrowDown', 'ArrowUp'].includes(e.key)) {
        openProjectList();
        return;
    }
    const options = Array.from(list.querySelectorAll('.combo-option'));

    if (e.key === 'ArrowDown') {
        e.preventDefault();
        comboActiveIndex = Math.min(comboActiveIndex + 1, options.length - 1);
        highlightActiveOption(options);
    } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        comboActiveIndex = Math.max(comboActiveIndex - 1, 0);
        highlightActiveOption(options);
    } else if (e.key === 'Enter') {
        if (comboActiveIndex >= 0 && options[comboActiveIndex]) {
            e.preventDefault();
            selectProject(options[comboActiveIndex].dataset.value);
        }
    } else if (e.key === 'Escape') {
        closeProjectList(true);
    }
}

function highlightActiveOption(options) {
    options.forEach((o, i) => o.classList.toggle('active', i === comboActiveIndex));
    if (options[comboActiveIndex]) {
        options[comboActiveIndex].scrollIntoView({ block: 'nearest' });
    }
}

function escapeAttr(str) {
    return String(str).replace(/&/g, '&amp;').replace(/"/g, '&quot;');
}

// ============================================
// ENTRY LIST
// ============================================

function addEntry() {
    const work = document.getElementById('entryWork').value;
    const project = document.getElementById('entryProject').value;
    const ticked = Array.from(document.querySelectorAll('#entryWorkers input[type=checkbox]:checked'));

    // A typed-but-not-picked project is not a project: force a pick from the list.
    if (!project) {
        document.getElementById('projectCombo').classList.add('is-invalid');
        showMessage('Please pick the project from the list.', 'error');
        return;
    }
    if (!work) { showMessage('Please choose the work done.', 'error'); return; }

    if (editingId !== null) {
        const e = entries.find(x => x.worker_id === editingId);
        if (e.project !== project || e.work !== work) Object.assign(e, { project, work, saved: false });
        hideMessage();
        stopEditing();
        renderEntries();
        return;
    }
    if (!ticked.length) { showMessage('Tick at least one worker.', 'error'); return; }

    // Moving someone out of another supervisor's list is a choice, not a slip.
    const taking = ticked.map(box => ({ name: box.dataset.name, ...othersTagged.get(parseInt(box.value)) }))
        .filter(t => t.supervisor);
    if (taking.length && !confirmTakeOver(taking)) return;

    ticked.forEach(box => entries.push({
        worker_id: parseInt(box.value),
        name: box.dataset.name,
        // Role is the worker's fixed designation, not a per-day choice.
        role: box.dataset.designation || '',
        work: work,
        project: project,
        pb_state: null,
        punch_in: null,
        saved: false,
        take_over: othersTagged.has(parseInt(box.value))
    }));

    hideMessage();
    // Project and work stay selected: the next gang often goes to the same site.
    populateWorkerSelect();
    renderEntries();
}

function confirmTakeOver(list) {
    return confirm('Already tagged by someone else:\n' +
        list.map(t => `${t.name} - ${t.supervisor}, ${t.project}`).join('\n') +
        '\n\nMove them to your list?');
}

function removeEntry(index) {
    const [gone] = entries.splice(index, 1);
    if (gone && gone.worker_id === editingId) stopEditing(); else populateWorkerSelect();
    renderEntries();
}

// Open a tag in the form. The row stays in the list, so leaving the edit
// unfinished keeps the tag as it was.
function editEntry(index) {
    const e = entries[index];
    editingId = e.worker_id;
    hideMessage();
    updateEditMode();
    populateWorkerSelect();
    renderEntries();

    setWorkValue(e.work || '');
    // Preselect only if the stored value still exists in the registry; a
    // legacy/unmatched value is cleared so the user re-picks a canonical one.
    const known = projectValues.has(e.project) ? e.project : '';
    setProjectValue(known);
    document.getElementById('projectSearch').value = known;

    document.querySelector('.mark-entry-card').scrollIntoView({ behavior: 'smooth', block: 'center' });
}

function stopEditing() {
    editingId = null;
    updateEditMode();
    populateWorkerSelect();
    renderEntries();
}

function updateEditMode() {
    const editing = editingId !== null;
    document.getElementById('addEntryBtn').textContent = editing ? 'Update' : 'Add';
    document.getElementById('cancelEditBtn').style.display = editing ? '' : 'none';
}

function resetEntryForm() {
    setWorkValue('');
    setProjectValue('');
    document.getElementById('projectSearch').value = '';
    closeProjectList(false);
    populateWorkerSelect();
}

// The work <select> is upgraded by custom-select.js; dispatch change so the
// themed control repaints too.
function setWorkValue(v) {
    const sel = document.getElementById('entryWork');
    sel.value = v;
    sel.dispatchEvent(new Event('change', { bubbles: true }));
}

// What PagarBook said about this worker-day. Before the office's upload has
// covered the day there is nothing yet - the tag alone pays nobody.
function punchPill(e) {
    if (!e.saved) return '<span class="status-pill unsaved">Not saved yet</span>';
    if (!e.pb_state) return '<span class="status-pill wait">Waiting for PagarBook</span>';
    if (/^[\d.]+P$/i.test(e.pb_state) || (e.punch_in && e.pb_state !== 'A')) {
        return `<span class="status-pill P">Punched in${e.punch_in ? ' ' + escapeHtml(e.punch_in) : ''}</span>`;
    }
    return '<span class="status-pill A">No punch</span>';
}

function renderEntries() {
    const list = document.getElementById('markedList');
    const count = document.getElementById('markedCount');
    count.textContent = `(${entries.length})`;

    const crewNote = document.getElementById('crewNote');
    const draft = previousCrew && entries.some(e => !e.saved);
    crewNote.style.display = draft ? 'flex' : 'none';
    if (draft) {
        document.getElementById('crewNoteText').textContent =
            `Your crew from ${formatDMY(previousCrew.date)} is filled in: ${entries.filter(e => !e.saved).map(e => e.name).join(', ')}. ` +
            "Remove anyone who isn't with you, then Save.";
    }

    if (entries.length === 0) {
        list.innerHTML = '<div class="empty-state">No workers tagged yet. Pick a project, tick the workers and click Add.</div>';
        return;
    }

    // Work is editable straight from the list; project goes through Edit.
    // The pill shows the PagarBook punch once an upload has covered the day.
    list.innerHTML = entries.map((e, i) => `
        <div class="marked-row${e.worker_id === editingId ? ' editing' : ''}">
            <div class="mr-main">
                <span class="mr-name">${escapeHtml(e.name)}</span>
                <span class="mr-role">${escapeHtml(e.role || '—')}</span>
            </div>
            <div class="mr-inline">
                <label class="mr-inline-field">
                    <span class="mr-inline-label">Work</span>
                    <select class="mr-work-input" onchange="updateEntryWork(${i}, this.value)">
                        ${workOptionsHtml(e.work)}
                    </select>
                </label>
            </div>
            <div class="mr-meta">
                <span class="mr-project" title="Project">${e.project ? escapeHtml(e.project) : 'No project'}</span>
                <span class="mr-pill">${punchPill(e)}</span>
            </div>
            <div class="mr-actions">
                <button class="mr-edit" type="button" onclick="editEntry(${i})">Edit</button>
                <button class="mr-remove" type="button" onclick="removeEntry(${i})" title="Remove">&times;</button>
            </div>
        </div>
    `).join('');
}

// Build <option>s for the inline Work picker, mirroring the entry-form select
// (single source of truth) so the choices never drift apart.
function workOptionsHtml(selected) {
    const src = document.getElementById('entryWork');
    let html = '<option value="">-- Work --</option>';
    if (src) {
        Array.from(src.options).forEach(o => {
            if (!o.value) return;  // skip the form's placeholder
            const sel = o.value === selected ? ' selected' : '';
            html += `<option value="${escapeAttr(o.value)}"${sel}>${escapeHtml(o.value)}</option>`;
        });
    }
    return html;
}

// Inline edits write straight back into `entries`; no re-render (which would
// drop focus / collapse open selects). The committed list is what Finish saves.
function updateEntryWork(index, value) {
    if (!entries[index]) return;
    entries[index].work = value;
    entries[index].saved = false;
    const pill = document.querySelectorAll('#markedList .mr-pill')[index];
    if (pill) pill.innerHTML = punchPill(entries[index]);
}


// ============================================
// SHARE TO WHATSAPP
//
// After Finish, the day's roster is rendered as plain WhatsApp-friendly text the
// supervisor can either copy to the clipboard or one-tap share via wa.me. We do
// not auto-post to any group (no official API supports that and unofficial
// automation risks a ban) — the supervisor picks the group and hits send.
// ============================================

let shareMessageText = '';

function currentSupervisorName() {
    const s = supervisors.find(x => x.id === selectedSupervisorId);
    return s ? s.name : '';
}

// "2026-06-22" -> "22-06-2026", the app-wide display format.
function formatShareDate(dateStr) {
    return formatDMY(dateStr);
}

// Build the plain-text attendance report. *bold* markers render as bold in
// WhatsApp; on any other surface they're harmless asterisks.
function buildAttendanceMessage(list) {
    // Presence and OT are PagarBook's; this is the supervisor's site list.
    const present = list.slice().sort((a, b) => a.name.localeCompare(b.name));

    const lines = [];
    lines.push(`📋 *Sites — ${formatShareDate(markDateStr)}*`);
    const sup = currentSupervisorName();
    if (sup) lines.push(`👷 Supervisor: ${sup}`);
    lines.push('');

    lines.push(`👥 *Workers (${present.length})*`);
    if (present.length) {
        // Group present workers under their project. Workers without a project
        // fall under "No project", listed last; projects otherwise alphabetical.
        const groups = {};
        present.forEach(e => {
            const proj = e.project || 'No project';
            (groups[proj] = groups[proj] || []).push(e);
        });
        const projectNames = Object.keys(groups).sort((a, b) => {
            if (a === 'No project') return 1;
            if (b === 'No project') return -1;
            return a.localeCompare(b);
        });
        projectNames.forEach(proj => {
            lines.push('');
            lines.push(`*${proj}*`);
            groups[proj].forEach((e, i) => {
                const work = e.work ? ` — ${e.work}` : '';
                lines.push(`${i + 1}. ${e.name}${work}`);
            });
        });
    } else {
        lines.push('—');
    }

    return lines.join('\n');
}

function openShareModal(list) {
    shareMessageText = buildAttendanceMessage(list);
    document.getElementById('sharePreview').textContent = shareMessageText;
    document.getElementById('waShareBtn').href = `https://wa.me/?text=${encodeURIComponent(shareMessageText)}`;
    document.getElementById('copyShareBtn').textContent = '📋 Copy';
    document.getElementById('shareModal').style.display = 'flex';
}

function closeShareModal() {
    document.getElementById('shareModal').style.display = 'none';
}

async function copyAttendanceText() {
    const btn = document.getElementById('copyShareBtn');
    const ok = () => { btn.textContent = '✓ Copied!'; setTimeout(() => { btn.textContent = '📋 Copy'; }, 2000); };

    // navigator.clipboard needs a secure context; fall back to execCommand otherwise.
    if (navigator.clipboard && window.isSecureContext) {
        try { await navigator.clipboard.writeText(shareMessageText); ok(); return; }
        catch (e) { /* fall through to legacy path */ }
    }
    const ta = document.createElement('textarea');
    ta.value = shareMessageText;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); ok(); }
    catch (e) { btn.textContent = 'Copy failed'; }
    document.body.removeChild(ta);
}

// Close the share modal when the backdrop is clicked.
document.getElementById('shareModal')?.addEventListener('click', function (e) {
    if (e.target === this) closeShareModal();
});

// ============================================
// COMMIT
// ============================================

async function finishAttendance() {
    if (!selectedSupervisorId) { showMessage('Select a supervisor first.', 'error'); return; }
    if (editingId !== null) { showMessage('Press Update or Cancel on the worker you are editing first.', 'error'); return; }

    const btn = document.getElementById('finishBtn');
    const original = btn.textContent;
    btn.disabled = true;
    btn.textContent = 'Saving...';
    hideMessage();

    try {
        // Save the list first: if someone else has tagged a worker meanwhile,
        // nothing is stored until the supervisor has decided.
        while (entries.length > 0) {
            const records = entries.map(e => ({
                worker_id: e.worker_id,
                date: markDateStr,
                project: e.project || null,
                role: e.role || null,
                work: e.work || null,
                supervisor_id: selectedSupervisorId,
                take_over: !!e.take_over
            }));
            const res = await fetch('/api/attendance', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(records)
            });
            if (res.ok) break;
            const err = await res.json().catch(() => ({}));
            if (res.status !== 409 || !err.conflicts) throw new Error(err.error || 'Failed to save');

            const clash = new Set(err.conflicts.map(x => x.worker_id));
            if (confirmTakeOver(err.conflicts)) {
                entries.forEach(e => { if (clash.has(e.worker_id)) e.take_over = true; });
            } else {
                // They stay with the other supervisor, and are not ours to untag.
                entries = entries.filter(e => !clash.has(e.worker_id));
                clash.forEach(id => initialPersistedIds.delete(id));
                renderEntries();
            }
        }

        // Then untag whoever this supervisor removed from the list. 404/409:
        // already gone, or someone else's by now - nothing left to do.
        const currentIds = new Set(entries.map(e => e.worker_id));
        for (const wid of [...initialPersistedIds].filter(id => !currentIds.has(id))) {
            const res = await fetch(`/api/attendance/${wid}/${markDateStr}?supervisor_id=${selectedSupervisorId}`, { method: 'DELETE' });
            if (!res.ok && res.status !== 404 && res.status !== 409) throw new Error('Could not remove a worker. Press Save again.');
        }

        showMessage(`Saved: ${entries.length} worker(s) tagged.`, 'success');
        window.summaryLoaded = false;

        // Snapshot the saved roster before loadRoster() reassigns `entries`, so
        // the WhatsApp share reflects exactly what was just committed.
        const savedEntries = entries.slice();

        await loadProjects();  // pick up any newly created project
        // Re-sync persisted state for this supervisor. If they cleared the
        // day, don't offer the old crew straight back.
        await loadRoster();
        if (!savedEntries.length && previousCrew) { entries = []; previousCrew = null; populateWorkerSelect(); renderEntries(); }

        // Offer to post the day's attendance to WhatsApp (copy / share as text).
        if (savedEntries.length > 0) openShareModal(savedEntries);
    } catch (e) {
        showMessage(e.message || 'Failed to save.', 'error');
        console.error(e);
    } finally {
        btn.disabled = false;
        btn.textContent = original;
    }
}

// ============================================
// ADD SUPERVISOR
// ============================================

function openSupervisorModal() {
    document.getElementById('supervisorModal').style.display = 'flex';
    setTimeout(() => document.getElementById('newSupervisorName').focus(), 50);
}

function closeSupervisorModal() {
    document.getElementById('supervisorModal').style.display = 'none';
}

async function addSupervisor(e) {
    e.preventDefault();
    const name = document.getElementById('newSupervisorName').value.trim();
    if (!name) return;

    try {
        const res = await fetch('/api/supervisors', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name })
        });
        const data = await res.json();

        if (!res.ok && res.status !== 409) {
            throw new Error(data.error || 'Failed to add supervisor');
        }

        await loadSupervisors();
        // Select the new (or existing) supervisor.
        const match = supervisors.find(s => s.name.toLowerCase() === name.toLowerCase());
        if (match) {
            document.getElementById('supervisorSelect').value = match.id;
            await onSupervisorChange();
        }

        closeSupervisorModal();
        document.getElementById('supervisorForm').reset();
    } catch (err) {
        alert(err.message || 'Error adding supervisor');
        console.error(err);
    }
}

// ============================================
// MESSAGES
// ============================================

function showMessage(text, type) {
    const msg = document.getElementById('message');
    msg.textContent = text;
    msg.className = `message ${type}`;
    msg.style.display = 'block';
}

function hideMessage() {
    const msg = document.getElementById('message');
    if (msg) msg.style.display = 'none';
}
