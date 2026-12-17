// Salary Page JavaScript

let salaryData = null;
// Canonical team list, cached after first load — reused by the summary filter,
// the Worker Pay per-row dropdowns and the Add-Worker modal.
let teamsList = [];

// All dates in this app are reckoned in IST, independent of the viewer's
// timezone. These helpers keep "today", date parsing, and formatting from
// drifting with the browser locale: toISOString() shifts to UTC, and parsing a
// bare "YYYY-MM-DD" treats it as UTC midnight — both roll the day backwards for
// viewers behind UTC.

// Parse a date string ("YYYY-MM-DD" or ISO datetime) as a literal calendar date
// in local time, so year/month/day/weekday read back exactly as written.
function parseDate(dateStr) {
    const [y, m, d] = dateStr.split('T')[0].split('-').map(Number);
    return new Date(y, m - 1, d);
}

// Today's IST calendar date, as a Date at local midnight.
function istToday() {
    const ymd = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Kolkata',
        year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(new Date());
    return parseDate(ymd);
}

// Format a Date's local fields as YYYY-MM-DD (no toISOString/UTC shift).
function isoDate(d) {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
}

// True when both YYYY-MM-DD strings fall in the same calendar month — salary is
// computed per month, so the dashboard/export only accept a single-month range.
function sameMonth(startStr, endStr) {
    return startStr.slice(0, 7) === endStr.slice(0, 7);
}

document.addEventListener('DOMContentLoaded', function() {
    loadSalaryData();
    document.getElementById('exportBtn').addEventListener('click', exportExcel);

    // Worker Pay tab: add-worker modal wiring
    document.getElementById('addWorkerBtn').addEventListener('click', function() {
        document.getElementById('addModal').style.display = 'flex';
        setTimeout(() => document.getElementById('newName').focus(), 50);
    });
    document.getElementById('addWorkerForm').addEventListener('submit', addNewWorker);
    document.getElementById('addModal').addEventListener('click', function(e) {
        if (e.target === this) closeAddModal();
    });
});

async function loadSalaryData() {
    try {
        const response = await fetch('/api/salary/monthly');
        if (!response.ok) throw new Error('Failed to load');
        salaryData = await response.json();
    } catch (error) {
        console.error('Error loading salary data:', error);
        salaryData = [];
    }

    // Render month pills and init filters
    renderMonthPills();
    initSalarySummary();
}

// Re-fetch monthly data (export source) and re-render the dashboard after a
// worker edit/delete, WITHOUT re-running initSalarySummary — that would re-bind
// the filter change-listeners and stack duplicate handlers.
async function refreshSalaryData() {
    try {
        const response = await fetch('/api/salary/monthly');
        if (response.ok) salaryData = await response.json();
    } catch (error) {
        console.error('Error refreshing salary data:', error);
    }
    renderMonthPills();
    loadSalarySummary();
}

// ============================================
// MONTH QUICK PILLS
// ============================================

function renderMonthPills() {
    const bar = document.getElementById('monthPillsBar');
    if (!salaryData || salaryData.length === 0) {
        bar.innerHTML = '';
        return;
    }

    // Build pills from salary months (chronological, oldest first)
    const months = [...salaryData].reverse();
    const pills = months.map(m => {
        const shortMonth = m.month_name.split(' ')[0].substring(0, 3);
        return { key: m.month, label: `${shortMonth}-${m.year}`, year: m.year, monthNum: m.month_num };
    });

    bar.innerHTML = pills.map(p =>
        `<button class="filter-pill" data-key="${p.key}" data-year="${p.year}" data-month="${p.monthNum}">${p.label}</button>`
    ).join('');
    // On phones the pills are one scrolling row; start it at the newest month
    // (a no-op on desktop, where the row wraps instead of scrolling).
    bar.scrollLeft = bar.scrollWidth;

    bar.querySelectorAll('.filter-pill').forEach(btn => {
        btn.addEventListener('click', function() {
            // Remove active from all pills
            bar.querySelectorAll('.filter-pill').forEach(b => b.classList.remove('active'));
            this.classList.add('active');

            // Set date range to that month
            const year = parseInt(this.dataset.year);
            const month = parseInt(this.dataset.month);
            const firstDay = new Date(year, month - 1, 1);
            const lastDay = new Date(year, month, 0);

            document.getElementById('salaryStartDate').value = `${year}-${String(month).padStart(2,'0')}-01`;
            document.getElementById('salaryEndDate').value = `${year}-${String(month).padStart(2,'0')}-${String(lastDay.getDate()).padStart(2,'0')}`;

            // Reload summary
            loadSalarySummary();
        });
    });
}

// ============================================
// SUMMARY DASHBOARD
// ============================================

function initSalarySummary() {
    // Default to current week (Mon-Sun), matching attendance summary
    const today = istToday();
    const day = today.getDay();
    const monday = new Date(today);
    monday.setDate(today.getDate() - (day === 0 ? 6 : day - 1));
    const sunday = new Date(monday);
    sunday.setDate(monday.getDate() + 6);

    document.getElementById('salaryStartDate').value = isoDate(monday);
    document.getElementById('salaryEndDate').value = isoDate(sunday);

    loadSalaryFilters();
    loadSalarySummary();

    // Auto-load when any filter changes
    ['salaryStartDate', 'salaryEndDate', 'salaryProject', 'salaryWorker',
     'salarySupervisor', 'salaryTeam'].forEach(id => {
        document.getElementById(id).addEventListener('change', loadSalarySummary);
    });
}

