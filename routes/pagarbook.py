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

Upload is one step since 2027-01: the page sends the file straight to /apply,
which writes and then shows what it did. (/preview still exists: the same
plan, nothing written.) It should ask the office as little as possible:
  * a present worker nobody tagged gets their last project from a
    supervisor's tag (up to AUTO_PROJECT_DAYS back), marked project_auto;
  * staff the office said are not workers here are never asked about again.
Only what the app cannot know is left: a new person's pay, and present days
with no recent project to carry.
"""
import json
import os
import re
from collections import Counter
from datetime import datetime, date, timedelta
from difflib import SequenceMatcher

from flask import Blueprint, request, jsonify
from sqlalchemy import or_

from models import db, Attendance, Supervisor, Worker, PagarbookUpload, PagarbookIgnoredStaff, TEAMS
from routes.attendance import ist_now, create_worker, _recalculate_monthly_salaries
from services.pagarbook_muster import parse_muster, MusterError, DayRecord
from services.projects_registry import get_projects, ProjectsRegistryError

pagarbook_bp = Blueprint('pagarbook', __name__)

MAX_UPLOAD_BYTES = 5 * 1024 * 1024

# How far back a present worker nobody tagged takes their project from.
AUTO_PROJECT_DAYS = 7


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


def _same_person_score(a, b):
    """How likely two spellings are one person, 0-1 (KUNDHAN GOWTHAM / KUNDAN
    GOUTAM). First names are compared on their own too, because our list often
    has only the first name."""
    a, b = (re.sub(r'[^A-Z ]', '', n.upper()).split() for n in (a, b))
    if not a or not b:
        return 0.0
    whole = SequenceMatcher(None, ''.join(a), ''.join(b)).ratio()
    first = SequenceMatcher(None, a[0], b[0]).ratio()
    return max(whole, first)


def _new_workers(muster, unknown, unlinked, first, today):
    """Daily staff in the file that no worker here is linked to.

    Each comes with the workers they might already be: adding someone who is
    already on our list under another spelling splits their pay in two.
    """
    present = Counter(r.staff_id for r in muster.days
                      if r.status == 'P' and first <= r.date < today)
    teams = {t.upper(): t for t in TEAMS}
    out = []
    for sid, name in unknown:
        scored = sorted(((_same_person_score(name, w.name), w) for w in unlinked),
                        key=lambda x: (-x[0], x[1].name))
        sheet = re.sub(r'\s*TEAM$', '', muster.staff_sheet.get(sid, '').upper())
        out.append({
            'staff_id': sid,
            'name': name,
            'present_days': present[sid],
            'team': teams.get(sheet, ''),
            'matches': [{
                'worker_id': w.id,
                'name': w.name,
                'designation': w.designation or '',
                'team': w.team or '',
                'rate': float(w.base_salary_per_day or 0),
                'monthly_salaried': bool(w.monthly_salaried),
                'active': bool(w.active),
            } for score, w in scored if score >= 0.8][:5],
        })
    return out


def _plan(muster):
    """Match the muster to workers and decide every write. Pure: no DB writes."""
    today = ist_now().date()
    first = start_date()
    by_staff = {w.pagarbook_staff_id: w for w in
                Worker.query.filter(Worker.pagarbook_staff_id.isnot(None)).all()}

    ignored_ids = {s.staff_id for s in PagarbookIgnoredStaff.query.all()}
    skipped_monthly, unknown, no_staff_id, ignored = [], [], [], []
    for sid, name, stype in muster.staff:
        if sid in by_staff:
            continue
        if sid in ignored_ids:
            ignored.append(f'{sid} {name}')
            continue
        if 'monthly' in (stype or '').lower():
            skipped_monthly.append(f'{sid} {name}')
        elif not sid:
            no_staff_id.append(name)
        else:
            unknown.append((sid, name))

    # Linked workers the file says nothing about: their days stay as they are,
    # so the office must know the upload did not cover them.
    in_sheet = {sid for sid, _, _ in muster.staff}
    missing = sorted(f'{sid} {w.name}' for sid, w in by_staff.items()
                     if w.active and sid not in in_sheet)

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
    have = {(r.staff_id, r.date) for r in muster.days}
    for sid, w in by_staff.items():
        if sid not in in_sheet:
            continue
        for d in sorted(muster.staff_dates[sid]):
            if not first <= d < today:
                continue
            cur = existing.get((w.id, d))
            if (sid, d) not in have and cur is not None and cur.status == 'P':
                days.append(DayRecord(
                    staff_id=sid, staff_name=w.name, staff_type='', date=d, state='-',
                    status='A', punch_in=None, punch_out=None, worked_minutes=None,
                    ot_hours=0.0, note='Tagged, but PagarBook has no record for this day - set absent'))

    unlinked = (Worker.query.filter(Worker.pagarbook_staff_id.is_(None))
                .order_by(Worker.name).all() if unknown else [])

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
        ops.append((w, r, cur, changed))

    auto = _auto_projects(ops)
    auto_list = []
    for w, r, cur, _ in ops:
        if r.status != 'P':
            continue
        if (w.id, r.date) in auto:
            auto_list.append({'date': r.date.isoformat(), 'name': w.name,
                              'project': auto[(w.id, r.date)][0]})
        elif not (cur and cur.project):
            counts['no_project'] += 1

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
        'auto_filled': sorted(auto_list, key=lambda c: (c['date'], c['name'])),
        'ignored_staff': ignored,
        'status_changes': sorted(changes, key=lambda c: (c['date'], c['name'])),
        'warnings': sorted(warnings, key=lambda c: (c['date'], c['name'])),
        'skipped_monthly_staff': skipped_monthly,
        'new_workers': _new_workers(muster, unknown, unlinked, first, today),
        'unlinked_workers': [{
            'worker_id': w.id, 'name': w.name,
            'designation': w.designation or '', 'team': w.team or '',
        } for w in unlinked if w.active],
        'no_staff_id': no_staff_id,
        'missing_workers': missing,
        'staff_in_file': len(muster.staff),
        'sheets': muster.sheets,
        'unread_sheets': muster.unread_sheets,
        'ignored_before': first.isoformat(),
    }
    for k in ('date_from', 'date_to'):
        summary[k] = summary[k].isoformat() if summary[k] else None
    return ops, summary, auto


def _auto_projects(ops):
    """{(worker_id, date): (project, work)} for present days nobody tagged.

    The project is the worker's latest one from a real tag (a supervisor's or
    the office's, never another filled-in one, so a guess can't carry itself
    forward for ever) within AUTO_PROJECT_DAYS before that day. Crews mostly
    stay on one site for days, so this is right far more often than not, and
    a wrong one is easy to correct under "Correct a day". Pure: reads only.
    """
    want = [(w, r) for w, r, cur, _ in ops
            if r.status == 'P' and not (cur and cur.project and not cur.project_auto)]
    if not want:
        return {}
    lo = min(r.date for _, r in want) - timedelta(days=AUTO_PROJECT_DAYS)
    hi = max(r.date for _, r in want)
    tags = {}
    for a in (Attendance.query
              .filter(Attendance.worker_id.in_({w.id for w, _ in want}),
                      Attendance.date >= lo, Attendance.date < hi,
                      Attendance.status == 'P', Attendance.project_auto.is_(False),
                      Attendance.project.isnot(None), Attendance.project != '')
              .order_by(Attendance.date)):
        tags.setdefault(a.worker_id, []).append(a)
    out = {}
    for w, r in want:
        earlier = [a for a in tags.get(w.id, [])
                   if r.date - timedelta(days=AUTO_PROJECT_DAYS) <= a.date < r.date]
        if earlier:
            out[(w.id, r.date)] = (earlier[-1].project, earlier[-1].work)
    return out


@pagarbook_bp.route('/api/pagarbook/preview', methods=['POST'])
def preview_upload():
    try:
        _, data = _read_upload()
        muster = parse_muster(data, ist_now().date())
        _, summary, _ = _plan(muster)
    except MusterError as e:
        return jsonify({'error': str(e)}), 400
    return jsonify(summary)


@pagarbook_bp.route('/api/pagarbook/apply', methods=['POST'])
def apply_upload():
    try:
        filename, data = _read_upload()
        return jsonify(_apply(filename, data))
    except MusterError as e:
        return jsonify({'error': str(e)}), 400


@pagarbook_bp.route('/api/pagarbook/reapply', methods=['POST'])
def reapply_last():
    """Apply the newest upload's file again: after the office adds a new
    person, their days come in without anyone finding the file."""
    last = PagarbookUpload.query.order_by(PagarbookUpload.id.desc()).first()
    if last is None or not last.file_data:
        return jsonify({'error': 'No stored Muster Roll. Upload one by hand.'}), 400
    if not _made_today(last):
        # Read again on a later day, the file's last day (then still "today",
        # so blank) would turn everyone absent.
        return jsonify({'error': "The stored Muster Roll is from an earlier day. Their days come in with the next upload."}), 400
    try:
        return jsonify(_apply(last.filename or 'Muster Roll.xlsx', last.file_data))
    except MusterError as e:
        return jsonify({'error': str(e)}), 400


def _apply(filename, data):
    """Write the Muster Roll onto attendance and log the upload. Raises
    MusterError for a file that can't be read."""
    muster = parse_muster(data, ist_now().date())
    ops, summary, auto = _plan(muster)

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
        if (w.id, r.date) in auto:
            cur.project, work = auto[(w.id, r.date)]
            cur.work = work or cur.work
            cur.project_auto = True
        elif r.status != 'P' and cur.project_auto:
            # Filled in on an earlier upload, but PagarBook now says absent.
            cur.project = cur.work = None
            cur.project_auto = False
        affected.add((w.id, r.date.year, r.date.month))

    if ops or summary['new_workers']:
        # Only the newest upload keeps its file.
        PagarbookUpload.query.filter(PagarbookUpload.file_data.isnot(None)).update(
            {PagarbookUpload.file_data: None}, synchronize_session=False)
        db.session.add(PagarbookUpload(
            filename=filename[:255],
            date_from=summary['date_from'] and date.fromisoformat(summary['date_from']),
            date_to=summary['date_to'] and date.fromisoformat(summary['date_to']),
            days_written=len(ops),
            days_changed=summary['days_changed'],
            summary=json.dumps({k: v for k, v in summary.items()
                                if k not in ('status_changes', 'warnings', 'unlinked_workers',
                                             'auto_filled')}),
            file_data=data,
        ))
    db.session.commit()
    _recalculate_monthly_salaries(affected)
    summary['applied'] = True
    return summary


