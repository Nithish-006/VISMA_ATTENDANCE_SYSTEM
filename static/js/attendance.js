// Tagging page - supervisor-driven flow
//
// Since 2026-12 workers face-punch in PagarBook, and present/absent + OT come
// only from the office's daily Muster Roll upload (/pagarbook). A supervisor
// here only says WHERE each worker is and what they are doing, in one list:
//   pick project -> tick names -> check the work under each name -> Save.
// Ticking a name gives them the picked project and the work they did last; both
// can be changed on their own row. Unticking a saved worker untags them on Save.
// Only workers on PagarBook face punch (with a Staff ID) are listed; new ones
// arrive from the office's upload, never from here.
// A day with nothing tagged yet opens with the supervisor's last crew ticked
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
let lastWork = {};                    // worker_id -> the work they did last, to fill in on tick
let previousCrew = null;              // {date, workers}: the last crew, while `entries` is a draft of it
let savedRows = new Map();            // worker_id -> entry as stored for this supervisor and day
let entries = [];                     // ticked workers: {worker_id, name, role, work, project, status, ot_hours, pb_state, punch_in, saved, take_over}
let rows = [];                        // everyone listed, in a fixed order: {worker_id, name, role}
let rosterLoaded = false;             // false after a failed load: nothing may be saved
let changed = false;                  // the supervisor changed something since the last load
let offerMove = false;                // a project was just picked: offer to move the ticked workers to it
let markDateStr = '';                 // the day being marked (today or yesterday)

// The only work names stored (reports group by them).
const WORKS = ['Fitup', 'Welding', 'Saw Welding', 'Grinding', 'Buffing', 'Plasma Cutting',
    'CNC Plate Cutting', 'Drilling', 'Erection', 'Rafting', 'Painting', 'Loading', 'Unloading'];
// First guess for someone never tagged before; other designations do many jobs.
const USUAL_WORK = { WELDER: 'Welding', FITTER: 'Fitup' };

const LEAVE_WARNING = "Your changes aren't saved. Leave without saving?";

document.addEventListener('DOMContentLoaded', async function () {
    markDateStr = isoForDaysAgo(0);
    updateMarkDateLabel(0);

    document.querySelectorAll('#markDayToggle .day-btn').forEach(btn => {
        btn.addEventListener('click', () => onMarkDayChange(btn));
    });

    await Promise.all([loadSupervisors(), loadWorkers(), loadProjects()]);

    document.getElementById('supervisorSelect').addEventListener('change', onSupervisorChange);
    document.getElementById('shareBtn').addEventListener('click', () => openShareModal(entries));
    // Office only: supervisors don't get this button or its dialog.
    document.getElementById('addSupervisorBtn')?.addEventListener('click', openSupervisorModal);
    document.getElementById('supervisorForm')?.addEventListener('submit', addSupervisor);
    document.getElementById('supervisorModal')?.addEventListener('click', function (e) {
        if (e.target === this) closeSupervisorModal();
    });
    document.getElementById('finishBtn').addEventListener('click', finishAttendance);
    document.getElementById('moveAllBtn').addEventListener('click', moveAll);
    initProjectCombo();

    const sameWork = document.getElementById('sameWork');
    sameWork.innerHTML = optionsHtml(WORKS, '', 'Same work for everyone ticked…');
    sameWork.addEventListener('change', () => setSameWork(sameWork));

    // One listener for the whole list: rows are re-rendered as they change.
    document.getElementById('workerList').addEventListener('change', (e) => {
        const id = parseInt(e.target.closest('.worker-row').dataset.id);
        if (e.target.matches('input[type=checkbox]')) toggleWorker(id, e.target.checked);
        else if (e.target.matches('.wr-work')) updateEntry(id, { work: e.target.value });
        else if (e.target.matches('.wr-project')) updateEntry(id, { project: e.target.value });
    });
    window.addEventListener('beforeunload', (e) => { if (changed) e.preventDefault(); });

    // A supervisor's phone is their own: open on their name next time.
    const remembered = rememberedSupervisor();
    if (remembered) {
        const sel = document.getElementById('supervisorSelect');
        sel.value = remembered;
        sel.dispatchEvent(new Event('change', { bubbles: true }));
    }
});