async function loadSalaryFilters() {
    try {
        const [projectsRes, laboursRes, supervisorsRes, teamsRes] = await Promise.all([
            fetch('/api/projects'),
            fetch('/api/labours'),
            fetch('/api/supervisors'),
            fetch('/api/teams')
        ]);
        const projects = await projectsRes.json();
        const labours = await laboursRes.json();
        const supervisors = await supervisorsRes.json();
        teamsList = await teamsRes.json();

        const projectSelect = document.getElementById('salaryProject');
        projectSelect.innerHTML = '<option value="">All Projects</option>';
        projects.forEach(p => {
            projectSelect.innerHTML += `<option value="${escapeHtml(p)}">${escapeHtml(p)}</option>`;
        });

        const workerSelect = document.getElementById('salaryWorker');
        workerSelect.innerHTML = '<option value="">All Labours</option>';
        labours.forEach(l => {
            workerSelect.innerHTML += `<option value="${l.worker_id}">${escapeHtml(l.name)}</option>`;
        });

        const supSelect = document.getElementById('salarySupervisor');
        supSelect.innerHTML = '<option value="">All Supervisors</option>';
        supervisors.forEach(s => {
            supSelect.innerHTML += `<option value="${s.id}">${escapeHtml(s.name)}</option>`;
        });

        const teamSelect = document.getElementById('salaryTeam');
        teamSelect.innerHTML = '<option value="">All Teams</option>';
        teamsList.forEach(t => {
            teamSelect.innerHTML += `<option value="${escapeHtml(t)}">${escapeHtml(t)}</option>`;
        });

        // Keep the Add-Worker modal's team dropdown in sync with the same list.
        const newTeam = document.getElementById('newTeam');
        if (newTeam) {
            newTeam.innerHTML = '<option value="">Select team...</option>' +
                teamsList.map(t => `<option value="${escapeHtml(t)}">${escapeHtml(t)}</option>`).join('');
        }
    } catch (e) {
        console.error('Error loading salary filters:', e);
    }
}

function resetSalaryFilters() {
    // Reset dates to current week
    const today = istToday();
    const day = today.getDay();
    const monday = new Date(today);
    monday.setDate(today.getDate() - (day === 0 ? 6 : day - 1));
    const sunday = new Date(monday);
    sunday.setDate(monday.getDate() + 6);

    document.getElementById('salaryStartDate').value = isoDate(monday);
    document.getElementById('salaryEndDate').value = isoDate(sunday);
    document.getElementById('salaryProject').value = '';
    document.getElementById('salaryWorker').value = '';
    document.getElementById('salarySupervisor').value = '';
    document.getElementById('salaryTeam').value = '';

    // Clear active month pill
    document.querySelectorAll('#monthPillsBar .filter-pill').forEach(b => b.classList.remove('active'));

    loadSalarySummary();
}

// ============================================
// FOLDED FILTERS (phones)
// ============================================

// The pickers each filter card folds behind its "Filters" button on phones,
// mapped to the value that means "not filtering". The dates and the name
// search always stay visible, so they aren't listed. On desktop the button
// and chips are hidden and these pickers sit in the row as before.
const FOLDED_FILTERS = {
    salaryFilters: { salaryProject: '', salarySupervisor: '', salaryTeam: '', salaryWorker: '' },
    workerFilters: { workerDesignationFilter: '', workerTeamFilter: '', workerStatusFilter: 'active' }
};

function toggleFilterPanel(cardId) {
    const card = document.getElementById(cardId);
    if (!card) return;
    const open = card.classList.toggle('filters-open');
    const btn = card.querySelector('.filters-toggle');
    if (btn) btn.setAttribute('aria-expanded', String(open));
}

// Badge the Filters button with how many folded pickers are in use and list
// them as chips under it, so a collapsed panel never hides what the figures
// are filtered by — and each one clears with a single tap.
function syncFilterSummary(cardId) {
    const card = document.getElementById(cardId);
    if (!card) return;

    const active = Object.entries(FOLDED_FILTERS[cardId])
        .map(([id, neutral]) => ({ sel: document.getElementById(id), neutral }))
        .filter(f => f.sel && f.sel.value !== f.neutral);

    const badge = card.querySelector('.filter-count');
    if (badge) {
        badge.textContent = active.length;
        badge.hidden = active.length === 0;
    }

    const chips = card.querySelector('.active-filters');
    if (!chips) return;
    chips.innerHTML = active.map(({ sel }) => {
        const labelEl = sel.closest('.filter-group')?.querySelector('label');
        const label = labelEl ? labelEl.textContent : '';
        const opt = sel.options[sel.selectedIndex];
        const text = opt ? opt.textContent : sel.value;
        return `<button type="button" class="active-filter-chip" onclick="clearFoldedFilter('${cardId}', '${sel.id}')" aria-label="Clear ${escapeHtml(label)} filter">
                    <span class="afc-label">${escapeHtml(label)}</span>
                    <span class="afc-value">${escapeHtml(text)}</span>
                    <span class="afc-x" aria-hidden="true">&times;</span>
                </button>`;
    }).join('');
}

// Chip tap: put the picker back to "not filtering" and fire its normal change
// handler, so the view reloads exactly as if it had been picked by hand.
function clearFoldedFilter(cardId, selectId) {
    const sel = document.getElementById(selectId);
    if (!sel) return;
    sel.value = FOLDED_FILTERS[cardId][selectId];
    sel.dispatchEvent(new Event('change'));
}

