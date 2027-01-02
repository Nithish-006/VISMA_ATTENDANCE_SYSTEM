"""Every morning at 06:00 IST: get PagarBook's Muster Roll and apply it.

Runs on Railway as a cron service (robot/railway.json). It does what the office
did by hand (see the office guide):
  1. opens web.pagarbook.com in an invisible browser, already signed in;
  2. Reports -> Muster Roll -> yesterday's salary cycle, Staff Id, Excel ->
     Generate Report;
  3. waits for the file under Reports -> Downloads and fetches it;
  4. sends it to the app's /api/pagarbook/apply, the same step as the
     PagarBook Upload page.
The office then only handles what the app lists: new people, present days
with no project, half days.

Environment:
  PAGARBOOK_SESSION    the signed-in PagarBook browser state, made by
                       robot/pagarbook_login.py (secret: full account access)
  APP_URL              the attendance app, e.g. https://....up.railway.app
  PAGARBOOK_ROBOT_KEY  same value as the app's PAGARBOOK_ROBOT_KEY

  python pagarbook_robot.py              download and apply
  python pagarbook_robot.py --save x.xlsx  download only, write the file
Exit code 1 on any failure, so Railway marks the run failed.
"""
import base64
import gzip
import json
import os
import re
import sys
import time
import urllib.request
import uuid
from datetime import datetime, timedelta, timezone

from playwright.sync_api import sync_playwright, TimeoutError as PWTimeout

PB = 'https://web.pagarbook.com'
IST = timezone(timedelta(hours=5, minutes=30))
# How long PagarBook may take to make the file.
REPORT_WAIT_SECONDS = 300
TASK_RE = re.compile(r'/tasks/([0-9a-f-]{36})/', re.I)


class RobotError(Exception):
    pass


def log(msg):
    print(datetime.now(IST).strftime('%H:%M:%S'), msg, flush=True)


def load_session():
    raw = (os.environ.get('PAGARBOOK_SESSION') or '').strip()
    if not raw:
        raise RobotError('PAGARBOOK_SESSION is not set: run robot/pagarbook_login.py.')
    try:
        return json.loads(gzip.decompress(base64.b64decode(raw)))
    except Exception:
        raise RobotError('PAGARBOOK_SESSION is not readable: run robot/pagarbook_login.py again.')


def report_month(now):
    """The salary cycle holding yesterday: on the 1st that is last month.
    Today is never applied, so nothing later is needed."""
    day = (now - timedelta(days=1)).date()
    return day.strftime('%b %Y')  # "Jan 2027", as PagarBook's picker shows it


def muster_tasks(page):
    """{task id: download link} for every Muster Roll under Reports -> Downloads."""
    page.goto(PB + '/reports/downloads', wait_until='domcontentloaded')
    signed_in_or_fail(page)
    try:
        page.wait_for_selector('a[href*="Muster%20Roll"], a[href*="Muster Roll"]', timeout=20000)
    except PWTimeout:
        pass  # no Muster Roll downloaded yet
    links = page.eval_on_selector_all(
        'a[href*="Muster%20Roll"], a[href*="Muster Roll"]', 'els => els.map(e => e.href)')
    found = {}
    for href in links:
        m = TASK_RE.search(href)
        if m:
            found[m.group(1)] = href
    return found


def signed_in_or_fail(page):
    page.wait_for_timeout(1500)
    if '/login' in page.url or '/signup' in page.url:
        raise RobotError('PagarBook sign-in has expired: run robot/pagarbook_login.py again.')


