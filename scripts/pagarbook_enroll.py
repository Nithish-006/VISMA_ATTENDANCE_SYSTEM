"""One-off: put the PagarBook face-punch workers on biometric attendance.

    python scripts/pagarbook_enroll.py            # dry run: prints what would change
    python scripts/pagarbook_enroll.py --apply    # writes

Run against prod by setting DATABASE_URL for the one command.

What it does (decided 2026-12-18):
  1. Links each worker to their PagarBook Staff ID. Only linked workers can be
     tagged by supervisors and picked up by the Muster Roll upload.
     The 4 monthly supervisors (012 ARJUNAN, 013 DHANAPAL, 016 RAMANAND SING,
     006 THAMBURAJ) are deliberately not linked - the upload skips them.
  2. Sets the day rate to PagarBook's (PagarBook's wages are followed). The
     worker rate is the *current* rate; each month's salary row keeps the rate
     it was priced at, and only months the upload touches (from December) are
     re-priced, so earlier months are unchanged.
  3. Re-prices December for the changed workers.

The names were matched by hand against PagarBook's staff list; each row also
carries the name we expect, and the script refuses to run if a worker id no
longer has that name.
"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from app import create_app  # noqa: E402
from models import db, Worker  # noqa: E402

# PagarBook Staff ID -> (our worker id, our name, PagarBook day rate)
ENROL = {
    '001': (7, 'AMITH', 850),
    '002': (109, 'FANTUSKUMAR', 650),
    '003': (106, 'GANITHKUMAR', 800),
    '004': (98, 'GORELAL', 650),
    '007': (114, 'KUNAL', 1000),
    '008': (108, 'SONUKUMAR', 650),
    '009': (58, 'VINAY', 1000),          # not 95 VINAYKUMAR (Ambeth, monthly)
    '010': (113, 'NANHE BHARTI', 850),
    '011': (60, 'KUNDAN GOUTAM', 850),   # PagarBook spells it KUNDHAN GOWTHAM
    '015': (59, 'ABHISHEK KUMAR', 650),
    '017': (2, 'SURENDHAR CHOUDRY', 700),
    '018': (55, 'DURGESH KUSHWALA', 850),
    '019': (77, 'DHARMENDAR', 650),
    '023': (38, 'DEVENDRA SHA', 850),
}

# PagarBook pays these by the day (OT paid); our app had them as monthly-
# salaried (OT never paid). Only changed with --daily-pay, a separate decision.
PAY_MODEL_FIX = {38, 55, 77, 113}

REPRICE_FROM = (2026, 12)


def main():
    apply = '--apply' in sys.argv
    daily_pay = '--daily-pay' in sys.argv
    app = create_app()
    with app.app_context():
        from routes.attendance import _recalculate_monthly_salaries

        rows = []
        for sid, (wid, name, rate) in sorted(ENROL.items()):
            w = db.session.get(Worker, wid)
            if w is None or w.name != name:
                sys.exit(f'STOP: worker {wid} is {w.name if w else "missing"!r}, expected {name!r}')
            other = Worker.query.filter(Worker.pagarbook_staff_id == sid, Worker.id != wid).first()
            if other:
                sys.exit(f'STOP: Staff ID {sid} is already on worker {other.id} {other.name}')
            rows.append((sid, w, rate))

        print(f"{'ID':4} {'worker':24} {'staff id':10} {'rate':>16} {'pay model':>24}")
        changed = set()
        for sid, w, rate in rows:
            old_rate = float(w.base_salary_per_day or 0)
            rate_txt = f'{old_rate:g}' if abs(old_rate - rate) < 0.005 else f'{old_rate:g} -> {rate}'
            model_txt = 'monthly' if w.monthly_salaried else 'daily'
            if w.monthly_salaried and w.id in PAY_MODEL_FIX:
                model_txt = 'monthly -> daily' if daily_pay else 'monthly (PB: daily)'
            sid_txt = sid if w.pagarbook_staff_id == sid else f'{w.pagarbook_staff_id or "-"} -> {sid}'
            print(f'{w.id:<4} {w.name:24} {sid_txt:10} {rate_txt:>16} {model_txt:>24}')
            if apply:
                if w.pagarbook_staff_id != sid:
                    w.pagarbook_staff_id = sid
                if abs(old_rate - rate) >= 0.005:
                    w.base_salary_per_day = rate
                    changed.add(w.id)
                if daily_pay and w.monthly_salaried and w.id in PAY_MODEL_FIX:
                    w.monthly_salaried = False
                    changed.add(w.id)

        if not apply:
            print('\nDry run - nothing written. Re-run with --apply (add --daily-pay to also switch the pay model).')
            return
        db.session.commit()
        y, m = REPRICE_FROM
        _recalculate_monthly_salaries({(wid, y, m) for wid in changed})
        print(f'\nApplied. {len(rows)} linked, {len(changed)} re-priced from {m:02d}/{y}.')


if __name__ == '__main__':
    main()
