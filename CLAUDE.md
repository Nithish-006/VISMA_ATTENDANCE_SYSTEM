# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

Factory worker attendance and salary management system built with Flask. Supervisors use it to mark daily attendance, track overtime, and calculate wages.

### Biometric attendance (since December 2026)

Workers face-punch in **PagarBook** (PagarBook Lens). It is the only record of
who came and for how long - supervisors had been marking people who weren't
there. The app now splits the job:

- **Supervisors** (`/attendance`, "Tag workers") only say *where* each worker
  is and what they are doing, in one list: pick the project, tick names, check
  the Work under each name, Save. Ticking fills in the worker's last work
  (`last_work` in the day roster, 60 days back); each ticked row has its own
  Work and Project. The page is all a supervisor gets: Summary and worker
  history are office-only, in the template and in `SUPERVISOR_ALLOWED`.
  `POST /api/attendance` ignores any `status`/`ot_hours` sent; a new tag is
  provisionally `P` with `pb_state` NULL. Only workers with
  `Worker.pagarbook_staff_id` can be tagged.
  - An untouched day opens with the supervisor's last crew (up to 7 days back)
    as an unsaved draft; nothing is stored until Save.
  - A row without a project is *not tagged* (the upload creates one per punch).
  - Taking a worker someone else tagged needs `take_over: true`; without it the
    whole save is refused with 409 and `conflicts`.
  - The registry's factory entry (`FACTORY_PROJECT_ID`, default 2) is offered
    with the projects, for general work. One main project per worker per day.
  - WhatsApp: a message to copy or share opens after Save, and from the button
    that replaces Save once all is saved. It says Present / Absent / OT only for
    workers PagarBook has confirmed; before that it lists who is tagged where.
  - There is no Add Worker here: new workers come from the office's upload.