async function loadSalarySummary() {
    const startDate = document.getElementById('salaryStartDate').value;
    const endDate = document.getElementById('salaryEndDate').value;
    const project = document.getElementById('salaryProject').value;
    const workerId = document.getElementById('salaryWorker').value;
    const supervisorId = document.getElementById('salarySupervisor').value;
    const team = document.getElementById('salaryTeam').value;
    const dashboard = document.getElementById('salarySummaryDashboard');

    syncFilterSummary('salaryFilters');

    if (!startDate || !endDate) {
        dashboard.innerHTML = '<div class="empty-state">Please select both start and end dates.</div>';
        return;
    }

    // Salary is reckoned one month at a time (each month has its own base
    // pay/day), so a range that straddles two months is ambiguous — block it.
    if (!sameMonth(startDate, endDate)) {
        dashboard.innerHTML = '<div class="empty-state">Please pick a date range within a single month — salary is calculated per month.</div>';
        return;
    }

    dashboard.innerHTML = '<div class="loading">Loading summary...</div>';

    try {
        let url = `/api/attendance/summary?start_date=${startDate}&end_date=${endDate}`;
        if (project) url += `&project=${encodeURIComponent(project)}`;
        if (workerId) url += `&worker_id=${workerId}`;
        if (supervisorId) url += `&supervisor_id=${supervisorId}`;
        if (team) url += `&team=${encodeURIComponent(team)}`;

        const response = await fetch(url);
        const data = await response.json();

        if (!response.ok) {
            dashboard.innerHTML = `<div class="error">${data.error || 'Error loading summary.'}</div>`;
            return;
        }

        if (data.total_workers === 0) {
            dashboard.innerHTML = '<div class="empty-state">No attendance data found for the selected filters.</div>';
            return;
        }

        let html = `
            <div class="summary-stat-cards">
                <div class="summary-stat-card">
                    <div class="summary-stat-label">Workers</div>
                    <div class="summary-stat-value">${data.total_workers}</div>
                </div>
                <div class="summary-stat-card stat-success">
                    <div class="summary-stat-label">Total Salary</div>
                    <div class="summary-stat-value">${formatCurrency(data.total_salary)}</div>
                </div>
                <div class="summary-stat-card stat-accent">
                    <div class="summary-stat-label">OT Hours</div>
                    <div class="summary-stat-value">${data.total_ot_hours}</div>
                </div>
                <div class="summary-stat-card stat-info">
                    <div class="summary-stat-label">Working Days</div>
                    <div class="summary-stat-value">${data.working_days}</div>
                </div>
            </div>
        `;

        // Each section keeps its title and content together in a .summary-section
        // (display: contents on desktop, so the dashboard's spacing is unchanged).

        // Project breakdown
        if (data.projects.length > 0) {
            html += `<div class="summary-section">`;
            html += `<div class="summary-section-title">Project Breakdown</div>`;
            html += `<div class="project-breakdown">`;
            data.projects.forEach(p => {
                html += `
                    <div class="project-breakdown-card">
                        <div class="project-breakdown-name">${p.name}</div>
                        <div class="project-breakdown-stats">
                            <span class="pb-stat"><strong>${p.worker_count}</strong> workers</span>
                            <span class="pb-stat stat-present"><strong>${p.working_days}</strong> days</span>
                            <span class="pb-stat stat-ot"><strong>${p.ot_hours}</strong> OT hrs</span>
                            <span class="pb-stat stat-success"><strong>${formatCurrency(p.labor_cost)}</strong> labor cost</span>
                        </div>
                    </div>
                `;
            });
            html += `</div></div>`;
        }

        // Daily breakdown table — stays a real table on phones too, with the
        // year dropped from the date (the range is always one month) and
        // "OT Hours" shortened so all five columns fit.
        if (data.daily_breakdown.length > 0) {
            html += `<div class="summary-section">`;
            html += `<div class="summary-section-title">Daily Breakdown</div>`;
            html += `
                <div class="daily-breakdown-table-wrap">
                    <table class="daily-breakdown-table">
                        <thead>
                            <tr>
                                <th>Date</th>
                                <th class="right">Present</th>
                                <th class="right">Absent</th>
                                <th class="right">Holiday</th>
                                <th class="right"><span class="label-full">OT Hours</span><span class="label-short">OT</span></th>
                            </tr>
                        </thead>
                        <tbody>
                            ${data.daily_breakdown.map(d => `
                                <tr>
                                    <td data-label="Date"><span class="label-full">${formatDate(d.date)}</span><span class="label-short">${formatDayMonth(d.date)}</span></td>
                                    <td class="right" data-label="Present"><span class="stat-badge-sm present">${d.present}</span></td>
                                    <td class="right" data-label="Absent"><span class="stat-badge-sm absent">${d.absent}</span></td>
                                    <td class="right" data-label="Holiday"><span class="stat-badge-sm holiday">${d.holiday}</span></td>
                                    <td class="right" data-label="OT Hours">${d.ot_hours}</td>
                                </tr>
                            `).join('')}
                        </tbody>
                    </table>
                </div>
            </div>`;
        }

        // Worker summary table — on phones each row becomes a two-line card
        // (name + salary, then the counts), keyed off the ws-* cell classes.
        if (data.workers.length > 0) {
            html += `<div class="summary-section">`;
            html += `<div class="summary-section-title">Worker Summary</div>`;
            html += `
                <div class="worker-summary-table-wrap">
                    <table class="worker-summary-table">
                        <thead>
                            <tr>
                                <th>Name</th>
                                <th class="right">Present</th>
                                <th class="right">Absent</th>
                                <th class="right">OT Hours</th>
                                <th class="right">Salary</th>
                                <th>Projects</th>
                            </tr>
                        </thead>
                        <tbody>
                            ${data.workers.map(w => `
                                <tr class="worker-row" data-worker-id="${w.worker_id}" data-worker-name="${w.name}" style="cursor:pointer;">
                                    <td class="worker-name ws-name" data-label="Name">${w.name}</td>
                                    <td class="right ws-stat" data-label="Present"><span class="stat-badge-sm present">${w.present_days}</span></td>
                                    <td class="right ws-stat" data-label="Absent"><span class="stat-badge-sm absent">${w.absent_days}</span></td>
                                    <td class="right ws-stat" data-label="OT Hours">${w.ot_hours}</td>
                                    <td class="right total-cell ws-salary" data-label="Salary">${formatCurrency(w.salary || 0)}</td>
                                    <td class="ws-projects" data-label="Projects">${w.projects.join(', ') || '-'}</td>
                                </tr>
                            `).join('')}
                        </tbody>
                    </table>
                </div>
            </div>`;
        }

        dashboard.innerHTML = html;

        // Attach click listeners to worker rows for history modal
        dashboard.querySelectorAll('.worker-row').forEach(row => {
            row.addEventListener('click', function() {
                const wId = parseInt(this.dataset.workerId);
                const wName = this.dataset.workerName;
                // Determine month from the date range
                const sd = parseDate(startDate);
                showAttendanceHistory(wId, sd.getFullYear(), sd.getMonth() + 1, wName);
            });
        });

    } catch (error) {
        dashboard.innerHTML = '<div class="error">Error loading summary data.</div>';
        console.error(error);
    }
}

function formatDate(dateStr) {
    const d = parseDate(dateStr);
    const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    return `${days[d.getDay()]}, ${formatDMY(dateStr)}`;
}

// "19-07-2026" — the phone daily table's date, short enough to leave room
// for all four count columns.
function formatDayMonth(dateStr) {
    return formatDMY(dateStr);
}

function formatCurrency(amount) {
    return new Intl.NumberFormat('en-IN', {
        style: 'currency',
        currency: 'INR',
        minimumFractionDigits: 0,
        maximumFractionDigits: 0
    }).format(amount || 0);
}

// ============================================
// EXCEL EXPORT
// ============================================

