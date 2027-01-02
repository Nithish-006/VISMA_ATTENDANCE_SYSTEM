"""Read PagarBook's "Attendance Muster Roll" Excel and turn it into worker-days.

Attendance is face-punched in PagarBook. Every morning the office downloads the
Muster Roll (Reports -> Attendance -> Muster Roll Report, Excel, with the
"Staff Id" column ticked) and uploads it here. Re-uploading the same days is
harmless: each worker-day is simply refreshed, so the office can upload
"1st of the month to yesterday" every time and any missed day heals itself.

The sheet is one block of rows per staff member:

    S.N. | Staff Name | Staff ID | Staff Type | Days ->          | T 01-12 | W 02-12 | ...
    1    | AMITH      | 001      | Daily      | Attendance State | 1P      | A       |
         |            |          |            | IN               | 07:58   | -       |
         |            |          |            | OUT              | 19:59   | -       |
         |            |          |            | WH               | 11:01   | -       |
         |            |          |            | OT               | 03:01   | -       |
         |            |          |            | F                | -       | -       |

Columns are found by their header text, not position, because PagarBook lets
the downloader add or remove columns.

When staff are grouped, PagarBook writes ONE SHEET PER TEAM ("RAJEEB TEAM",
"VISMA TEAM", ...), each with its own header. Every sheet is read; reading only
the first silently dropped the other teams.

OT rule (decided 2026-12-18): OT is the time worked outside the 9:00-18:00
shift - before 9:00 plus after 18:00 - on EVERY day, Sundays included, rounded
DOWN to the half hour. We compute it from the punches rather than copying
PagarBook's OT row, because (a) PagarBook's Sunday OT is distorted by its
weekly-off setting (e.g. 8:00 OT for a 4-hour Sunday), and (b) PagarBook adds
the evening part of OT late - a report pulled the next morning showed only the
early OT for the previous day (17 Dec: OT 1:03 for 07:57-20:02). Punches are
final as soon as they are made, so the rule never waits on PagarBook.
"""
import io
import re
from dataclasses import dataclass, field
from datetime import date, timedelta

import openpyxl

SHIFT_START_MIN = 9 * 60     # 09:00
SHIFT_END_MIN = 18 * 60      # 18:00
OT_STEP_HOURS = 0.5          # round OT down to this step


class MusterError(ValueError):
    """The file is not a Muster Roll we can read; message is shown to the office."""


@dataclass
class DayRecord:
    staff_id: str
    staff_name: str
    staff_type: str
    date: date
    state: str               # PagarBook's state: '1P', 'A', 'WO', ...
    status: str | None       # 'P' / 'A' to write, or None = do not apply
    punch_in: str | None
    punch_out: str | None
    worked_minutes: int | None
    ot_hours: float
    note: str | None = None  # why status is None, or a warning for this day


@dataclass
class Muster:
    days: list = field(default_factory=list)       # [DayRecord]
    dates: list = field(default_factory=list)      # every day column in the sheet
    staff: list = field(default_factory=list)      # [(staff_id, name, type)]
    sheets: list = field(default_factory=list)     # titles of the sheets read
    unread_sheets: list = field(default_factory=list)  # sheets that aren't a muster
    staff_sheet: dict = field(default_factory=dict)  # staff_id -> sheet title
    staff_dates: dict = field(default_factory=dict)  # staff_id -> its day columns
    date_from: date | None = None
    date_to: date | None = None


def _hm(value):
    """'HH:MM' -> minutes; '-' / blank -> None."""
    if value is None:
        return None
    s = str(value).strip()
    m = re.fullmatch(r'(\d{1,3}):(\d{2})', s)
    if not m:
        return None
    return int(m.group(1)) * 60 + int(m.group(2))


def _clean_time(value):
    s = str(value).strip() if value is not None else ''
    return s if re.fullmatch(r'\d{1,2}:\d{2}', s) else None


