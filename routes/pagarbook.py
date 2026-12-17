"""Office side of biometric attendance: upload PagarBook's Muster Roll, then
fix any present worker-day that has no project.

Who does what (decided 2026-12-18):
  * Workers face-punch in PagarBook. That is the ONLY record of who came and
    for how long - supervisors can no longer mark anyone present.
  * Supervisors open this app and tag which project each worker is on.
  * Every morning the office uploads the Muster Roll here. The upload writes
    status (P/A), punch times and OT onto the same attendance rows the
    supervisors tagged, so every existing summary, salary view and the finance
    app's feed keep working unchanged.

Upload is two steps - /preview (reads the file, changes nothing) and /apply
(the same file again, writes) - so the office sees what will change first.
"""
import json
import os
from collections import Counter
from datetime import datetime, date, timedelta

from flask import Blueprint, request, jsonify
from sqlalchemy import or_

from models import db, Attendance, Worker, PagarbookUpload
from routes.attendance import ist_now, _recalculate_monthly_salaries
from services.pagarbook_muster import parse_muster, MusterError, DayRecord
from services.projects_registry import get_projects, ProjectsRegistryError

pagarbook_bp = Blueprint('pagarbook', __name__)

MAX_UPLOAD_BYTES = 5 * 1024 * 1024


def start_date():
    """Days before this are never touched by an upload (the app's own
    supervisor-marked history stays as it was)."""
    raw = os.environ.get('PAGARBOOK_START_DATE', '2026-12-01')
    return datetime.strptime(raw, '%Y-%m-%d').date()


def _read_upload():
    f = request.files.get('file')
    if f is None or not f.filename:
        raise MusterError('Choose the Muster Roll Excel file first.')
    data = f.read(MAX_UPLOAD_BYTES + 1)
    if len(data) > MAX_UPLOAD_BYTES:
        raise MusterError('That file is too large to be a Muster Roll.')
    return f.filename, data


def _plan(muster):
    """Match the muster to workers and decide every write. Pure: no DB writes."""
    today = ist_now().date()
    first = start_date()
    by_staff = {w.pagarbook_staff_id: w for w in
                Worker.query.filter(Worker.pagarbook_staff_id.isnot(None)).all()}

    skipped_monthly, unknown_staff = [], []
    for sid, name, stype in muster.staff:
        if sid in by_staff:
            continue
        if 'monthly' in (stype or '').lower():
            skipped_monthly.append(f'{sid} {name}')
        else:
            unknown_staff.append(f'{sid} {name}')

    # Today is never applied: people are still at work, so a missing punch-out
    # (or a late punch-in) would show as a wrong OT or a false "no punch".
    # Tomorrow's upload covers it.
    days = [r for r in muster.days
            if r.staff_id in by_staff and first <= r.date < today]
    existing = {}
    span = [d for d in muster.dates if first <= d < today]
    if span and by_staff:
        ids = {w.id for w in by_staff.values()}
        lo, hi = min(span), max(span)
        for a in Attendance.query.filter(Attendance.worker_id.in_(ids),
                                         Attendance.date >= lo, Attendance.date <= hi).all():
            existing[(a.worker_id, a.date)] = a

    # A tag on a day the sheet covers but where PagarBook has no record at all
    # ('-': not punched, not even marked absent) must not stay "present" on the
    # supervisor's word alone - that is exactly the hole biometrics closes.
    in_sheet = {sid for sid, _, _ in muster.staff}
    have = {(r.staff_id, r.date) for r in muster.days}
    covered = [d for d in muster.dates if first <= d < today]
    for sid, w in by_staff.items():
        if sid not in in_sheet:
            continue
        for d in covered:
            cur = existing.get((w.id, d))
            if (sid, d) not in have and cur is not None and cur.status == 'P':
                days.append(DayRecord(
                    staff_id=sid, staff_name=w.name, staff_type='', date=d, state='-',
                    status='A', punch_in=None, punch_out=None, worked_minutes=None,
                    ot_hours=0.0, note='Tagged, but PagarBook has no record for this day - set absent'))

    ops, warnings, changes = [], [], []
    counts = Counter()
    for r in days:
        w = by_staff[r.staff_id]
        if r.note:
            warnings.append({'date': r.date.isoformat(), 'name': w.name, 'note': r.note})
        if r.status is None:
            counts['not_applied'] += 1
            continue
        cur = existing.get((w.id, r.date))
        old_status = cur.status if cur else None
        old_ot = float(cur.ot_hours or 0) if cur else 0.0
        counts['present' if r.status == 'P' else 'absent'] += 1
        if cur is None:
            counts['new_rows'] += 1
        changed = cur is None or old_status != r.status or abs(old_ot - r.ot_hours) > 0.001
        if cur is not None and old_status != r.status:
            changes.append({'date': r.date.isoformat(), 'name': w.name,
                            'from': old_status, 'to': r.status,
                            'project': cur.project or ''})
        if changed:
            counts['changed'] += 1
        if r.status == 'P' and not (cur and cur.project):
            counts['no_project'] += 1
        ops.append((w, r, cur, changed))

    summary = {
        'date_from': min((r.date for r in days), default=None),
        'date_to': max((r.date for r in days), default=None),
        'workers': len({r.staff_id for r in days}),
        'present_days': counts['present'],
        'absent_days': counts['absent'],
        'ot_hours': round(sum(r.ot_hours for _, r, _, _ in ops), 1),
        'days_changed': counts['changed'],
        'new_rows': counts['new_rows'],
        'not_applied': counts['not_applied'],
        'present_without_project': counts['no_project'],
        'status_changes': sorted(changes, key=lambda c: (c['date'], c['name'])),
        'warnings': sorted(warnings, key=lambda c: (c['date'], c['name'])),
        'skipped_monthly_staff': skipped_monthly,
        'unknown_staff': unknown_staff,
        'ignored_before': first.isoformat(),
    }
    for k in ('date_from', 'date_to'):
        summary[k] = summary[k].isoformat() if summary[k] else None
    return ops, summary


