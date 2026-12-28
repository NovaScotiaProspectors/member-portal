# Membership registry migration (development review)

This is a read-only reconciliation preflight, not an importer or activation
endpoint. Never commit the registry, payment export, reconciliation output,
member details or payment references to GitHub. Do not send real member records
to a development preview.

On a private workstation with Python 3 and openpyxl installed:

```sh
python scripts/reconcile-memberships.py /private/registry.ods /private/zeffy.xlsx --year 2027 --renewal-start-month 11
python -m unittest discover -s test -p membership_registry_test.py
```

The first command uses the preceding registry-year tab and the approved
renewal window. The November 2026 renewal cutoff is explicitly selected for
this migration; it does not change recurring portal renewal policy. Only the
two configured membership campaigns are considered; event tickets are
excluded. The output contains source row references, counts and proposed
expiry dates, not names or emails. A candidate is not an approved record.
The input export does not include provider payment identifiers or all
beneficiary identities. Repeated payers, mismatched names, missing/duplicate
identifiers, purchases for multiple beneficiaries, refunds, student
eligibility and payments outside the approved window require manual review.

The companion SQL file is a development-only draft schema for a historical
registry, payment ledger and annual membership terms. It preserves original
member numbers without changing portal IDs or project foreign keys. It can
represent membership purchases for multiple people, as well as e-transfer,
cash and cheque. It intentionally does not backfill accounts, enable public
access, update the portal's membership status, or run automatically.

Before applying or integrating the schema:
1. Confirm all manual-review items, historic numbers and payment references.
2. Compare the registry with a private, current admin member export; do not
   merge by a shared email or by name alone. Preserve existing portal IDs and
   never reactivate a deactivated account without authorization.
3. Test the SQL on a disposable Supabase project, implement admin-only
   transactional approval and payment allocation (including quantity limits),
   and link a historical member only after independently verified identity.
4. Implement durable pending verified Zeffy payments for pre-registration
   purchases, manual-payment recording, renewal-date consistency, and admin
   review/reporting. Use synthetic fixtures for dev deployments.
5. Test account claiming, student verification, expiry, replay, duplicate
   detection, refunds, and permissions. Back up production and get explicit
   approval before any production migration or deployment.
