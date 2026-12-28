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

The companion SQL file is a development-only schema for a historical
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

## Development implementation (disabled by default)

The existing members table and its member IDs remain unchanged. The three
new private tables are the historical identity register, the payment ledger,
and yearly membership entitlements. No personal records are included here.
The new server integration is off unless DATA_DRIVER=supabase and
MEMBERSHIP_REGISTRY_ENABLED=on. Do not enable it on the production project
until migration, backup and complete end-to-end tests have been approved.
An independent second switch MEMBERSHIP_REGISTRY_AUTO_RECONCILE=on enables
automatic approval. Leave it off until the actual payment response schema
(including beneficiary identity, single quantity, refund status and currency)
has been validated using a redacted verified response. Unknown or ambiguous
payments are saved for staff review, not activated automatically.

Apply server/db/supabase-schema.sql and then membership-registry-migration.sql
on a separate disposable Supabase project only. Run membership-registry-smoke-test.sql
there, which uses synthetic profiles and rolls back the fixtures.
The new admin-only GET /api/admin/membership-registry endpoint supports
?review=true (payment exceptions), ?candidates=true (possible existing
members) and ?offset=0 (pagination). The current admin member page is
unchanged; a human-friendly review, linking and offline payment workflow still
needs to be implemented before rollout. The migration and RPCs do not
automatically merge a historical member with a new portal account. Staff
must verify identity and link those records before granting existing terms.

A new receipt can be durably recorded before registration. After profile
completion or later Wix sign-in, pending payments are rechecked with Zeffy
before approval. Student confirmation also triggers pending reconciliation.
The automatic path requires an independently verified, non-refunded,
single regular or student membership with explicit matching beneficiary
details. Multi-member payments, historic identity candidates, ambiguous
transactions, already-paid years and unsupported provider details require
staff review. The 2026 November/December renewal exception is scoped
to 2027 only; other dates retain the current annual rule.
Applied-payment reversal/refund handling and full historical import are
not yet implemented. Do not use this workflow in production until those
items and real response validation are complete.

The new registry tables are included in Supabase backups only when the
registry feature is enabled. Keep all exports and registry records private.

### Zeffy compatibility and signed deliveries

Read-only connected Zeffy payment details were inspected without storing
real records. The observed detail representation uses a scalar contact ID,
a buyer object, and ticket items with per-ticket Full Name and Email answers,
plus explicit refund status and refund list. The parser requires a single
matching ticket, expected price, currency and explicit non-refunded,
non-disputed status. Unknown formats are review-only. The connector detail
representation is not proof that a direct REST response is identical:
verify the server's direct API response before enabling automatic approval.
All committed fixtures are fictional. No real IDs or member details are
included in test fixtures.

Set ZEFFY_WEBHOOK_SECRET securely on the server before enabling registry
webhook intake. The development route rejects missing or invalid signatures
and signatures outside a five-minute window; the payment is still retrieved
independently from Zeffy before recording. Do not repoint a live endpoint
at development or connect the live Zeffy key to the preview. Keep automatic
reconciliation off pending direct provider verification, refund handling,
and the admin linking/offline payment workflow.


### Staff registry and manual payment administration

Apply `server/db/membership-registry-admin.sql` after the original registry
migration, **only on the isolated development project** for testing. Run
`server/db/membership-registry-admin-smoke-test.sql` there; the test uses
fictional accounts and rolls back its rows. The admin panel is accessible
when MEMBERSHIP_REGISTRY_ENABLED=on; automatic Zeffy approval can stay off.

Staff can add registry people without assigning a portal ID, review candidate
matches, explicitly link an eligible portal account, record confirmed
e-transfer/cash/cheque receipts, allocate a receipt to all of its intended
beneficiaries, or close it without granting access. The receipt reference is
unique per method. The exact annual fee and number of beneficiaries must
match the receipt (single category per receipt). Staff must independently
verify identity, payment and refund/dispute status; do not automatically grant
ambiguous or unsupported payments. Existing annual terms cannot be duplicated.
A linked student requires verified student status. A prepaid registry record
can be linked to a matching verified portal identity later; a valid term
then becomes active. Linking is not a merge or account restoration.

When the registry is enabled, the older dashboard Activate and Record Renewal
actions are replaced by the ledger workflow. Lapse, restore and deactivate
remain available. This preserves the existing portal account ID and projects.
The staff allocation and closure are audited with staff ID, time and review
note. Automatic refund reversal, mixed-category purchases, corrections to
already allocated payments, and historical import remain separate work;
do not enable production automatic reconciliation yet. Do not enter real
member data in a development preview.