def generate(page, month):
    page.goto(PB + '/reports?search=Muster', wait_until='domcontentloaded')
    signed_in_or_fail(page)
    page.locator('[data-testid="report-download-ATTENDANCE_MUSTER_ROLL"]').click(timeout=30000)
    dialog = page.get_by_role('dialog')
    dialog.get_by_role('button', name='Generate Report').wait_for(timeout=15000)

    staff_id = dialog.get_by_role('checkbox', name=re.compile(r'^staff id$', re.I))
    if not staff_id.is_checked():
        staff_id.check()
    dialog.get_by_role('radio', name='Salary Cycle').check()
    picker = dialog.get_by_role('button', name=re.compile(r'^[A-Z][a-z]{2} \d{4}$'))
    if picker.inner_text().strip() != month:
        picker.click()
        page.get_by_text(month, exact=True).last.click(timeout=10000)
        page.wait_for_timeout(500)
        if picker.inner_text().strip() != month:
            raise RobotError(f'Could not pick {month} in PagarBook\'s report dialog.')
    dialog.get_by_role('radio', name='Excel').check()
    exclude = dialog.get_by_role('checkbox', name='Exclude deactivated staff')
    if exclude.is_checked():
        exclude.uncheck()
    dialog.get_by_role('button', name='Generate Report').click()
    page.wait_for_timeout(3000)


def fetch(url):
    with urllib.request.urlopen(url, timeout=60) as r:
        data = r.read()
    if not data.startswith(b'PK'):
        raise RobotError('The downloaded file is not an Excel file.')
    return data


def download_muster(month):
    session = load_session()
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        try:
            context = browser.new_context(storage_state=session, accept_downloads=True,
                                          viewport={'width': 1280, 'height': 900})
            page = context.new_page()
            before = muster_tasks(page)
            log(f'{len(before)} Muster Roll files already under Downloads')
            generate(page, month)
            log(f'Asked PagarBook for the {month} Muster Roll')
            deadline = time.time() + REPORT_WAIT_SECONDS
            while time.time() < deadline:
                new = {k: v for k, v in muster_tasks(page).items() if k not in before}
                if new:
                    return fetch(next(iter(new.values())))
                page.wait_for_timeout(10000)
            raise RobotError(f'PagarBook did not make the file within {REPORT_WAIT_SECONDS // 60} minutes.')
        finally:
            browser.close()


def apply(data, month):
    app = (os.environ.get('APP_URL') or '').rstrip('/')
    key = os.environ.get('PAGARBOOK_ROBOT_KEY') or ''
    if not app or not key:
        raise RobotError('APP_URL and PAGARBOOK_ROBOT_KEY must be set.')
    boundary = uuid.uuid4().hex
    name = f'Muster Roll {month} (6 AM robot).xlsx'
    body = (f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="{name}"\r\n'
            'Content-Type: application/vnd.openxmlformats-officedocument.spreadsheetml.sheet\r\n\r\n'
            ).encode() + data + f'\r\n--{boundary}--\r\n'.encode()
    req = urllib.request.Request(app + '/api/pagarbook/apply', data=body, method='POST', headers={
        'Content-Type': f'multipart/form-data; boundary={boundary}',
        'X-Robot-Key': key,
    })
    try:
        # Applying recalculates salaries: it can take a few minutes.
        with urllib.request.urlopen(req, timeout=900) as r:
            return json.loads(r.read())
    except urllib.error.HTTPError as e:
        detail = e.read()[:300].decode('utf-8', 'replace')
        raise RobotError(f'The app refused the upload ({e.code}): {detail}')


def main(argv):
    month = report_month(datetime.now(IST))
    data = download_muster(month)
    log(f'Downloaded the Muster Roll ({len(data) // 1024} KB)')
    if len(argv) == 3 and argv[1] == '--save':
        open(argv[2], 'wb').write(data)
        log(f'Saved to {argv[2]}; nothing applied')
        return
    s = apply(data, month)
    log('Applied: {} to {}, {} days changed'.format(s.get('date_from'), s.get('date_to'),
                                                  s.get('days_changed')))
    log('  present {}, absent {}, OT {} h, project filled in {}'.format(
        s.get('present_days'), s.get('absent_days'), s.get('ot_hours'), len(s.get('auto_filled') or [])))
    log('  for the office: {} present with no project, {} new in the file, {} not applied'.format(
        s.get('present_without_project'), len(s.get('new_workers') or []), s.get('not_applied')))


if __name__ == '__main__':
    try:
        main(sys.argv)
    except RobotError as e:
        log(f'FAILED: {e}')
        sys.exit(1)