// The workbook is built entirely server-side (GET /api/salary/export) so every
// figure flows through compute_pay — the single source of truth shared with the
// dashboard and salary view. This avoids the report ever drifting from the
// on-screen numbers, which is what happened when the maths lived here in JS.
async function exportExcel() {
    if (!salaryData || salaryData.length === 0) {
        alert('No data to export');
        return;
    }

    // Match the dashboard: only a single-month range is allowed, since salary is
    // calculated per month.
    const exStart = document.getElementById('salaryStartDate')?.value || '';
    const exEnd = document.getElementById('salaryEndDate')?.value || '';
    if (exStart && exEnd && !sameMonth(exStart, exEnd)) {
        alert('Please pick a date range within a single month — salary is calculated per month.');
        return;
    }

    const btn = document.getElementById('exportBtn');
    btn.disabled = true;
    btn.innerHTML = `
        <svg width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24" class="spin">
            <circle cx="12" cy="12" r="10" stroke-dasharray="32" stroke-dashoffset="32"/>
        </svg>
        Exporting...
    `;

    try {
        // Scope the report to exactly the filters on screen — date range,
        // project and labour — so the workbook matches the dashboard and never
        // dumps every month. The server applies all of them.
        const startDate = document.getElementById('salaryStartDate')?.value || '';
        const endDate = document.getElementById('salaryEndDate')?.value || '';
        const selectedProject = document.getElementById('salaryProject')?.value || '';
        const selectedWorker = document.getElementById('salaryWorker')?.value || '';
        const selectedSupervisor = document.getElementById('salarySupervisor')?.value || '';
        const selectedTeam = document.getElementById('salaryTeam')?.value || '';

        const params = new URLSearchParams();
        if (startDate) params.set('start_date', startDate);
        if (endDate) params.set('end_date', endDate);
        if (selectedProject) params.set('project', selectedProject);
        if (selectedWorker) params.set('worker_id', selectedWorker);
        if (selectedSupervisor) params.set('supervisor_id', selectedSupervisor);
        if (selectedTeam) params.set('team', selectedTeam);
        const exportUrl = `/api/salary/export?${params.toString()}`;

        const response = await fetch(exportUrl);
        if (!response.ok) throw new Error(`Export failed: ${response.status}`);

        // Prefer the server-supplied filename, fall back to a sensible default.
        const disposition = response.headers.get('Content-Disposition') || '';
        const match = disposition.match(/filename="?([^"]+)"?/);
        const rangeSuffix = startDate && endDate ? `_${formatDMY(startDate)}_to_${formatDMY(endDate)}` : `_${formatDMY(isoDate(istToday()))}`;
        const projectSuffix = selectedProject ? `_${selectedProject.replace(/\s+/g, '_')}` : '';
        const fileName = match ? match[1] : `salary_report${rangeSuffix}${projectSuffix}.xlsx`;

        // Stream the .xlsx bytes to a download.
        const blob = await response.blob();
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = fileName;
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
        URL.revokeObjectURL(url);

    } catch (error) {
        console.error('Export failed:', error);
        alert('Failed to export. Please try again.');
    } finally {
        btn.disabled = false;
        btn.innerHTML = `
            <svg width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24">
                <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>
                <polyline points="7 10 12 15 17 10"/>
                <line x1="12" y1="15" x2="12" y2="3"/>
            </svg>
            Export Excel
        `;
    }
}

// ============================================
// ATTENDANCE HISTORY MODAL
// ============================================

async function showAttendanceHistory(workerId, year, month, workerName) {
    const modal = document.getElementById('historyModal');
    const title = document.getElementById('historyModalTitle');
    const body = document.getElementById('historyModalBody');

    modal.style.display = 'flex';
    title.textContent = `${workerName}`;
    body.innerHTML = '<div class="loading">Loading attendance history...</div>';

    try {
        const response = await fetch(`/api/labours/${workerId}/history`);
        const data = await response.json();

        // Group attendance by month
        const monthlyData = {};
        data.attendance.forEach(a => {
            const date = parseDate(a.date);
            const monthKey = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
            if (!monthlyData[monthKey]) {
                monthlyData[monthKey] = {
                    records: [],
                    presentDays: 0,
                    absentDays: 0,
                    holidays: 0,
                    totalOT: 0
                };
            }
            monthlyData[monthKey].records.push(a);
            if (a.status === 'P') monthlyData[monthKey].presentDays++;
            else if (a.status === 'A') monthlyData[monthKey].absentDays++;
            else if (a.status === 'H') monthlyData[monthKey].holidays++;
            monthlyData[monthKey].totalOT += parseFloat(a.ot_hours) || 0;
        });

        const sortedMonths = Object.keys(monthlyData).sort().reverse();
        sortedMonths.forEach(monthKey => {
            monthlyData[monthKey].records.sort((a, b) => parseDate(a.date) - parseDate(b.date));
        });

        if (sortedMonths.length === 0) {
            body.innerHTML = `
                <div class="worker-info-bar">
                    <span class="info-chip"><strong>ID:</strong> ${data.worker_id}</span>
                    <span class="info-chip"><strong>Designation:</strong> ${data.designation || 'N/A'}</span>
                </div>
                <div class="empty-state">No attendance records found.</div>
            `;
            return;
        }

        body.innerHTML = `
            <div class="worker-info-bar">
                <span class="info-chip"><strong>ID:</strong> ${data.worker_id}</span>
                <span class="info-chip"><strong>Designation:</strong> ${data.designation || 'N/A'}</span>
            </div>

            <div class="history-months">
                ${sortedMonths.map(monthKey => {
                    const m = monthlyData[monthKey];
                    const [y, mo] = monthKey.split('-');
                    const monthName = getMonthName(parseInt(y), parseInt(mo));
                    return `
                        <div class="history-month-section">
                            <div class="history-month-header">
                                <h3 class="history-month-title">${monthName}</h3>
                                <div class="month-stats">
                                    <span class="stat present">${m.presentDays}P</span>
                                    <span class="stat absent">${m.absentDays}A</span>
                                    <span class="stat holiday">${m.holidays}H</span>
                                    <span class="stat ot">${m.totalOT} OT</span>
                                </div>
                            </div>
                            <div class="calendar-grid">
                                ${m.records.map(a => {
                                    const day = parseDate(a.date).getDate();
                                    return `
                                        <div class="day-cell ${a.status.toLowerCase()}" title="${formatDMY(a.date)}${a.project ? ' - ' + a.project : ''}">
                                            <span class="day-num">${day}</span>
                                            <span class="day-status">${a.status}</span>
                                            ${a.ot_hours > 0 ? `<span class="day-ot">+${a.ot_hours}</span>` : ''}
                                        </div>
                                    `;
                                }).join('')}
                            </div>
                        </div>
                    `;
                }).join('')}
            </div>
        `;

    } catch (error) {
        body.innerHTML = '<div class="error">Error loading attendance history.</div>';
        console.error(error);
    }
}