function rememberedSupervisor() {
    if (!document.getElementById('supervisorSelect').hasAttribute('data-remember')) return null;
    const id = parseInt(localStorage.getItem('tagSupervisor'));
    return supervisors.some(s => s.id === id) ? id : null;
}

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
    if (btn.classList.contains('active') || (changed && !confirm(LEAVE_WARNING))) return;
    document.querySelectorAll('#markDayToggle .day-btn').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');

    const offset = parseInt(btn.dataset.offset) || 0;
    markDateStr = isoForDaysAgo(offset);
    updateMarkDateLabel(offset);

    // Re-sync the roster/entries for the newly selected day.
    if (selectedSupervisorId) {
        hideMessage();
        await loadRoster();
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
    sel.innerHTML = '<option value="">-- Select --</option>' +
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
    const picked = sel.value ? parseInt(sel.value) : null;
    if (picked === selectedSupervisorId) return;
    if (changed && !confirm(LEAVE_WARNING)) {
        sel.value = selectedSupervisorId || '';
        sel.dispatchEvent(new Event('change', { bubbles: true }));  // repaints the themed control
        return;
    }
    selectedSupervisorId = picked;
    hideMessage();
    document.getElementById('markComponent').style.display = picked ? 'block' : 'none';
    if (!picked) {
        entries = [];
        savedRows = new Map();
        changed = false;
        updateSaveBar();
        return;
    }
    if (sel.hasAttribute('data-remember')) localStorage.setItem('tagSupervisor', picked);
    await loadRoster();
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
    rosterLoaded = !!data;
    changed = false;
    offerMove = false;
    previousCrew = null;
    othersTagged = new Map(((data && data.others) || []).map(o => [o.worker_id, o]));
    absentIds = new Set((data && data.absent) || []);
    lastWork = (data && data.last_work) || {};
    entries = ((data && data.marked_by_supervisor) || []).map(r => ({
        worker_id: r.worker_id,
        name: r.name,
        role: r.role || '',
        work: r.work || '',
        project: r.project || '',
        status: r.status,
        ot_hours: r.ot_hours || 0,
        pb_state: r.pb_state || null,
        punch_in: r.punch_in || null,
        saved: true
    }));
    savedRows = new Map(entries.map(e => [e.worker_id, { ...e }]));
    if (data && data.previous) fillPreviousCrew(data.previous);

    // Everyone on one site: that is the project for the next tick too.
    const projects = new Set(entries.map(e => e.project));
    const common = projects.size === 1 ? [...projects][0] : '';
    setProjectValue(projectValues.has(common) ? common : '');
    closeProjectList(true);

    buildRows();
    updateProjectComboState();
    renderAll();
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

// ============================================
// WORKER LIST
// ============================================

// Fixed while the day is open, so a row never jumps when it is ticked: this
// supervisor's crew, then everyone free, then workers with someone else, then
// workers PagarBook marked absent (shown, but not tickable).
function buildRows() {
    if (!rosterLoaded) { rows = []; return; }
    const mine = entries.map(({ worker_id, name, role }) => ({ worker_id, name, role }));
    const ids = new Set(mine.map(r => r.worker_id));
    const rank = r => othersTagged.has(r.worker_id) ? 1 : absentIds.has(r.worker_id) ? 2 : 0;
    const rest = allWorkers.filter(w => w.pagarbook_staff_id && !ids.has(w.worker_id))
        .map(w => ({ worker_id: w.worker_id, name: w.name, role: w.designation || '' }))
        .sort((a, b) => rank(a) - rank(b));
    rows = mine.concat(rest);
}

const entryFor = id => entries.find(e => e.worker_id === id);

function renderAll() {
    document.getElementById('workerList').innerHTML = rows.length
        ? rows.map(rowHtml).join('')
        : '<div class="empty-state">No workers to show.</div>';
    updateAround();
}

function renderRow(id) {
    const old = document.querySelector(`.worker-row[data-id="${id}"]`);
    if (old) old.outerHTML = rowHtml(rows.find(r => r.worker_id === id));
    updateAround();
}

function rowHtml(r) {
    const e = entryFor(r.worker_id);
    const other = othersTagged.get(r.worker_id);
    const absent = !e && !other && absentIds.has(r.worker_id);
    const note = e ? '' : other ? `With ${other.supervisor} · ${other.project}`
        : absent ? 'No punch this day'
        : savedRows.has(r.worker_id) ? 'Will be removed when you save' : '';
    const id = r.worker_id;
    return `
        <div class="worker-row${e ? ' on' : ''}${absent ? ' off' : ''}" data-id="${id}">
            <label class="wr-head">
                <input type="checkbox"${e ? ' checked' : ''}${absent ? ' disabled' : ''}>
                <span class="wr-who">
                    <span class="wr-name">${escapeHtml(r.name)}</span>
                    <span class="wr-role">${escapeHtml(r.role)}</span>
                    ${note ? `<span class="wr-note">${escapeHtml(note)}</span>` : ''}
                </span>
                ${e ? statusPill(e) : ''}
            </label>
            ${e ? `<div class="wr-tag">
                <label for="work${id}">Work</label>
                <select id="work${id}" class="tag-native wr-work" data-native>${optionsHtml(WORKS, e.work, '-- Choose work --')}</select>
                <label for="project${id}">Project</label>
                <select id="project${id}" class="tag-native wr-project" data-native>${optionsHtml(projectsList.map(p => p.value), e.project, '-- Choose project --')}</select>
            </div>` : ''}
        </div>`;
}

// A stored value that is no longer on the list stays visible and selected.
function optionsHtml(values, selected, placeholder) {
    const all = selected && !values.includes(selected) ? [selected, ...values] : values;
    return `<option value="">${escapeHtml(placeholder)}</option>` + all.map(v =>
        `<option value="${escapeAttr(v)}"${v === selected ? ' selected' : ''}>${escapeHtml(v)}</option>`).join('');
}

// What is known about a ticked worker: saved or not, then the PagarBook punch
// once the office's upload has covered the day.
function statusPill(e) {
    if (!e.saved) return '<span class="status-pill unsaved">Not saved</span>';
    if (!e.pb_state) return '<span class="status-pill P">Saved</span>';
    if (/^[\d.]+P$/i.test(e.pb_state) || (e.punch_in && e.pb_state !== 'A')) {
        return `<span class="status-pill P">Punched${e.punch_in ? ' ' + escapeHtml(e.punch_in) : ''}</span>`;
    }
    return '<span class="status-pill A">No punch</span>';
}

// Compared with what is stored, so undoing a change shows as saved again.
function isSaved(e) {
    const s = savedRows.get(e.worker_id);
    return !!s && s.project === e.project && s.work === e.work;
}

function toggleWorker(id, on) {
    hideMessage();
    if (!on) {
        entries = entries.filter(e => e.worker_id !== id);
    } else {
        const project = document.getElementById('entryProject').value;
        const row = rows.find(r => r.worker_id === id);
        const other = othersTagged.get(id);
        // A typed-but-not-picked project is not a project: force a pick from the list.
        if (!project) {
            document.getElementById('projectCombo').classList.add('is-invalid');
            showMessage('Pick the project first, then tick the workers.', 'error');
            document.querySelector('.entry-project').scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
        // Moving someone out of another supervisor's list is a choice, not a slip.
        if (!project || (other && !confirmTakeOver([{ name: row.name, ...other }]))) {
            renderRow(id);
            return;
        }
        const stored = savedRows.get(id);
        const e = {
            pb_state: null,
            punch_in: null,
            ...stored,
            worker_id: id,
            name: row.name,
            // Role is the worker's fixed designation, not a per-day choice.
            role: row.role,
            project,
            work: (stored && stored.work) || lastWork[id] || USUAL_WORK[row.role.toUpperCase()] || '',
            take_over: !!other
        };
        e.saved = isSaved(e);
        entries.push(e);
    }
    changed = true;
    renderRow(id);
}

function updateEntry(id, change) {
    const e = entryFor(id);
    if (!e) return;
    Object.assign(e, change);
    e.saved = isSaved(e);
    changed = true;
    hideMessage();
    renderRow(id);
}

function updateEveryone(change) {
    entries.forEach(e => { Object.assign(e, change); e.saved = isSaved(e); });
    changed = true;
    hideMessage();
    renderAll();
}

function setSameWork(sel) {
    if (sel.value) updateEveryone({ work: sel.value });
    sel.value = '';
}

// The whole crew went to a new site: one press instead of a change per row.
function moveAll() {
    offerMove = false;
    updateEveryone({ project: document.getElementById('entryProject').value });
}

function confirmTakeOver(list) {
    return confirm('Already tagged by someone else:\n' +
        list.map(t => `${t.name} - ${t.supervisor}, ${t.project}`).join('\n') +
        '\n\nMove them to your list?');
}

// Everything on the page that depends on who is ticked.
function updateAround() {
    const note = document.getElementById('crewNote');
    note.style.display = previousCrew && entries.some(e => !e.saved) ? 'block' : 'none';
    if (previousCrew) {
        note.textContent = `Your crew from ${formatDMY(previousCrew.date)} is already ticked. ` +
            "Untick anyone who isn't with you, check the project and work, then Save.";
    }

    const project = document.getElementById('entryProject').value;
    const elsewhere = entries.filter(e => e.project !== project).length;
    const move = document.getElementById('moveAllBtn');
    move.style.display = offerMove && project && elsewhere ? '' : 'none';
    move.textContent = `Move all ${entries.length} ticked workers to this project`;

    document.getElementById('sameWork').style.display = entries.length > 1 ? '' : 'none';
    updateSaveBar();
}

function updateSaveBar() {
    const ticked = new Set(entries.map(e => e.worker_id));
    const waiting = entries.filter(e => !e.saved).length + [...savedRows.keys()].filter(id => !ticked.has(id)).length;
    document.getElementById('saveBar').style.display = selectedSupervisorId ? '' : 'none';
    document.getElementById('saveCount').textContent =
        `${entries.length} ticked` +
        (waiting ? ` · ${waiting} not saved` : entries.length ? ' · all saved' : '');
    document.getElementById('finishBtn').disabled = !rosterLoaded;
    // Nothing left to save: the same spot offers the WhatsApp message instead.
    const share = rosterLoaded && entries.length > 0 && !waiting;
    document.getElementById('finishBtn').style.display = share ? 'none' : '';
    document.getElementById('shareBtn').style.display = share ? '' : 'none';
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
    hideMessage();
    offerMove = true;
    updateAround();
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

function escapeHtml(str) {
    const div = document.createElement('div');
    div.textContent = str;
    return div.innerHTML;
}

// ============================================
// SHARE TO WHATSAPP
//
// After Save, and from the Share button on any saved day, the roster is rendered
// as plain WhatsApp-friendly text to copy or one-tap share via wa.me. We do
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

// Workers under their project, projects in name order: "1. NAME — Welding (+2 OT)".
function projectLines(list) {
    const groups = {};
    list.forEach(e => { (groups[e.project] = groups[e.project] || []).push(e); });
    return Object.keys(groups).sort((a, b) => a.localeCompare(b)).flatMap(proj => [
        '',
        `*${proj}*`,
        ...groups[proj].map((e, i) => `${i + 1}. ${e.name}` +
            (e.work ? ` — ${e.work}` : '') +
            (e.pb_state && e.ot_hours > 0 ? ` (+${e.ot_hours} OT)` : ''))
    ]);
}

// Build the plain-text attendance report. *bold* markers render as bold in
// WhatsApp; on any other surface they're harmless asterisks.
//
// Present, absent and OT come only from PagarBook, so they are stated only for
// workers its upload has confirmed. Before that the message is a list of who is
// tagged where: a tick alone must never announce someone as present.
function buildAttendanceMessage(list) {
    const sorted = list.slice().sort((a, b) => a.name.localeCompare(b.name));
    const waiting = sorted.filter(e => !e.pb_state);
    const absent = sorted.filter(e => e.pb_state && e.status === 'A');
    const present = sorted.filter(e => e.pb_state && e.status !== 'A');
    const confirmed = present.length + absent.length > 0;

    const lines = [`📋 *${confirmed ? 'Attendance' : 'Sites'} — ${formatShareDate(markDateStr)}*`];
    const sup = currentSupervisorName();
    if (sup) lines.push(`👷 Supervisor: ${sup}`);

    if (confirmed) {
        const totalOT = present.reduce((sum, e) => sum + e.ot_hours, 0);
        lines.push('', `✅ *Present (${present.length})*`, ...(present.length ? projectLines(present) : ['—']));
        lines.push('', `❌ *Absent (${absent.length})*`,
            ...(absent.length ? absent.map((e, i) => `${i + 1}. ${e.name}`) : ['—']));
        if (waiting.length) lines.push('', `⏳ *Not confirmed yet (${waiting.length})*`, ...projectLines(waiting));
        lines.push('', `🕐 Total OT: ${Math.round(totalOT * 10) / 10} hrs`);
    } else {
        lines.push('', `👥 *Workers (${waiting.length})*`, ...projectLines(waiting));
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
    if (!entries.length && !savedRows.size) { showMessage('Tick at least one worker first.', 'error'); return; }

    // Every row needs its own work and project before anything is stored.
    const incomplete = entries.filter(e => !e.work || !e.project);
    if (incomplete.length) {
        incomplete.forEach(e => document.querySelector(`.worker-row[data-id="${e.worker_id}"]`).classList.add('needs-work'));
        showMessage(`Choose the work and project for ${incomplete.map(e => e.name).join(', ')}.`, 'error');
        document.querySelector('.worker-row.needs-work').scrollIntoView({ behavior: 'smooth', block: 'center' });
        return;
    }

    const btn = document.getElementById('finishBtn');
    const original = btn.textContent;
    btn.disabled = true;
    btn.textContent = 'Saving...';
    const component = document.getElementById('markComponent');
    component.classList.add('saving');  // no edits that this save would miss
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
                clash.forEach(id => savedRows.delete(id));
                renderAll();
            }
        }

        // Then untag whoever this supervisor removed from the list. 404/409:
        // already gone, or someone else's by now - nothing left to do.
        const currentIds = new Set(entries.map(e => e.worker_id));
        for (const wid of [...savedRows.keys()].filter(id => !currentIds.has(id))) {
            const res = await fetch(`/api/attendance/${wid}/${markDateStr}?supervisor_id=${selectedSupervisorId}`, { method: 'DELETE' });
            if (!res.ok && res.status !== 404 && res.status !== 409) throw new Error('Could not remove a worker. Press Save again.');
        }

        window.summaryLoaded = false;

        // Snapshot the saved roster before loadRoster() reassigns `entries`, so
        // the WhatsApp share reflects exactly what was just committed.
        const savedEntries = entries.slice();

        await loadProjects();  // pick up any newly created project
        // Re-sync persisted state for this supervisor. If they cleared the
        // day, don't offer the old crew straight back.
        await loadRoster();
        if (!savedEntries.length && previousCrew) { entries = []; previousCrew = null; renderAll(); }
        if (rosterLoaded) showMessage(`Saved: ${savedEntries.length} worker${savedEntries.length === 1 ? '' : 's'} tagged.`, 'success');

        // Offer to post the day to WhatsApp (copy / share as text). The reloaded
        // rows also carry what PagarBook has confirmed.
        if (savedEntries.length > 0) openShareModal(rosterLoaded ? entries : savedEntries);
    } catch (e) {
        showMessage(e.message || 'Failed to save.', 'error');
        console.error(e);
    } finally {
        component.classList.remove('saving');
        btn.disabled = !rosterLoaded;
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