@pagarbook_bp.route('/api/pagarbook/workers', methods=['POST'])
def add_workers():
    """Bring the upload's new people into our app (decided 2026-12-26: this is
    how face-punch workers are added; PagarBook is where they are created).

    Each item is either linked to a worker we already have (`worker_id`: only
    the Staff ID is set, their pay and team stay as they are), created with
    the designation, team and day rate the office filled in, or (`ignore`)
    put on the list of staff who are not workers here, so no upload asks about
    them again. All or nothing, so a mistake on one row never leaves the list
    half added.
    """
    items = (request.get_json() or {}).get('workers') or []
    if not items:
        return jsonify({'error': 'Nothing to add.'}), 400

    errors, seen_ids, seen_workers, added, linked, ignore = {}, set(), set(), [], [], []
    for it in items:
        sid = str(it.get('staff_id') or '').strip()
        name = str(it.get('name') or '').strip()
        if not sid or not name:
            return jsonify({'error': 'A Staff ID or name is missing. Check the file again.'}), 400
        if len(sid) > 20 or len(name) > 100:
            errors[sid] = 'The Staff ID or name is too long.'
            continue
        if sid in seen_ids or Worker.query.filter_by(pagarbook_staff_id=sid).first():
            errors[sid] = 'This Staff ID is already used by a worker here.'
            continue
        seen_ids.add(sid)

        if it.get('ignore'):
            ignore.append((sid, name))
            continue
        if it.get('worker_id'):
            w = db.session.get(Worker, it['worker_id'])
            if w is None:
                errors[sid] = 'That worker no longer exists. Check the file again.'
            elif w.pagarbook_staff_id or w.id in seen_workers:
                errors[sid] = f'{w.name} is already linked to another Staff ID.'
            else:
                seen_workers.add(w.id)
                linked.append((w, sid))
            continue

        designation = str(it.get('designation') or '').strip()
        team = str(it.get('team') or '').strip()
        try:
            rate = float(it.get('base_salary_per_day'))
        except (TypeError, ValueError):
            rate = 0
        if not designation or not team or not 0 < rate < 100000:
            errors[sid] = 'Fill in designation, team and daily rate.'
            continue
        added.append((name, designation, team, rate, sid))

    if errors:
        return jsonify({'error': 'Nothing was added. Fix the marked rows.', 'errors': errors}), 400

    for w, sid in linked:
        w.pagarbook_staff_id = sid
        w.active = True  # an archived worker who is punching again is back
    for args in added:
        create_worker(*args)
    for sid, name in ignore:
        if db.session.get(PagarbookIgnoredStaff, sid) is None:
            db.session.add(PagarbookIgnoredStaff(staff_id=sid, name=name))
    db.session.commit()
    return jsonify({'added': len(added), 'linked': len(linked), 'ignored': len(ignore)}), 201