function getMonthName(year, month) {
    const months = ['January', 'February', 'March', 'April', 'May', 'June',
                    'July', 'August', 'September', 'October', 'November', 'December'];
    return `${months[month - 1]} ${year}`;
}

function closeHistoryModal() {
    document.getElementById('historyModal').style.display = 'none';
}

// Close modal when clicking outside
document.addEventListener('click', function(e) {
    const modal = document.getElementById('historyModal');
    if (e.target === modal) {
        closeHistoryModal();
    }
});

// ============================================
// PANEL SWITCHING  (Salary Summary  /  Worker Pay)
// ============================================

let currentSalaryPanel = 'summary';
let workersLoaded = false;

function showSalaryPanel(panel) {
    if (panel === currentSalaryPanel) return;
    currentSalaryPanel = panel;

    const container = document.getElementById('salaryPanelsContainer');
    const tabSummary = document.getElementById('tabSummary');
    const tabWorkers = document.getElementById('tabWorkers');
    const summaryControls = document.getElementById('summaryControls');
    const workersControls = document.getElementById('workersControls');

    tabSummary.classList.remove('active');
    tabWorkers.classList.remove('active');

    if (panel === 'summary') {
        container.style.transform = 'translateX(0)';
        tabSummary.classList.add('active');
        summaryControls.style.display = 'flex';
        workersControls.style.display = 'none';
    } else if (panel === 'workers') {
        container.style.transform = 'translateX(-50%)';
        tabWorkers.classList.add('active');
        summaryControls.style.display = 'none';
        workersControls.style.display = 'flex';

        if (!workersLoaded) {
            loadWorkerEditor();
            workersLoaded = true;
        }
    }
}

// ============================================
// WORKER PAY  (base salary, designation, name, delete)
// ============================================

// <option>s for a Team dropdown, current value preselected. Built from the
// cached team list so a worker's existing team (incl. any ad-hoc value) survives.
function teamOptionsHtml(selected) {
    return '<option value="">--</option>' +
        teamsList.map(t =>
            `<option value="${escapeHtml(t)}" ${t === selected ? 'selected' : ''}>${escapeHtml(t)}</option>`
        ).join('');
}

// The two rosters behind the Worker Pay tab, kept in memory so the filters can
// re-render without a round trip. `archived` are soft-deleted workers: their
// attendance and salary rows are intact and one Restore puts them back.
let workerEditorData = { active: [], archived: [] };

async function loadWorkerEditor() {
    const container = document.getElementById('workerEditorContainer');
    container.innerHTML = '<div class="loading">Loading worker details...</div>';

    try {
        // Ensure the team list is available for the per-row dropdowns even if the
        // Summary filters (which normally load it) haven't run yet.
        if (!teamsList.length) {
            try { teamsList = await (await fetch('/api/teams')).json(); }
            catch (e) { teamsList = []; }
        }

        // Archived is a secondary concern: if that call fails the tab still
        // works, it just can't offer the undo.
        const [labours, archived] = await Promise.all([
            fetch('/api/labours').then(r => r.json()),
            fetch('/api/salary/workers/archived').then(r => r.ok ? r.json() : []).catch(() => [])
        ]);

        workerEditorData = { active: labours, archived: archived };
        populateWorkerFilterOptions();
        renderWorkerEditor();
    } catch (error) {
        container.innerHTML = '<div class="error">Error loading worker details.</div>';
        console.error(error);
    }
}

// Fill the Designation/Team filters from the data actually present, so ad-hoc
// values (a designation typed by hand) are selectable instead of invisible.
function populateWorkerFilterOptions() {
    const all = [...workerEditorData.active, ...workerEditorData.archived];

    const fill = (id, values, allLabel) => {
        const sel = document.getElementById(id);
        if (!sel) return;
        const keep = sel.value;
        sel.innerHTML = `<option value="">${allLabel}</option>` +
            values.map(v => `<option value="${escapeHtml(v)}">${escapeHtml(v)}</option>`).join('');
        // Restore the selection if it still exists after the rebuild.
        sel.value = [...sel.options].some(o => o.value === keep) ? keep : '';
    };

    const uniqSorted = key => [...new Set(all.map(w => w[key]).filter(Boolean))].sort();
    fill('workerDesignationFilter', uniqSorted('designation'), 'All Designations');
    fill('workerTeamFilter', [...new Set([...teamsList, ...uniqSorted('team')])].filter(Boolean).sort(), 'All Teams');
}

function workerFilterValues() {
    const val = id => (document.getElementById(id) || {}).value || '';
    return {
        search: val('workerSearch').trim().toUpperCase(),
        designation: val('workerDesignationFilter'),
        team: val('workerTeamFilter'),
        status: val('workerStatusFilter') || 'active'
    };
}

function matchesWorkerFilters(w, f) {
    if (f.search && !(w.name || '').toUpperCase().includes(f.search)) return false;
    if (f.designation && (w.designation || '') !== f.designation) return false;
    if (f.team && (w.team || '') !== f.team) return false;
    return true;
}

function resetWorkerFilters() {
    const search = document.getElementById('workerSearch');
    if (search) search.value = '';
    ['workerDesignationFilter', 'workerTeamFilter'].forEach(id => {
        const sel = document.getElementById(id);
        if (sel) sel.value = '';
    });
    const status = document.getElementById('workerStatusFilter');
    if (status) status.value = 'active';
    renderWorkerEditor();
}

// Jump straight from the "N archived" hint to the archived list.
function showArchivedWorkers() {
    const status = document.getElementById('workerStatusFilter');
    if (status) status.value = 'archived';
    renderWorkerEditor();
}