@pagarbook_bp.route('/api/pagarbook/preview', methods=['POST'])
def preview_upload():
    try:
        _, data = _read_upload()
        muster = parse_muster(data, ist_now().date())
        _, summary = _plan(muster)
    except MusterError as e:
        return jsonify({'error': str(e)}), 400
    return jsonify(summary)


@pagarbook_bp.route('/api/pagarbook/apply', methods=['POST'])
def apply_upload():
    try:
        filename, data = _read_upload()
        muster = parse_muster(data, ist_now().date())
        ops, summary = _plan(muster)
    except MusterError as e:
        return jsonify({'error': str(e)}), 400

    now = datetime.utcnow()
    affected = set()
    for w, r, cur, changed in ops:
        if cur is None:
            cur = Attendance(worker_id=w.id, date=r.date, role=w.designation)
            db.session.add(cur)
        cur.status = r.status
        cur.ot_hours = r.ot_hours
        cur.pb_state = r.state
        cur.punch_in = r.punch_in
        cur.punch_out = r.punch_out
        cur.worked_minutes = r.worked_minutes
        cur.pb_synced_at = now
        affected.add((w.id, r.date.year, r.date.month))

    if ops:
        db.session.add(PagarbookUpload(
            filename=filename[:255],
            date_from=summary['date_from'] and date.fromisoformat(summary['date_from']),
            date_to=summary['date_to'] and date.fromisoformat(summary['date_to']),
            days_written=len(ops),
            days_changed=summary['days_changed'],
            summary=json.dumps({k: v for k, v in summary.items()
                                if k not in ('status_changes', 'warnings')}),
        ))
    db.session.commit()
    _recalculate_monthly_salaries(affected)
    summary['applied'] = True
    return jsonify(summary)


@pagarbook_bp.route('/api/pagarbook/uploads', methods=['GET'])
def list_uploads():
    rows = PagarbookUpload.query.order_by(PagarbookUpload.id.desc()).limit(10).all()
    return jsonify([u.to_dict() for u in rows])


def _row(a, names):
    return {
        'worker_id': a.worker_id,
        'name': names.get(a.worker_id, f'Worker {a.worker_id}'),
        'date': a.date.isoformat(),
        'punch_in': a.punch_in,
        'punch_out': a.punch_out,
        'project': a.project or '',
        'ot_hours': float(a.ot_hours or 0),
    }


@pagarbook_bp.route('/api/pagarbook/checks', methods=['GET'])
def checks():
    """The office's daily check list.

    no_project   - punched in (PagarBook says present) but no supervisor tagged
                   a project. Their wages would land on no project.
    no_punch     - a supervisor tagged a project but PagarBook says absent.
                   Nothing is paid; shown so the office can ask why.
    not_uploaded - tagged on a past day that no upload has covered yet, so
                   its "present" is still only the supervisor's word.
    """
    first = start_date()
    today = ist_now().date()
    names = {w.id: w.name for w in Worker.query.all()}

    no_project = Attendance.query.filter(
        Attendance.date >= first, Attendance.status == 'P',
        Attendance.pb_state.isnot(None),
        or_(Attendance.project.is_(None), Attendance.project == '')
    ).order_by(Attendance.date.desc()).all()

    no_punch = Attendance.query.filter(
        Attendance.date >= max(first, today - timedelta(days=31)),
        Attendance.status == 'A', Attendance.pb_state.isnot(None),
        Attendance.project.isnot(None), Attendance.project != ''
    ).order_by(Attendance.date.desc()).all()

    not_uploaded = Attendance.query.filter(
        Attendance.date >= first, Attendance.date < today,
        Attendance.pb_state.is_(None)
    ).order_by(Attendance.date.desc()).all()

    last = PagarbookUpload.query.order_by(PagarbookUpload.id.desc()).first()
    return jsonify({
        'no_project': [_row(a, names) for a in no_project],
        'no_punch': [_row(a, names) for a in no_punch],
        'not_uploaded': [_row(a, names) for a in not_uploaded],
        'last_upload': last.to_dict() if last else None,
    })


@pagarbook_bp.route('/api/pagarbook/assign-project', methods=['POST'])
def assign_project():
    """Set the project on present worker-days from the check list.

    Only the project (and optionally the work) changes - presence and OT stay
    PagarBook's, so this can't be used to pay anyone.
    """
    data = request.get_json() or {}
    project = (data.get('project') or '').strip()
    items = data.get('items') or []
    if not project or not items:
        return jsonify({'error': 'Choose a project and at least one row.'}), 400
    try:
        valid = {p['value'] for p in get_projects()['projects']}
    except ProjectsRegistryError:
        return jsonify({'error': 'Projects registry is unavailable. Please try again shortly.'}), 503
    if project not in valid:
        return jsonify({'error': 'Pick the project from the list.'}), 400

    done = 0
    for it in items:
        try:
            d = datetime.strptime(it.get('date', ''), '%Y-%m-%d').date()
            wid = int(it.get('worker_id'))
        except (ValueError, TypeError):
            continue
        a = Attendance.query.filter_by(worker_id=wid, date=d).first()
        if a is None or a.status != 'P':
            continue
        a.project = project
        if data.get('work'):
            a.work = data['work']
        done += 1
    db.session.commit()
    return jsonify({'updated': done})
