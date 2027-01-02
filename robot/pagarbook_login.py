"""Sign the 6 AM robot in to PagarBook (once a year, or after a sign-out).

Run on your own computer, from the repository folder:

    venv\\Scripts\\python.exe robot\\pagarbook_login.py

A browser window opens at PagarBook. Sign in with the phone number and OTP as
usual. When the dashboard shows, the window closes by itself and the
sign-in is sent to Railway as PAGARBOOK_SESSION of the robot service (the
Railway CLI must be signed in and linked to the project). It never goes into
the repository. The first time, it also makes PAGARBOOK_ROBOT_KEY and sets
it on both the robot and the app.

This is its own PagarBook sign-in, apart from anyone's browser: signing out of
PagarBook elsewhere does not end it, but "sign out of all devices" does.
"""
import base64
import gzip
import json
import secrets
import shutil
import subprocess
import sys
import time

from playwright.sync_api import sync_playwright

SERVICE = 'pagarbook-robot'
APP_SERVICE = 'VISMA_ATTENDANCE_SYSTEM'
WAIT_MINUTES = 10

SIGNED_IN = """() => {
  try {
    const g = JSON.parse(JSON.parse(localStorage.getItem('persist:root')).globalState);
    return !!(g.loggedIn && g.authToken);
  } catch (e) { return false; }
}"""


def main():
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=False)
        context = browser.new_context(viewport={'width': 1200, 'height': 850})
        page = context.new_page()
        page.goto('https://web.pagarbook.com/login')
        print('Sign in to PagarBook in the window that opened (phone number and OTP).')
        deadline = time.time() + WAIT_MINUTES * 60
        while time.time() < deadline:
            try:
                if page.evaluate(SIGNED_IN):
                    break
            except Exception:
                pass  # the page is changing; try again
            time.sleep(2)
        else:
            sys.exit(f'Not signed in after {WAIT_MINUTES} minutes; nothing saved.')
        time.sleep(3)  # let PagarBook finish writing its sign-in
        state = context.storage_state()
        browser.close()

    railway = shutil.which('railway')
    if not railway:
        sys.exit('Signed in, but the Railway CLI is not installed; nothing saved.')
    value = base64.b64encode(gzip.compress(json.dumps(state).encode())).decode()
    set_variable(railway, SERVICE, 'PAGARBOOK_SESSION', value)
    if not has_variable(railway, SERVICE, 'PAGARBOOK_ROBOT_KEY'):
        key = secrets.token_urlsafe(36)
        set_variable(railway, APP_SERVICE, 'PAGARBOOK_ROBOT_KEY', key)
        set_variable(railway, SERVICE, 'PAGARBOOK_ROBOT_KEY', key)
        print('Made the robot key and set it on the app and the robot.')
    print(f'Done: the robot is signed in to PagarBook ({SERVICE} on Railway).')


def has_variable(railway, service, name):
    r = subprocess.run([railway, 'variable', 'list', '--service', service, '--json'],
                       capture_output=True, text=True)
    try:
        return bool(json.loads(r.stdout).get(name))
    except ValueError:
        sys.exit(f'Could not read the variables of {service} on Railway. Is this folder '
                 'linked? Run "railway link" and try again.')


def set_variable(railway, service, name, value):
    r = subprocess.run([railway, 'variable', 'set', name, '--stdin',
                        '--service', service], input=value, text=True)
    if r.returncode:
        sys.exit(f'Railway did not take {name} for {service} (see above). Is this folder '
                 'linked? Run "railway link" and try again.')


if __name__ == '__main__':
    main()