@pagarbook_bp.route('/api/pagarbook/ignored/<staff_id>', methods=['DELETE'])
def unignore_staff(staff_id):
    """Ask about this PagarBook staff member again on the next upload."""
    row = db.session.get(PagarbookIgnoredStaff, staff_id)
    if row is not None:
        db.session.delete(row)
        db.session.commit()
    return jsonify({'staff_id': staff_id})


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
        'auto': bool(a.project_auto),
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


# The robot uploads at 06:00; after this the office hears if it didn't.
UPLOAD_DUE = (6, 45)


def _made_today(upload):
    """Uploaded today, IST (created_at is UTC)."""
    return bool(upload and upload.created_at and
                (upload.created_at + timedelta(hours=5, minutes=30)).date() == ist_now().date())


@pagarbook_bp.route('/api/pagarbook/todo', methods=['GET'])
def todo():
    """What the office has to do today, for the pop-up on the home screen and
    the one-by-one steps on the PagarBook page.

    upload_missing - no upload yet today (after 06:45): the robot didn't run
    new_workers    - people in the newest file who aren't here yet
    no_project     - present days this month nobody tagged and none could be filled in
    """
    now = ist_now()
    today = now.date()
    last = PagarbookUpload.query.order_by(PagarbookUpload.id.desc()).first()
    # Each morning's file reaches yesterday (today is never applied).
    covered = db.session.query(db.func.max(PagarbookUpload.date_to)).scalar()
    upload_missing = ((now.hour, now.minute) >= UPLOAD_DUE and today - timedelta(days=1) > start_date()
                      and (covered is None or covered < today - timedelta(days=1)))

    new_workers = []
    if last and last.summary:
        try:
            stored = json.loads(last.summary).get('new_workers') or []
        except ValueError:
            stored = []
        linked = {sid for (sid,) in db.session.query(Worker.pagarbook_staff_id)
                  .filter(Worker.pagarbook_staff_id.isnot(None))}
        ignored = {s.staff_id for s in PagarbookIgnoredStaff.query.all()}
        new_workers = [w for w in stored if w['staff_id'] not in linked and w['staff_id'] not in ignored]

    names = {w.id: w.name for w in Worker.query.all()}
    # Yesterday's month only (the robot's cycle): older gaps stay under Daily checks.
    no_project = Attendance.query.filter(
        Attendance.date >= max(start_date(), (today - timedelta(days=1)).replace(day=1)), Attendance.status == 'P',
        Attendance.pb_state.isnot(None),
        or_(Attendance.project.is_(None), Attendance.project == '')
    ).order_by(Attendance.date.desc()).all()

    unlinked = Worker.query.filter(Worker.pagarbook_staff_id.is_(None), Worker.active.is_(True)) \
        .order_by(Worker.name).all() if new_workers else []
    return jsonify({
        'upload_missing': upload_missing,
        'last_upload': last.to_dict() if last else None,
        'can_reapply': bool(last and last.file_data and _made_today(last)),
        'new_workers': new_workers,
        'unlinked_workers': [{'worker_id': w.id, 'name': w.name, 'designation': w.designation or '',
                              'team': w.team or ''} for w in unlinked],
        'no_project': [_row(a, names) for a in no_project],
        'total': int(upload_missing) + len(new_workers) + len({a.date for a in no_project}),
    })


