#!/usr/bin/env python3
"""Private, read-only NSPA registry + Zeffy preflight. No database/network writes."""
import argparse
import collections
import datetime as dt
from decimal import Decimal, InvalidOperation
import json
import re
import unicodedata
import zipfile
import xml.etree.ElementTree as ET
from pathlib import Path

NS = {"t": "urn:oasis:names:tc:opendocument:xmlns:table:1.0",
      "o": "urn:oasis:names:tc:opendocument:xmlns:office:1.0",
      "x": "urn:oasis:names:tc:opendocument:xmlns:text:1.0"}
T, O = "{" + NS["t"] + "}", "{" + NS["o"] + "}"
CAMPAIGNS = {
    "3127a21e-5c0f-4b25-8522-98be05a1f018": ("regular", "Nova Scotia Prospectors Association's Memberships (Regular)"),
    "69843f65-2b60-4952-8851-119c83f7a46e": ("student", "Nova Scotia Prospectors Association Membership (Student)"),
}
DATE = "Payment Date (America/Halifax)"

def clean(value):
    return str(value if value is not None else "").strip()

def email(value):
    return clean(value).lower()

def valid_email(value):
    return bool(re.fullmatch(r"[^\s@]+@[^\s@]+\.[^\s@]+", value))

def name(value):
    # Normalize punctuation, accents, case and whitespace, never fuzzy-match.
    return "".join(c for c in unicodedata.normalize("NFKD", clean(value).casefold())
                   if c.isascii() and c.isalnum())

def date(value):
    if isinstance(value, dt.datetime):
        return value.date()
    if isinstance(value, dt.date):
        return value
    for fmt in ("%Y-%m-%d", "%m/%d/%Y"):
        try:
            return dt.datetime.strptime(clean(value), fmt).date()
        except ValueError:
            pass
    return None

def ods_rows(path, tab, width):
    with zipfile.ZipFile(path) as z:
        if z.getinfo("content.xml").file_size > 30_000_000:
            raise ValueError("Registry content exceeds size limit")
        root = ET.fromstring(z.read("content.xml"))
    table = next((s for s in root.findall(".//t:table", NS)
                  if s.get(T + "name") == tab), None)
    if table is None:
        raise ValueError("Expected registry sheet not found")
    pos = 0
    for row in table.findall(".//t:table-row", NS):
        repeat = int(row.get(T + "number-rows-repeated", "1"))
        values = []
        for cell in row:
            if cell.tag not in (T + "table-cell", T + "covered-table-cell"):
                continue
            text = " ".join("".join(p.itertext()) for p in cell.findall("./x:p", NS)).strip()
            value = cell.get(O + "date-value") or text or cell.get(O + "value") or ""
            values.extend([value] * min(int(cell.get(T + "number-columns-repeated", "1")), width - len(values)))
            if len(values) == width:
                break
        if any(values):
            if repeat > 10000:
                raise ValueError("Unexpected repeated populated registry rows")
            for i in range(repeat):
                yield pos + i + 1, values + [""] * (width - len(values))
        pos += repeat

def read_registry(path, year):
    rows = list(ods_rows(path, f"{year}_Registry_of_Members", 10))
    if not rows or rows[0][1][1:10] != [
        "Last Name, First Name", "Phone Number", "Email Address", "Mailing Address",
        f"{year} Dues Paid", "Membership Fee Due", "Member Number", "Member Type", "Notes"]:
        raise ValueError("Unexpected registry headers")
    return [{"row": i, "name": v[1], "email": email(v[3]), "number": clean(v[7]),
             "paid": date(v[5]), "expiry": date(v[6]), "category": clean(v[8]).lower()}
            for i, v in rows[1:] if v[1] and (v[7] or v[3] or v[2])]

def read_payments(path):
    # Explicit dependency only for the offline audit workstation, not the portal.
    import openpyxl
    wb = openpyxl.load_workbook(path, read_only=True, data_only=True)
    try:
        ws = wb["Export"]
        data = ws.values
        headers = tuple(next(data))
        required = {DATE, "Payment Time (America/Halifax)", "Total Amount", "Payment Status",
                    "Refund Amount", "Extra Donation", "First Name", "Last Name", "Email",
                    "Details", "Campaign Title", "Campaign Link"}
        if not required.issubset(headers) or len(headers) != len(set(headers)):
            raise ValueError("Unexpected Zeffy export headers")
        return [(i, dict(zip(headers, row))) for i, row in enumerate(data, 2) if any(x is not None for x in row)]
    finally:
        wb.close()

