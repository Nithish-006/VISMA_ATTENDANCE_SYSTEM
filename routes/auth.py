"""Sign-in: one shared password for the office, another for the supervisors.

Every request is checked in one place (`check_access`), and anything not listed
below is office-only, so a new route is locked until someone opens it up.

The passwords and the signing key come only from environment variables
(OFFICE_PASSWORD, SUPERVISOR_PASSWORD, SECRET_KEY) - the repository is public.
While any of them is missing nobody can sign in: the app stays shut rather than
running open. Password length is the owner's choice; only SECRET_KEY has a
minimum, since guessing it would allow forged sign-ins.
"""
import hashlib
import hmac
import time

from flask import (Blueprint, current_app, g, jsonify, redirect,
                   render_template, request, session, url_for)

auth_bp = Blueprint('auth', __name__)

OFFICE, SUPERVISOR = 'office', 'supervisor'

# No sign-in needed. The finance app's feed checks its own X-API-Key.
PUBLIC = {'static', 'auth.login', 'auth.logout', 'health_check',
          'salary.get_project_salary'}

# What the supervisors' tagging screen uses, and nothing more: they tag, the
# office reads the results. Everything else is office-only.
SUPERVISOR_ALLOWED = {
    'index', 'attendance_page',
    'attendance.get_supervisors', 'attendance.get_labours',
    'attendance.get_day_roster', 'attendance.get_projects_registry',
    'attendance.mark_attendance', 'attendance.delete_attendance',
}

# What the 6 AM PagarBook robot may call, with the X-Robot-Key header.
ROBOT_ALLOWED = {'pagarbook.apply_upload'}

# Pay never leaves the server for a supervisor, whichever endpoint returns it.
PAY_FIELDS = {'base_salary_per_day', 'monthly_salaried', 'salary',
              'total_salary', 'labor_cost'}

# How long a sign-in lasts.
SESSION_SECONDS = {OFFICE: 7 * 86400, SUPERVISOR: 30 * 86400}

# The defaults in config.py and .env.example are public knowledge.
KNOWN_SECRETS = {'dev-secret-key', 'change-me'}

# Wrong passwords allowed per address before sign-in pauses for it. Kept in
# memory: a restart clears it, which is fine for slowing down guessing.
MAX_FAILURES = 10
FAILURE_WINDOW = 600
_failures = {}

# Where a sign-in may return to. A fixed list, so `next` can't lead off-site.
RETURN_TO = {'/attendance', '/salary', '/pagarbook'}


def _password(role):
    key = 'OFFICE_PASSWORD' if role == OFFICE else 'SUPERVISOR_PASSWORD'
    return (current_app.config.get(key) or '').strip()


def setup_problems():
    """What still has to be set before anyone can sign in ([] when ready)."""
    problems = []
    secret = current_app.config.get('SECRET_KEY') or ''
    if secret in KNOWN_SECRETS or len(secret) < 32:
        problems.append('SECRET_KEY must be a random value of at least 32 characters.')
    for role, name in ((OFFICE, 'OFFICE_PASSWORD'), (SUPERVISOR, 'SUPERVISOR_PASSWORD')):
        if not _password(role):
            problems.append(f'{name} is not set.')
    if not problems and _password(OFFICE) == _password(SUPERVISOR):
        problems.append('OFFICE_PASSWORD and SUPERVISOR_PASSWORD must be different.')
    return problems


def _stamp(role):
    """Ties a session to the current password: changing it signs everyone out."""
    return hmac.new(current_app.config['SECRET_KEY'].encode(),
                    f'{role}:{_password(role)}'.encode(), hashlib.sha256).hexdigest()[:32]


def current_role():
    """The signed-in role, or None."""
    role = session.get('role')
    if role not in SESSION_SECONDS or setup_problems():
        return None
    age = time.time() - session.get('at', 0)
    if not 0 <= age < SESSION_SECONDS[role]:
        return None
    if not hmac.compare_digest(str(session.get('stamp', '')), _stamp(role)):
        return None
    return role


def robot_key_ok():
    """True when the request carries the PagarBook robot's key."""
    key = (current_app.config.get('PAGARBOOK_ROBOT_KEY') or '').strip()
    given = request.headers.get('X-Robot-Key', '')
    return len(key) >= 32 and hmac.compare_digest(given.encode(), key.encode())


def check_access():
    """before_request: let the request through, or send it to sign-in."""
    g.role = current_role()
    if request.endpoint in ROBOT_ALLOWED and robot_key_ok():
        return None
    # An unknown URL has no endpoint; it falls through to the sign-in check.
    if request.endpoint in PUBLIC or g.role == OFFICE:
        return None
    if g.role == SUPERVISOR and request.endpoint in SUPERVISOR_ALLOWED:
        return None

    is_api = request.path.startswith('/api/')
    if g.role == SUPERVISOR:
        if is_api:
            return jsonify({'error': 'Only the office can do this.'}), 403
        return redirect(url_for('attendance_page'))
    if is_api:
        return jsonify({'error': 'Please sign in again.'}), 401
    target = request.path if request.path in RETURN_TO else None
    return redirect(url_for('auth.login', next=target))


def _without_pay(value):
    if isinstance(value, dict):
        return {k: _without_pay(v) for k, v in value.items() if k not in PAY_FIELDS}
    if isinstance(value, list):
        return [_without_pay(v) for v in value]
    return value


def protect_response(response):
    """after_request: strip pay for supervisors, and keep pages out of caches."""
    if g.get('role') == SUPERVISOR and response.is_json:
        response.set_data(current_app.json.dumps(_without_pay(response.get_json())))
    if request.endpoint != 'static':
        response.headers['Cache-Control'] = 'no-store'
    return response


def _address():
    # Railway's proxy puts the visitor's address in X-Real-IP.
    return request.headers.get('X-Real-IP') or request.remote_addr or ''


def _recent_failures(address):
    now = time.time()
    for key in [k for k, times in _failures.items() if now - times[-1] >= FAILURE_WINDOW]:
        del _failures[key]
    return [t for t in _failures.get(address, []) if now - t < FAILURE_WINDOW]


@auth_bp.route('/login', methods=['GET', 'POST'])
def login():
    target = request.values.get('next')
    if target not in RETURN_TO:
        target = None

    problems = setup_problems()
    if problems:
        return render_template('login.html', problems=problems), 503

    if request.method == 'GET':
        if g.role:
            return redirect(url_for('index'))
        return render_template('login.html', next=target, role=SUPERVISOR)

    role = OFFICE if request.form.get('role') == OFFICE else SUPERVISOR
    address = _address()
    failures = _recent_failures(address)
    if len(failures) >= MAX_FAILURES:
        return render_template('login.html', next=target, role=role,
                               error='Too many wrong passwords. Try again in 10 minutes.'), 429

    given = (request.form.get('password') or '').strip()
    if not hmac.compare_digest(given.encode(), _password(role).encode()):
        _failures[address] = failures + [time.time()]
        return render_template('login.html', next=target, role=role,
                               error='That password is not right.'), 401

    _failures.pop(address, None)
    session.clear()
    session.permanent = True
    session.update(role=role, at=time.time(), stamp=_stamp(role))
    if role == SUPERVISOR:
        return redirect(url_for('attendance_page'))
    return redirect(target or url_for('index'))


@auth_bp.route('/logout', methods=['POST'])
def logout():
    session.clear()
    return redirect(url_for('auth.login'))