@pagarbook_bp.route('/api/pagarbook/day/<date_str>', methods=['GET'])
def day_projects(date_str):
    """Everyone present on one day with their project, so the office can put a
    wrong one right (supervisors can only change today and yesterday)."""
    try:
        d = datetime.strptime(date_str, '%Y-%m-%d').date()
    except ValueError:
        return jsonify({'error': 'Pick a date.'}), 400
    if not start_date() <= d <= ist_now().date():
        return jsonify({'error': f'Pick a date from {start_date():%d-%m-%Y} to today.'}), 400
    names = {w.id: w.name for w in Worker.query.all()}
    supervisors = {s.id: s.name for s in Supervisor.query.all()}
    rows = [dict(_row(a, names), supervisor=supervisors.get(a.supervisor_id, ''))
            for a in Attendance.query.filter_by(date=d, status='P').all()]
    return jsonify(sorted(rows, key=lambda r: (r['project'], r['name'])))


@pagarbook_bp.route('/api/pagarbook/assign-project', methods=['POST'])
def assign_project():
    """Set or correct the project on present worker-days.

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
        if a is None or a.status != 'P' or not start_date() <= d <= ist_now().date():
            continue
        a.project = project
        a.project_auto = False
        if data.get('work'):
            a.work = data['work']
        done += 1
    db.session.commit()
    return jsonify({'updated': done})