def amount(value):
    try:
        v = Decimal(clean(value) or "0")
    except InvalidOperation:
        raise ValueError("Invalid amount") from None
    if not v.is_finite() or v < 0 or v != v.quantize(Decimal("0.01")):
        raise ValueError("Invalid amount")
    return v

def reconcile(registry, payments, year=2027, renewal_start_month=11):
    by_email, by_number = collections.defaultdict(list), collections.defaultdict(list)
    for r in registry:
        if r["email"]:
            by_email[r["email"]].append(r)
        if r["number"]:
            by_number[r["number"]].append(r)
    membership = []
    excluded = 0
    for i, p in payments:
        link = clean(p["Campaign Link"])
        campaign = link.rstrip("/").split("/")[-1]
        if campaign not in CAMPAIGNS:
            excluded += 1
            continue
        membership.append((i, p, campaign))
    payers = collections.Counter(email(p["Email"]) for _, p, _ in membership)
    summary = collections.Counter()
    review = []
    for i, p, campaign in membership:
        category, title = CAMPAIGNS[campaign]
        payer = email(p["Email"])
        matched = by_email.get(payer, [])
        record = matched[0] if len(matched) == 1 else None
        flags = []
        if clean(p["Campaign Title"]) != title:
            flags.append("campaign_title_mismatch")
        if clean(p["Payment Status"]).casefold() != "succeeded":
            flags.append("not_successful")
        try:
            total = amount(p["Total Amount"])
            donation = amount(p["Extra Donation"])
            refund = amount(p["Refund Amount"])
            dues = total - donation - refund
            if refund or dues <= 0:
                flags.append("refunded_or_no_dues")
        except ValueError:
            total = donation = dues = Decimal(0)
            flags.append("invalid_amount")
        details = clean(p["Details"])
        qty = re.fullmatch(r"(\d+)x\s+" + category + r" Membership(?:,\s*\(\+\$[\d,.]+ donation\))?", details, flags=re.I)
        quantity = int(qty.group(1)) if qty else None
        if quantity != 1:
            flags.append("multiple_or_unknown_beneficiaries")
        if not valid_email(payer) or len(matched) != 1:
            flags.append("missing_or_ambiguous_email")
        if payers[payer] > 1:
            flags.append("repeat_payer")
        if record:
            if name(record["name"]) != name(clean(p["Last Name"]) + clean(p["First Name"])):
                flags.append("payer_name_mismatch")
            if not record["number"] or len(by_number[record["number"]]) != 1:
                flags.append("missing_or_duplicate_legacy_number")
            if record["category"] != category:
                flags.append("category_mismatch_or_unknown")
        if category == "student":
            flags.append("student_eligibility_review")
        day = date(p[DATE])
        if not day or day.year != year - 1 or day.month < renewal_start_month:
            flags.append("outside_confirmed_renewal_window")
        if clean(p["Payment Status"]).casefold() == "succeeded" and not any(f in flags for f in ("refunded_or_no_dues","invalid_amount")):
            summary["successful_transactions"] += 1
            summary["membership_units"] += quantity or 0
            summary["dues_cents"] += int(dues * 100)
            summary["donation_cents"] += int(donation * 100)
        summary["manual_review" if flags else "ready_for_review"] += 1
        review.append({"payment_row": i, "registry_rows": [r["row"] for r in matched],
                       "quantity": quantity, "decision": "manual_review" if flags else "candidate",
                       "proposed_expiry": f"{year}-12-31" if not flags else None,
                       "flags": flags})
    return {"registry_rows": len(registry), "membership_transactions": len(membership),
            "excluded_non_membership_transactions": excluded,
            "registry_missing_email": sum(not r["email"] for r in registry),
            "registry_duplicate_email_groups": sum(len(v)>1 for v in by_email.values()),
            "registry_missing_number": sum(not r["number"] for r in registry),
            "registry_2027_expiry_rows": sum(r["expiry"] == dt.date(year,12,31) for r in registry),
            **summary, "review": review,
            "warning": "Candidates are proposals only. Confirm actual membership entitlement, identity and account matches before any import; provider payment IDs are absent from this export."}

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("registry", type=Path)
    parser.add_argument("zeffy", type=Path)
    parser.add_argument("--year", type=int, required=True)
    parser.add_argument("--renewal-start-month", type=int, choices=range(1,13), required=True)
    args = parser.parse_args()
    print(json.dumps(reconcile(read_registry(args.registry, args.year-1),
                               read_payments(args.zeffy), args.year,
                               args.renewal_start_month), indent=2))

if __name__ == "__main__":
    main()