def compute_ot_hours(in_min, out_min):
    """Hours outside the 9-6 shift, rounded down to the half hour.

    Returns (rounded_hours, exact_minutes). A missing punch-out counts only the
    early part (we can't know when they left).
    """
    if in_min is None:
        return 0.0, 0
    early = max(0, SHIFT_START_MIN - in_min)
    late = max(0, out_min - SHIFT_END_MIN) if out_min is not None else 0
    exact = early + late
    step = int(OT_STEP_HOURS * 60)
    return (exact // step) * step / 60.0, exact


def _resolve_year(day, month, today):
    """The Muster Roll prints DD-MM only. Pick the year that puts the date in
    the past (or today), never more than ~11 months back."""
    d = date(today.year, month, day)
    if d > today + timedelta(days=1):
        d = date(today.year - 1, month, day)
    return d


def _find_header(rows):
    for i, row in enumerate(rows[:10]):
        texts = [str(c).strip().lower() if c is not None else '' for c in row]
        if 'staff name' in texts and any(t.startswith('days') for t in texts):
            return i
    raise MusterError(
        "This doesn't look like PagarBook's Attendance Muster Roll. "
        "Download Reports -> Muster Roll Report -> Excel.")


def parse_muster(file_bytes, today):
    """Parse the workbook bytes. `today` (IST date) anchors the year."""
    try:
        wb = openpyxl.load_workbook(io.BytesIO(file_bytes), data_only=True, read_only=True)
    except Exception:
        raise MusterError('Could not open the file. Upload the Excel (.xlsx) Muster Roll, not the PDF.')
    out = Muster()
    for ws in wb.worksheets:
        rows = [list(r) for r in ws.iter_rows(values_only=True)]
        if not any(c is not None and str(c).strip() for r in rows for c in r):
            continue  # blank sheet
        try:
            h = _find_header(rows)
        except MusterError:
            # Not a team sheet. Reported to the office, never dropped silently.
            out.unread_sheets.append(ws.title.strip())
            continue
        _parse_sheet(ws.title.strip(), rows, h, today, out)
    if not out.sheets:
        _find_header([])  # raises the "not a Muster Roll" message

    out.dates = sorted(set(out.dates))
    if out.days:
        out.date_from = min(r.date for r in out.days)
        out.date_to = max(r.date for r in out.days)
    return out


def _parse_sheet(title, rows, h, today, out):
    """Read one team's sheet (header on row `h`) into `out`."""
    header = [str(c).strip() if c is not None else '' for c in rows[h]]
    low = [c.lower() for c in header]

    def col(*names):
        for n in names:
            if n in low:
                return low.index(n)
        return None

    c_name = col('staff name')
    c_id = col('staff id')
    c_type = col('staff type')
    c_label = next(i for i, t in enumerate(low) if t.startswith('days'))
    if c_id is None:
        raise MusterError(
            'The "Staff Id" column is missing. In PagarBook, tick "Staff Id" under '
            'Columns before clicking Generate Report, then download again.')

    day_cols = {}
    for i, t in enumerate(header):
        m = re.fullmatch(r'[A-Za-z]{1,3}\s*\n?\s*(\d{2})-(\d{2})', t)
        if m and i > c_label:
            day_cols[i] = _resolve_year(int(m.group(1)), int(m.group(2)), today)
    if not day_cols:
        raise MusterError('No day columns (like "T 01-12") were found in the sheet.')

    out.sheets.append(title)
    out.dates.extend(day_cols.values())
    names = {sid: name for sid, name, _ in out.staff if sid}
    blocks = []  # (staff_id, name, type, {label: row})
    cur = None
    for row in rows[h + 1:]:
        row = row + [None] * (len(header) - len(row))
        name = row[c_name]
        if name is not None and str(name).strip():
            sid = row[c_id]
            sid = str(sid).strip() if sid is not None else ''
            if sid.endswith('.0'):
                sid = sid[:-2]
            cur = (sid, re.sub(r'\s+', ' ', str(name)).strip(),
                   str(row[c_type]).strip() if c_type is not None and row[c_type] else '', {})
            blocks.append(cur)
        if cur is None:
            continue
        label = row[c_label]
        if label is not None and str(label).strip():
            cur[3][str(label).strip().upper()] = row

    for sid, name, stype, lab in blocks:
        if sid and sid in names:
            # The ID is what ties punches to a person, so it can't be shared.
            raise MusterError(
                f'Staff ID {sid} appears twice in the file ({names[sid]} and {name}). '
                'Give each person their own Staff ID in PagarBook, then download again.')
        names[sid] = name
        out.staff.append((sid, name, stype))
        if sid:
            out.staff_sheet[sid] = title
            out.staff_dates[sid] = set(day_cols.values())
        st_row = lab.get('ATTENDANCE STATE')
        if st_row is None:
            continue
        for ci, d in sorted(day_cols.items(), key=lambda x: x[1]):
            state = str(st_row[ci]).strip() if st_row[ci] is not None else '-'
            if state in ('', '-'):
                continue  # no record (future day, or before joining)
            pin = _clean_time(lab.get('IN', [None] * len(header))[ci])
            pout = _clean_time(lab.get('OUT', [None] * len(header))[ci])
            wh = _hm(lab.get('WH', [None] * len(header))[ci])
            in_min, out_min = _hm(pin), _hm(pout)

            status, note = None, None
            # PagarBook joins two marks for work on a weekly off or holiday:
            # "WO,P" (seen on Sunday 27-12-2026). The day-off part adds
            # nothing - there is no paid weekly off - so read the other mark.
            key = state
            parts = [p.strip() for p in state.split(',') if p.strip()]
            if len(parts) > 1:
                rest = [p for p in parts if p.upper() not in ('WO', 'H', 'HO', 'PH')]
                if len(rest) == 1:
                    key = rest[0]
            m = re.fullmatch(r'(\d+(?:\.\d+)?)?P', key, re.I)
            if m:
                weight = float(m.group(1) or 1)
                if weight >= 1:
                    status = 'P'
                else:
                    note = f'Half day ({state}) in PagarBook - not applied, check with the supervisor'
            elif key.upper() == 'A':
                status = 'A'
            elif key.upper() in ('WO', 'H', 'HO', 'PH'):
                # Weekly off / holiday. There is no paid weekly off: a day only
                # counts if the worker actually punched in.
                status = 'P' if in_min is not None else 'A'
                if status == 'P':
                    note = f'Marked {state} in PagarBook but punched in - counted as present'
            else:
                note = f'Unknown PagarBook state "{state}" - not applied'

            ot_hours = 0.0
            if status == 'P':
                ot_hours, _ = compute_ot_hours(in_min, out_min)
                if in_min is not None and out_min is None:
                    note = note or 'No punch-out - OT counts only time before 9:00'

            out.days.append(DayRecord(
                staff_id=sid, staff_name=name, staff_type=stype, date=d, state=state,
                status=status, punch_in=pin, punch_out=pout, worked_minutes=wh,
                ot_hours=ot_hours, note=note))