function renderWorkerEditor() {
    const container = document.getElementById('workerEditorContainer');
    if (!container) return;

    syncFilterSummary('workerFilters');

    const f = workerFilterValues();
    const labours = workerEditorData.active.filter(w => matchesWorkerFilters(w, f));
    const archived = workerEditorData.archived.filter(w => matchesWorkerFilters(w, f));
    const showActive = f.status === 'active' || f.status === 'all';
    const showArchived = f.status === 'archived' || f.status === 'all';

    if (!workerEditorData.active.length && !workerEditorData.archived.length) {
        container.innerHTML = '<div class="empty-state">No workers found.</div>';
        return;
    }

    const filtered = f.search || f.designation || f.team;
    let html = '';

    if (showActive) {
        html += labours.length
            ? renderActiveWorkerTable(labours)
            : `<div class="empty-state">No active workers match these filters.</div>`;
    }

    // Discoverability: when looking at the active roster, say how many workers
    // are sitting in the archive rather than leaving them buried behind a filter.
    if (f.status === 'active' && workerEditorData.archived.length) {
        const n = workerEditorData.archived.length;
        html += `<p class="archived-hint">${n} archived worker${n === 1 ? '' : 's'} —
                 <button type="button" class="link-btn" onclick="showArchivedWorkers()">show</button></p>`;
    }

    if (showArchived) {
        html += archived.length
            ? renderArchivedWorkerTable(archived)
            : `<div class="empty-state">${workerEditorData.archived.length && filtered
                    ? 'No archived workers match these filters.'
                    : 'No archived workers. Removing a worker from the roster puts them here.'}</div>`;
    }

    container.innerHTML = html;
}

function renderActiveWorkerTable(labours) {
    return `
            <div class="edit-section" style="margin-bottom: 24px;">
                <h2 class="edit-title">All Workers <span class="count">(${labours.length})</span></h2>
                <div class="edit-table-wrap">
                    <table class="edit-table">
                        <thead>
                            <tr>
                                <th>ID</th>
                                <th>Name</th>
                                <th>Designation</th>
                                <th>Team</th>
                                <th>Base Pay/Day</th>
                                <th>PagarBook ID</th>
                                <th>Pay Type</th>
                                <th>Actions</th>
                            </tr>
                        </thead>
                        <tbody>
                            ${labours.map(l => `
                                <tr data-worker-id="${l.worker_id}" id="editRow_${l.worker_id}">
                                    <td class="id-cell" data-label="ID">${l.worker_id}</td>
                                    <td class="edit-name-cell" data-label="Name"><input type="text" class="edit-input edit-name" value="${escapeHtml(l.name)}" data-original="${escapeHtml(l.name)}" style="text-transform: uppercase;" oninput="this.value = this.value.toUpperCase(); markEditChanged(this)"></td>
                                    <td data-label="Designation">
                                        <select class="edit-input edit-designation" data-original="${l.designation || ''}" onchange="markEditChanged(this)">
                                            <option value="">--</option>
                                            ${l.designation && !['FITTER','WELDER','HELPER','RIGGER'].includes(l.designation) ? `<option value="${escapeHtml(l.designation)}" selected>${escapeHtml(l.designation)}</option>` : ''}
                                            <option value="FITTER" ${l.designation === 'FITTER' ? 'selected' : ''}>FITTER</option>
                                            <option value="WELDER" ${l.designation === 'WELDER' ? 'selected' : ''}>WELDER</option>
                                            <option value="HELPER" ${l.designation === 'HELPER' ? 'selected' : ''}>HELPER</option>
                                            <option value="RIGGER" ${l.designation === 'RIGGER' ? 'selected' : ''}>RIGGER</option>
                                        </select>
                                    </td>
                                    <td data-label="Team">
                                        <select class="edit-input edit-team" data-original="${escapeHtml(l.team || '')}" onchange="markEditChanged(this)">
                                            ${teamOptionsHtml(l.team || '')}
                                        </select>
                                    </td>
                                    <td data-label="Base Pay/Day"><input type="number" class="edit-input edit-base-pay" min="0" step="50" value="${l.base_salary_per_day || 0}" data-original="${l.base_salary_per_day || 0}" oninput="markEditChanged(this)"></td>
                                    <td data-label="PagarBook ID"><input type="text" class="edit-input edit-staff-id" maxlength="20" size="5" value="${escapeHtml(l.pagarbook_staff_id || '')}" data-original="${escapeHtml(l.pagarbook_staff_id || '')}" placeholder="-" oninput="markEditChanged(this)"></td>
                                    <td data-label="Pay Type" class="monthly-cell">
                                        <div class="pay-type-toggle" id="payType_${l.worker_id}" data-original="${l.monthly_salaried ? 'monthly' : 'daily'}" data-value="${l.monthly_salaried ? 'monthly' : 'daily'}" title="Daily wages: overtime paid at hourly rate. Monthly wages: overtime tracked but NOT paid.">
                                            <button type="button" class="pay-type-opt ${l.monthly_salaried ? '' : 'active'}" data-val="daily" onclick="setPayType(${l.worker_id}, 'daily')">Daily</button>
                                            <button type="button" class="pay-type-opt ${l.monthly_salaried ? 'active' : ''}" data-val="monthly" onclick="setPayType(${l.worker_id}, 'monthly')">Monthly</button>
                                        </div>
                                    </td>
                                    <td class="edit-actions-cell" style="white-space: nowrap;">
                                        <button class="edit-save-btn" onclick="saveWorkerDetails(${l.worker_id})">Save</button>
                                        <button class="edit-delete-btn" onclick="deleteWorker(${l.worker_id}, '${escapeHtml(l.name)}')">Delete</button>
                                        <span class="edit-status" id="editStatus_${l.worker_id}"></span>
                                    </td>
                                </tr>
                            `).join('')}
                        </tbody>
                    </table>
                </div>
            </div>
        `;
}

