"""Sign the 6 AM robot in to PagarBook (once a year, or after a sign-out).

Run on your own computer, from the repository folder:

    venv\\Scripts\\python.exe robot\\pagarbook_login.py

A browser window opens at PagarBook. Sign in with the phone number and OTP as
usual. When the dashboard shows, the window closes by itself and the
sign-in is sent to Railway as PAGARBOOK_SESSION of the robot service (the
Railway CLI must be signed in and linked to the project). It never goes into
the repository.

This is its own PagarBook sign-in, apart from anyone's browser: signing out of
PagarBook elsewhere does not end it, but "sign out of all devices" does.
"""
import base64
import gzip
import json
import shutil
import subprocess
import sys
import time

from playwright.sync_api import sync_playwright

SERVICE = 'pagarbook-robot'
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

    value = base64.b64encode(gzip.compress(json.dumps(state).encode())).decode()
    railway = shutil.which('railway')
    if not railway:
        sys.exit('Signed in, but the Railway CLI is not installed; nothing saved.')
    r = subprocess.run([railway, 'variable', 'set', 'PAGARBOOK_SESSION', '--stdin',
                        '--service', SERVICE], input=value, text=True)
    if r.returncode:
        sys.exit('Railway did not take the sign-in (see above). Is this folder linked? '
                 'Run "railway link" and try again.')
    print(f'Done: the robot is signed in to PagarBook ({SERVICE} on Railway).')


if __name__ == '__main__':
    main()