- **Office** (`/pagarbook`) uploads PagarBook's *Attendance Muster Roll* Excel
  each morning (Reports -> Muster Roll Report, Staff Id column ticked, this
  cycle, Excel). `services/pagarbook_muster.py` parses it;
  `routes/pagarbook.py` applies it: it writes `status`, `ot_hours`,
  `pb_state`, `punch_in/out`, `worked_minutes` onto the same attendance rows,
  keeping project/work/supervisor. Idempotent - re-uploading refreshes.
  PagarBook writes one sheet per team; every sheet is read, and linked workers
  missing from the file are listed.
  - **One step, asks as little as possible** (owner's choice, 2027-01):
    choosing the file applies it at once (no Check/Apply), and the result
    says what was done. `/preview` still exists but the page doesn't use it.
  - A present worker nobody tagged gets their **last project from a real tag**
    (supervisor's or office's, never another filled-in one) up to 7 days back
    (`AUTO_PROJECT_DAYS`), with its work; `attendance.project_auto` marks it.
    A filled-in row is not a tag: the supervisor roster treats it as untagged,
    it never needs `take_over`, and any real tag (supervisor save, office
    assign-project) clears the flag. If PagarBook later says absent, the
    filled-in project is cleared. Only days with no recent tag are left under
    "Present, no project".
- **New workers are created in PagarBook and enter our app from this upload**:
  the result lists daily staff no worker is linked to, and the office either
  links them to an existing worker (another spelling), adds them with
  designation, team and day rate, or marks them "not a worker here"
  (`pagarbook_ignored_staff`: never asked about again; "ask again" undoes it).
  The file is then applied again by itself. Staff ID and name come from the
  file.
- Rules: `1P`->P, `A`->A, `WO`->A unless punched in (there is no paid weekly
  off); half days are listed, not applied. OT = time before 09:00 + after 18:00,
  every day incl. Sunday, **rounded down to 0.5h**, computed from the punches
  (PagarBook's own OT row lags a day and is wrong on its weekly-offs). Today is
  never applied (people are still at work). A tag on a covered day with no
  PagarBook record becomes A. Monthly-Regular staff (supervisors) are skipped.
  Nothing before `PAGARBOOK_START_DATE` (default 2026-12-01) is touched.
- Untagging a PagarBook-confirmed day clears only project/work/supervisor.
- Every analytic, the salary views and the finance app's `/api/salary/project`
  feed read the same attendance rows, so they need no change.
- One-off enrolment: `scripts/pagarbook_enroll.py` (dry run by default).
- **The 6 AM robot** (`robot/`, since 2027-01; PagarBook has no API yet): a
  Railway cron service `pagarbook-robot` (`robot/Dockerfile`; cron
  `30 0 * * *` UTC, set on the service - Railway dropped railway.json)
  drives web.pagarbook.com in headless Chromium - Muster Roll, yesterday's
  salary cycle, Excel - and posts the file to `/api/pagarbook/apply` with
  `X-Robot-Key` (`PAGARBOOK_ROBOT_KEY`, 32+ chars, same value on both
  services; it opens that one endpoint only). Its PagarBook sign-in is
  `PAGARBOOK_SESSION`, set by `robot/pagarbook_login.py` (owner signs in with
  OTP; lasts a year), which also makes the robot key the first time. A failed run exits 1; the office then uploads by hand.
- **Office morning to-do** (owner's choice, 2027-01): what an upload leaves for
  a person is shown on the office home screen as a pop-up ("Before you start")
  and a count on the PagarBook card, from `GET /api/pagarbook/todo`:
  the 6 AM upload missing (after 06:45, no file reaching yesterday), new people
  from the newest upload's stored summary, and days in yesterday's month with
  present workers but no project. Start opens `/pagarbook?guide=1`
  (`static/js/pagarbook-guide.js`), one thing at a time with "N of M" and Skip.
  The newest upload keeps its file (`pagarbook_upload.file_data`); once the new
  people are answered, `POST /api/pagarbook/reapply` applies it again so their
  days come in - only on the day it was uploaded (a day later its last day,
  then blank, would turn everyone absent).

### Sign-in

- `routes/auth.py` checks every request. Two shared passwords, one per role:
  `OFFICE_PASSWORD` (everything) and `SUPERVISOR_PASSWORD` (the tagging page).
  Both, and a random `SECRET_KEY` (32+ characters), come from the environment
  only - the repository is public. Any missing: nobody can sign in. There is
  no minimum password length (owner's choice).
- **Office-only is the default.** A route supervisors need must be added to
  `SUPERVISOR_ALLOWED`; `PUBLIC` is only for sign-in, static files, the health
  check and the finance feed (which checks its own `X-API-Key`).
- Pay fields (`PAY_FIELDS`) are removed from every JSON reply to a supervisor.
  A new field that reveals pay must be added there.
- Sign-ins last 7 days (office) / 30 days (supervisor); changing a password
  signs out everyone who used it.

## Commands

```bash
# Install dependencies
pip install -r requirements.txt

# Run the application (starts on port 5000)
python app.py

# Import data from Excel files
python import_data.py

# Show database summary
python import_data.py --summary
```

## Architecture

**Pattern**: MVC with Flask Blueprints

- `app.py` - Application factory (`create_app()`) and page route registration
- `config.py` - Environment-based configuration (development/production)
- `models.py` - SQLAlchemy ORM models
- `routes/` - API Blueprint modules (attendance.py, salary.py)
- `templates/` - Jinja2 HTML templates with base.html inheritance
- `static/js/` - Vanilla JavaScript for client-side logic

**Database Schema** (MySQL):
- **Salary**: id (PK), worker_id, name, designation, base_salary_per_day, year, month, total_working_days, ot_hours, total_salary
  - One row per worker per month
  - Unique constraint on (worker_id, year, month)
  - Auto-created/updated when attendance is marked
- **Attendance**: id (PK), worker_id, date, status (P/A/H), ot_hours, project
  - Unique constraint on (worker_id, date)

**Key Data Flows**:
1. Attendance updates trigger salary recalculation
2. Upsert pattern for attendance records (insert-or-update on unique constraint)
3. Worker lists are flat (alphabetical by name). Each worker carries a `team`
   label (one of `models.TEAMS`: Rajeeb/Visma/Ambeth) on the worker master.
   Team is NOT snapshotted onto salary rows — summary/salary slice by team via a
   live join from attendance back to the worker master (same as project pricing).

## Styling

Flat and simple, in colour: warm ivory page, white boxes with one thin line,
coral / green / amber accents. No glass, blur, gradients or coloured grounds
(the owner had the glass removed in December 2026 but wants the colours kept:
tinted home rows, side stripes, coloured counts and job tags).

- **Colour lives in the `:root` of `static/css/style.css`.** The palette is
  measured for ordinary LCDs: `--border-light` / `--border-medium` clear 3:1
  as lines and all text clears 4.5:1. Don't add faint hairlines - use
  `--border-light`. Coral `--accent` is for bars/borders/focus only; coral
  text is `--accent-text`, a coral surface with a white label is
  `--accent-fill`. Likewise `--success` / `--danger` / `--warning` are fills
  that take a white label, and `--*-text` is for coloured text on the
  `--*-light` / `--*-bg` tints.
- **Shadows** are only for what floats over the page: `--shadow-lg` (menus,
  PagarBook's bottom bar), `--shadow-xl` (dialogs). Hover changes a border or
  fill, never the position.
- **Dropdowns** use 16-17px text on every page (owner's choice). Don't shrink them.
- When a stylesheet changes, bump its `?v=` in `templates/base.html`.

## API Endpoints

**Attendance** (`/api/`):
- `GET /labours` - List all workers
- `GET /labours/<id>/history` - Worker attendance history (month-wise)
- `GET /attendance/date/<date>` - All attendance for a date
- `POST /attendance` - Mark attendance (single or bulk)
- `POST /labours` - Add new worker (base_salary, team optional)
- `GET /projects` - List unique projects
- `GET /teams` - List selectable teams (models.TEAMS + any ad-hoc values)

**PagarBook** (`/api/pagarbook/`):
- `POST apply` - Muster Roll upload (multipart `file`); `POST preview` is the
  same plan without writing
- `DELETE ignored/<staff_id>` - ask about an ignored PagarBook staff again
- `GET checks` - present-no-project, tagged-no-punch, not-yet-uploaded lists
- `POST workers` - add/link/ignore the upload's new workers (all or nothing)
- `GET day/<date>` - everyone present that day with project and supervisor
- `POST assign-project` - set or correct project on present days (never presence/OT)
- `GET uploads` - last 10 uploads
- `GET todo` - the office's morning list (home pop-up, guided mode)
- `POST reapply` - apply the newest stored file again (same IST day only)

**Salary** (`/api/`):
- `GET /salary` - All salaries with totals
- `GET /salary/monthly` - Monthly breakdown for all workers
- `GET /salary/<id>` - Single worker salary
- `PUT /salary/<id>` - Update salary info (triggers recalculation)
- `DELETE /salary/worker/<id>` - **Archive** a worker (soft delete). Clears
  `Worker.active`; attendance and salary rows are preserved, so past months keep
  showing in the summary and reports. A worker with no records at all is still
  removed outright (`mode` in the response says which happened).
- `POST /salary/worker/<id>/restore` - Undo an archive (flag flip; history was
  never touched)
- `GET /salary/workers/archived` - Archived workers + how many records each holds
