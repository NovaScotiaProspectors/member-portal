import datetime as dt
import importlib.util
from pathlib import Path
import unittest

spec = importlib.util.spec_from_file_location("reconcile", Path(__file__).resolve().parents[1] / "scripts/reconcile-memberships.py")
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)

def registry(**kw):
    r = {"row": 2, "name": "Test, Alex", "email": "alex@example.invalid", "number": "100",
         "paid": dt.date(2026,1,1), "expiry": dt.date(2026,12,31), "category": "regular"}
    r.update(kw)
    return r

def payment(**kw):
    id = next(iter(m.CAMPAIGNS))
    p = {m.DATE: "11/23/2026", "Payment Time (America/Halifax)": "10:00 AM",
         "Total Amount": "35", "Payment Status": "Succeeded", "Refund Amount": "",
         "Extra Donation": "", "First Name": "Alex", "Last Name": "Test", "Email": " ALEX@example.invalid ",
         "Details": "1x Regular Membership", "Campaign Title": m.CAMPAIGNS[id][1],
         "Campaign Link": "https://www.zeffy.com/ticketing/" + id}
    p.update(kw)
    return p

class TestRegistry(unittest.TestCase):
    def test_exact_november_match(self):
        result = m.reconcile([registry()], [(2,payment())])
        self.assertEqual(result["ready_for_review"], 1)
        self.assertEqual(result["review"][0]["proposed_expiry"], "2027-12-31")
    def test_donation_not_dues(self):
        r = m.reconcile([registry()], [(2,payment(**{"Total Amount":"85","Extra Donation":"50","Details":"1x Regular Membership, (+$50.00 donation)"}))])
        self.assertEqual(r["dues_cents"], 3500)
        self.assertEqual(r["donation_cents"], 5000)
    def test_multiple(self):
        r = m.reconcile([registry()], [(2,payment(**{"Total Amount":"70","Details":"2x Regular Membership"}))])
        self.assertIn("multiple_or_unknown_beneficiaries", r["review"][0]["flags"])
        self.assertIsNone(r["review"][0]["proposed_expiry"])
    def test_name_mismatch(self):
        r = m.reconcile([registry()], [(2,payment(**{"First Name":"Other"}))])
        self.assertIn("payer_name_mismatch", r["review"][0]["flags"])
    def test_duplicate_email(self):
        r = m.reconcile([registry(),registry(row=3,number="101")], [(2,payment())])
        self.assertIn("missing_or_ambiguous_email", r["review"][0]["flags"])
    def test_duplicate_payment(self):
        r = m.reconcile([registry()], [(2,payment()),(3,payment())])
        self.assertEqual(r["manual_review"],2)
    def test_refund(self):
        r = m.reconcile([registry()], [(2,payment(**{"Refund Amount":"35"}))])
        self.assertIn("refunded_or_no_dues",r["review"][0]["flags"])
    def test_not_successful(self):
        r = m.reconcile([registry()], [(2,payment(**{"Payment Status":"Failed"}))])
        self.assertIn("not_successful",r["review"][0]["flags"])
    def test_event_exclusion(self):
        r = m.reconcile([registry()], [(2,payment(**{"Campaign Link":"https://www.zeffy.com/ticketing/test-event"}))])
        self.assertEqual(r["excluded_non_membership_transactions"],1)
        self.assertFalse(r["review"])
    def test_before_window(self):
        r = m.reconcile([registry()], [(2,payment(**{m.DATE:"9/17/2026"}))])
        self.assertIn("outside_confirmed_renewal_window",r["review"][0]["flags"])
    def test_student_not_automatic(self):
        id = list(m.CAMPAIGNS)[1]
        r = m.reconcile([registry(category="student")], [(2,payment(**{"Campaign Link":"https://www.zeffy.com/ticketing/"+id,"Campaign Title":m.CAMPAIGNS[id][1],"Details":"1x Student Membership"}))])
        self.assertIn("student_eligibility_review", r["review"][0]["flags"])
    def test_missing_number(self):
        r = m.reconcile([registry(number="")], [(2,payment())])
        self.assertIn("missing_or_duplicate_legacy_number",r["review"][0]["flags"])
    def test_december_only_if_selected(self):
        r = m.reconcile([registry()], [(2,payment())], renewal_start_month=12)
        self.assertIn("outside_confirmed_renewal_window",r["review"][0]["flags"])

if __name__ == "__main__":
    unittest.main()