// Archived workers are shown read-only: the point of this table is to get a
// worker back, not to edit someone who is off the roster. Restore first, then
// edit them in the active table above.
function renderArchivedWorkerTable(archived) {
    return `
            <div class="edit-section edit-section-archived" style="margin-bottom: 24px;">
                <h2 class="edit-title">Archived Workers <span class="count">(${archived.length})</span></h2>
                <p class="archived-note">Removed from the roster, but nothing was deleted — their attendance and salary records are intact and past months still appear in the salary summary. Restore puts a worker back exactly as they were.</p>
                <div class="edit-table-wrap">
                    <table class="edit-table">
                        <thead>
                            <tr>
                                <th>ID</th>
                                <th>Name</th>
                                <th>Designation</th>
                                <th>Team</th>
                                <th>Base Pay/Day</th>
                                <th>Pay Type</th>
                                <th>Records Held</th>
                                <th>Actions</th>
                            </tr>
                        </thead>
                        <tbody>
                            ${archived.map(w => `
                                <tr data-worker-id="${w.worker_id}" id="archivedRow_${w.worker_id}">
                                    <td class="id-cell" data-label="ID">${w.worker_id}</td>
                                    <td class="edit-name-cell" data-label="Name">${escapeHtml(w.name)}</td>
                                    <td data-label="Designation">${escapeHtml(w.designation || '—')}</td>
                                    <td data-label="Team">${escapeHtml(w.team || '—')}</td>
                                    <td data-label="Base Pay/Day">${w.base_salary_per_day ? Number(w.base_salary_per_day).toLocaleString('en-IN') : '—'}</td>
                                    <td data-label="Pay Type">${w.monthly_salaried ? 'Monthly' : 'Daily'}</td>
                                    <td class="records-cell" data-label="Records Held">${w.attendance_records} attendance · ${w.salary_records} salary</td>
                                    <td class="edit-actions-cell" style="white-space: nowrap;">
                                        <button class="edit-restore-btn" onclick="restoreWorker(${w.worker_id}, '${escapeHtml(w.name)}')">Restore</button>
                                        <span class="edit-status" id="restoreStatus_${w.worker_id}"></span>
                                    </td>
                                </tr>
                            `).join('')}
                        </tbody>
                    </table>
                </div>
            </div>
        `;
}

async function restoreWorker(workerId, workerName) {
    const status = document.getElementById(`restoreStatus_${workerId}`);
    const row = document.getElementById(`archivedRow_${workerId}`);
    const btn = row ? row.querySelector('.edit-restore-btn') : null;

    if (btn) { btn.disabled = true; btn.textContent = 'Restoring...'; }
    if (status) status.textContent = '';

    try {
        const response = await fetch(`/api/salary/worker/${workerId}/restore`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' }
        });
        if (!response.ok) {
            const err = await response.json();
            throw new Error(err.error || 'Failed to restore');
        }

        showMessage(`${workerName} restored to the roster`, 'success');
        // Reload both rosters: the worker moves from one table to the other.
        // The filter bar lives outside the container, so the filters survive.
        await loadWorkerEditor();
        await refreshSalaryData();
    } catch (error) {
        if (status) {
            status.textContent = 'Restore failed';
            status.className = 'edit-status error';
        }
        if (btn) { btn.disabled = false; btn.textContent = 'Restore'; }
        console.error(error);
    }
}

// Keep the "N archived" line under the active table truthful after an archive,
// patching it in place rather than redrawing the whole tab.
function updateArchivedHint() {
    const n = workerEditorData.archived.length;
    const existing = document.querySelector('.archived-hint');

    if (workerFilterValues().status !== 'active' || !n) {
        if (existing) existing.remove();
        return;
    }

    const html = `${n} archived worker${n === 1 ? '' : 's'} —
                  <button type="button" class="link-btn" onclick="showArchivedWorkers()">show</button>`;
    if (existing) {
        existing.innerHTML = html;
        return;
    }
    const section = document.querySelector('#workerEditorContainer .edit-section');
    if (!section) return;
    const p = document.createElement('p');
    p.className = 'archived-hint';
    p.innerHTML = html;
    section.after(p);
}

// Pull the archived roster again and redraw, without touching the active table
// (so half-typed edits in other rows survive an archive).
async function refreshArchivedWorkers() {
    try {
        const r = await fetch('/api/salary/workers/archived');
        if (!r.ok) return;
        workerEditorData.archived = await r.json();
        workerEditorData.active = workerEditorData.active.filter(
            w => !workerEditorData.archived.some(a => a.worker_id === w.worker_id)
        );
    } catch (e) {
        console.error(e);
    }
}

function markEditChanged(input) {
    const current = input.type === 'checkbox' ? String(input.checked) : input.value;
    if (current !== input.dataset.original) {
        input.classList.add('changed');
    } else {
        input.classList.remove('changed');
    }
}

// Flip the segmented Daily/Monthly wages toggle for a worker row and mark it
// changed (vs the value loaded from the server) so unsaved edits stand out.
function setPayType(workerId, value) {
    const toggle = document.getElementById(`payType_${workerId}`);
    if (!toggle) return;
    toggle.dataset.value = value;
    toggle.querySelectorAll('.pay-type-opt').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.val === value);
    });
    toggle.classList.toggle('changed', value !== toggle.dataset.original);
}

async function saveWorkerDetails(workerId) {
    const row = document.getElementById(`editRow_${workerId}`);
    const status = document.getElementById(`editStatus_${workerId}`);

    const name = row.querySelector('.edit-name').value.trim().toUpperCase();
    // Tag-qualified: custom-select.js copies the select's className onto its
    // trigger <button> (placed before the select), so a bare '.edit-designation'
    // would match the button (value always '') instead of the real select.
    const designation = row.querySelector('select.edit-designation').value;
    const team = row.querySelector('select.edit-team').value;
    const basePay = parseFloat(row.querySelector('.edit-base-pay').value) || 0;
    const toggle = document.getElementById(`payType_${workerId}`);
    const monthlySalaried = toggle.dataset.value === 'monthly';

    if (!name) {
        status.textContent = 'Name required';
        status.className = 'edit-status error';
        return;
    }

    // Did anything that changes pay actually change? (Name/designation are just
    // labels — they save silently and never re-price a month.) Pay-impacting
    // changes apply to this month and every later month; earlier months stay
    // frozen at what was already paid, so a quick confirm is enough.
    const baseChanged = basePay !== (parseFloat(row.querySelector('.edit-base-pay').dataset.original) || 0);
    const typeChanged = toggle.dataset.value !== toggle.dataset.original;

    if (baseChanged || typeChanged) {
        const rule = monthlySalaried
            ? 'paid monthly wages (overtime tracked but NOT paid)'
            : 'paid daily wages (overtime paid at the hourly rate)';
        const ok = confirm(
            `${name} will be ${rule}` +
            (baseChanged ? ` at ${formatCurrency(basePay)}/day` : '') +
            `.\n\nThis applies to the current month and going forward, plus any ` +
            `earlier month that was never priced (no rate stored, total ₹0). ` +
            `Months already paid at a real rate stay unchanged.`
        );
        if (!ok) return;
    }

    await submitWorkerDetails(workerId, {
        name, designation, team, base_salary_per_day: basePay,
        monthly_salaried: monthlySalaried,
        pagarbook_staff_id: row.querySelector('.edit-staff-id').value.trim()
    });
}

// PUT the worker payload and reflect the result in the row. Pay-impacting
// changes re-price the current month and forward server-side; earlier months
// stay frozen.
async function submitWorkerDetails(workerId, payload) {
    const row = document.getElementById(`editRow_${workerId}`);
    const btn = row.querySelector('.edit-save-btn');
    const status = document.getElementById(`editStatus_${workerId}`);
    const toggle = document.getElementById(`payType_${workerId}`);

    btn.disabled = true;
    btn.textContent = 'Saving...';
    status.textContent = '';

    try {
        const response = await fetch(`/api/salary/worker/${workerId}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
        });

        if (!response.ok) {
            const err = await response.json();
            throw new Error(err.error || 'Failed to save');
        }

        const result = await response.json();

        // Update original values so changed highlighting clears
        row.querySelector('.edit-name').dataset.original = payload.name;
        row.querySelector('select.edit-designation').dataset.original = payload.designation;
        row.querySelector('select.edit-team').dataset.original = payload.team || '';
        row.querySelector('.edit-base-pay').dataset.original = payload.base_salary_per_day;
        const newType = payload.monthly_salaried ? 'monthly' : 'daily';
        toggle.dataset.original = newType;
        toggle.classList.remove('changed');
        row.querySelectorAll('.edit-input').forEach(inp => inp.classList.remove('changed'));

        btn.textContent = 'Saved';
        btn.classList.add('saved');
        // Say how many months the change actually re-priced. Silence here was
        // why a pay-type flip felt like it "did nothing" — a worker whose only
        // affected months were already settled genuinely re-prices 0 months.
        const months = result.repriced_month_labels || [];
        status.textContent = months.length
            ? `Re-priced ${months.join(', ')}`
            : 'Saved — no months re-priced';
        status.className = 'edit-status success';

        // Re-priced months change monthly totals — refresh the summary.
        await refreshSalaryData();

        setTimeout(() => {
            btn.textContent = 'Save';
            btn.classList.remove('saved');
            status.textContent = '';
        }, 4000);

    } catch (error) {
        status.textContent = 'Error';
        status.className = 'edit-status error';
        console.error(error);
    } finally {
        btn.disabled = false;
    }
}

async function deleteWorker(workerId, workerName) {
    if (!confirm(`Remove worker "${workerName}" (ID: ${workerId}) from the roster?\n\nThey are archived, not erased: their attendance and salary records are kept, and past months still appear in the salary summary and reports.`)) {
        return;
    }

    const row = document.getElementById(`editRow_${workerId}`);
    const status = document.getElementById(`editStatus_${workerId}`);
    const deleteBtn = row.querySelector('.edit-delete-btn');

    deleteBtn.disabled = true;
    deleteBtn.textContent = 'Removing...';
    status.textContent = '';

    try {
        const response = await fetch(`/api/salary/worker/${workerId}`, {
            method: 'DELETE',
            headers: { 'Content-Type': 'application/json' }
        });

        if (!response.ok) {
            const err = await response.json();
            throw new Error(err.error || 'Failed to remove');
        }

        const result = await response.json();

        row.style.transition = 'opacity 0.3s';
        row.style.opacity = '0';
        setTimeout(() => {
            row.remove();
            // Update the worker count in the section header
            document.querySelectorAll('.edit-section').forEach(section => {
                const rows = section.querySelectorAll('tbody tr');
                const countSpan = section.querySelector('.count');
                if (countSpan) countSpan.textContent = `(${rows.length})`;
            });
        }, 300);

        showMessage(result.mode === 'archived'
            ? `${workerName} archived — records kept, restore any time from the Archived list`
            : `${workerName} removed (had no records)`, 'success');

        // Drop them from the in-memory roster, then pull the archive again so
        // the hint and the Archived table are current. Deliberately does NOT
        // redraw the active table, so unsaved edits in other rows survive.
        workerEditorData.active = workerEditorData.active.filter(w => w.worker_id !== workerId);
        await refreshArchivedWorkers();
        updateArchivedHint();

        // The worker leaves the roster but their salary rows stay — refresh the
        // summary so it reflects the archive rather than a deletion.
        await refreshSalaryData();

    } catch (error) {
        status.textContent = 'Remove failed';
        status.className = 'edit-status error';
        deleteBtn.textContent = 'Delete';
        deleteBtn.disabled = false;
        console.error(error);
    }
}

// ============================================
// ADD WORKER
// ============================================

async function addNewWorker(e) {
    e.preventDefault();

    const name = document.getElementById('newName').value.trim().toUpperCase();
    const designation = document.getElementById('newDesignation').value;
    const team = document.getElementById('newTeam').value;
    const baseSalary = parseFloat(document.getElementById('newSalary').value) || 0;

    if (!name) {
        alert('Name is required');
        return;
    }

    try {
        const response = await fetch('/api/labours', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                name: name,
                designation: designation,
                team: team,
                base_salary_per_day: baseSalary,
                pagarbook_staff_id: document.getElementById('newStaffId').value.trim()
            })
        });

        if (!response.ok) {
            const err = await response.json();
            alert(err.error || 'Failed to add worker');
            return;
        }

        closeAddModal();
        document.getElementById('addWorkerForm').reset();

        // Refresh the editor list (if loaded) and the summary filters/data.
        workersLoaded = false;
        if (currentSalaryPanel === 'workers') {
            loadWorkerEditor();
            workersLoaded = true;
        }
        loadSalaryFilters();

        showMessage(`Worker "${name}" added successfully!`, 'success');
    } catch (error) {
        alert('Error adding worker');
        console.error(error);
    }
}

function closeAddModal() {
    document.getElementById('addModal').style.display = 'none';
}

// ============================================
// HELPERS
// ============================================

function escapeHtml(str) {
    const div = document.createElement('div');
    div.textContent = str;
    return div.innerHTML;
}

function showMessage(text, type) {
    const msg = document.getElementById('message');
    if (!msg) return;
    msg.textContent = text;
    msg.className = `message ${type}`;
    msg.style.display = 'block';
    setTimeout(() => { msg.style.display = 'none'; }, 4000);
}
