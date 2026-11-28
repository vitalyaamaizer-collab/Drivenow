# TopAvto tenant security audit — 28 November 2026

## Scope and safety boundary

This review was performed against the preview branch only. It covers tenant context resolution, API route authorization, SQL access patterns, schema guards and migration behavior, private file handling, CSV exports, notification routing, scheduled jobs, and the T-Bank callback.

No production service, production database, production environment variable, or `main` branch was changed. No production migration, backup/restore, live payment, or second-tenant activation was attempted.

This is a code-level review plus automated CI evidence. It is not a penetration test, external security certification, or proof of isolation under production traffic.

## Findings fixed in this audit

### 1. Spreadsheet formula injection in finance CSV exports — fixed

The finance CSV cell encoder escaped formula markers only when they were the first character, or when the value began with a tab or carriage return. Text values with leading spaces or other leading whitespace/control characters could still be interpreted as spreadsheet formulas by some import paths.

A shared `csvCell` helper now neutralizes `=`, `+`, `-`, and `@` after leading whitespace/control characters. Both audit-log and finance CSV exports use the shared encoder. Numeric values remain numeric; quoting and embedded quote escaping are preserved.

Regression tests cover leading spaces, tabs, carriage returns, BOM, ordinary text, quotes, nulls, and negative numeric values.

### 2. Unrelated SQLite triggers removed during schema rebuild — fixed

The tenant migration helper previously dropped every trigger whose name started with `trg_` while rebuilding tenant-scoped unique constraints. That could remove unrelated application triggers if one were added later.

The helper now drops only generated tenant guard triggers and tenant-registry protection triggers. A regression test creates an unrelated trigger on the global users table and verifies it survives the profile-document uniqueness rebuild.

## Audit results

### Tenant identity and authorization

- Tenant selection is membership-based. A tenant slug/header can select only an existing active membership; it does not grant access.
- Tenant context is resolved from active memberships and active/trial tenant status.
- Staff permissions are derived from the selected tenant membership role, not the global account role.
- Platform sessions use a separate cookie/scope and active `platform_admins` registry.
- Platform management routes require both platform authentication and active platform-admin authorization.
- Admin API routes use authentication and tenant staff authorization middleware.
- Unsafe cookie-authenticated requests are subject to same-origin checks; session cookies are HttpOnly, Secure outside development, and SameSite=Strict.
- Authentication and API rate limits are present.

### SQL and tenant data access

- Reviewed the tenant-owned table inventory and the server route/query patterns, including customer records, bookings, fleet, documents, inspections, incidents, payments, refunds, penalties, audit data, maintenance, notifications, and reporting.
- A source scan enumerated 134 route declarations and 333 prepared SQL statements referencing tenant-owned tables. The only two statements that did not contain a literal `tenant_id` token were the audit-log queries; their tenant predicate is appended through the shared `scopedWhere` expression and the current tenant ID is passed as a bound parameter.
- Tenant-owned writes generally supply `req.tenant.tenantId` explicitly. Schema triggers reject unknown tenant IDs and cross-tenant foreign-key relationships.
- Tenant-sensitive records have SQLite integration coverage for cross-tenant insert/update/delete attempts.
- The review did not identify a confirmed direct unscoped tenant-owned SQL read or mutation in the reviewed server routes. This source-level result is not equivalent to exhaustive dynamic query tracing.

### Private files and documents

- Private uploads are stored outside the public static directory.
- Uploads are restricted to PDF/JPEG/PNG, limited to 8 MiB per file, and checked against file signatures after upload.
- Profile document, booking document, inspection photo, and incident photo routes require authenticated tenant context and look up tenant-owned metadata before resolving the stored filename.
- File path resolution rejects separators, traversal, NUL bytes, symlinks, directories, and resolved paths outside the private upload directory.
- Responses use private/no-store caching and nosniff headers.
- File metadata and associations are tenant-scoped in SQLite.

**Remaining limitation:** all organizations would still use the same physical private upload directory. Database scoping and path safety do not provide separate physical storage or independent storage credentials. Per-tenant file-storage isolation is not signed off and remains a go-live blocker. Backup/restore isolation is also deferred by product decision.

### Exports

- Audit CSV queries append the authenticated tenant predicate.
- Finance CSV exports were reviewed for tenant predicates across payments, refunds, deposits, penalties, expenses, maintenance, and fleet profitability.
- Child refund aggregates are correlated to the parent payment tenant.
- Formula-injection escaping was strengthened in this audit and regression-tested.

The readiness gate intentionally retains an independent export-isolation sign-off requirement.

### Notifications and background work

- In-app notification inserts require an explicit tenant ID and an active membership for the target user.
- Telegram routing resolves the tenant slug before selecting credentials.
- Explicit tenant configuration fails closed when malformed or incomplete. Legacy Telegram credentials are permitted only for the TopAvto slug; they are not a fallback for other organizations.
- Additional tenant credentials and real delivery verification have not been configured.
- The reminder worker processes bookings with their own tenant IDs and passes those IDs to notification writes. Pending-hold expiry updates rows and history with the booking tenant ID. The manual reminder endpoint is scoped to the invoking tenant.
- Worker tests currently include SQLite isolation models and source assertions. They do not constitute full runtime integration tests of the live scheduler across multiple organizations.

### Payments

- The T-Bank callback verifies the provider notification, resolves the payment through a booking with matching tenant ownership, checks the amount, and changes only pending payments using both payment ID and tenant ID.
- Settlement side effects are guarded by the conditional update result to avoid repeating notifications and loyalty awards.
- T-Bank credentials and provider configuration are still shared at platform level. Independent payment-provider credentials and end-to-end multi-tenant webhook verification are not implemented. Live payments remain deferred.

### Migration and database safety

- The tenant migration is a startup migration and changes the database schema.
- Legacy tenant columns can have a default tenant ID; the readiness gate detects those defaults and prevents second-tenant activation while they remain.
- The read-only preflight script reports schema, tenant ownership, relation guards, foreign-key violations, defaults, and membership consistency.
- Migration helper regression tests cover ID/row preservation, idempotency, rollback on missing tables, cross-tenant relation rejection, and trigger preservation.
- No production migration or production database preflight was run as part of this review.

## Current release decision

**Do not enable a second organization for real customer traffic.** The readiness gate must remain closed.

Outstanding blockers:

1. Tenant-scoped backup and restore — deferred; no implementation or restore rehearsal approved.
2. Independent export-isolation sign-off — code paths were reviewed and CSV safety improved, but a separate sign-off is still required.
3. Per-tenant notification credentials and real delivery verification.
4. Independent private-file isolation sign-off; physical storage is currently shared.
5. Full runtime verification of background jobs and payment callbacks in a multi-tenant environment; payment-provider isolation is deferred.
6. Independent sign-off of the complete tenant route/SQL audit.

The current preview can be used for controlled demonstration and continued testing, not as evidence that multi-tenant production operation is approved.

## Additional runtime verification — exact preview commit `f19826e530221dd2404032b4a1c397a86aca3178`

The browser smoke creates a second tenant in an isolated test database, authenticates its owner, and performs adversarial requests against existing TopAvto records. It verifies:

- the second tenant workspace resolves as `browser-rent`;
- the second tenant's booking and document lists contain no TopAvto records;
- a real private PDF document is accessible to the TopAvto administrator (200), but its file route is hidden from the second tenant (404);
- direct requests for a TopAvto booking history and vehicle condition history return 404;
- the second tenant cannot select the TopAvto tenant context (403);
- tenant credentials cannot call platform APIs (401), nor authenticate as a platform operator (403);
- cross-origin cookie-authenticated mutation is rejected (403);
- the staff session cookie is HttpOnly;
- the second tenant can use its own audit and finance CSV export endpoints (200), while the finance export contains neither the TopAvto booking ID nor the TopAvto customer's name.

The same browser run exercised customer, manager, operations and platform interfaces at 320, 360, 390, 430, 768, 1024, 1365 and 1920 px. It reported zero JavaScript page errors and zero CSP violations.

### Content Security Policy

The report-only browser audit identified inline CSS, inline style attributes and an inline script in the platform operator page. Those assets were moved to same-origin `/css/platform.css` and `/js/platform.js`; remaining dynamic inline style attributes were replaced with CSS classes. The policy was then switched to enforcing mode (`reportOnly:false`) with same-origin scripts/styles and inline script/style attributes disallowed.

The API test checks the enforced `Content-Security-Policy` response header. The browser smoke listens for `securitypolicyviolation` events and fails if any violation is observed. On the exact commit above, the browser result contained an empty CSP violation list and no page errors.

### CI and Preview deployment

On exact commit `f19826e530221dd2404032b4a1c397a86aca3178`, all four GitHub Actions workflows completed successfully:

- Validate DriveNow;
- TopAvto tests / API integration;
- Dependency security audit (`npm audit --audit-level=high`);
- TopAvto browser smoke.

The full Node test suite completed with **122 passed / 0 failed**. Dependency audit reported zero vulnerabilities. The Render Preview deployment `dep-dc5fot8jo6nc73cosgp0` completed with status `Live`; startup logs reported `TopAvto running`.

A successful CI run verifies the submitted checks only. It does not remove the outstanding release blockers above.


## Follow-up verification — 28 November 2026, integrated Preview HEAD 694bc0c9df4b7970874e4ef8140e7e70ac93a19f

The integrated branch was rechecked after the profitability-query tenant-correlation fix.

- The profitability API and CSV export now explicitly correlate each payment row with its booking using both booking ID and matching tenant ID. A regression test covers both query paths.
- The latest branch head was confirmed identical to commit 694bc0c9df4b7970874e4ef8140e7e70ac93a19f; it is 102 commits ahead of, and zero commits behind, `main`.
- All four GitHub Actions workflows associated with this exact commit completed successfully: TopAvto tests, Validate DriveNow, Dependency security audit, and TopAvto browser smoke.
- The current test count is 123 passed / 0 failed. The dependency audit completed successfully with zero high-severity-or-higher vulnerabilities reported.
- The earlier browser smoke evidence remains scoped to the test environment and controlled demonstration. It is not a production penetration test or approval for onboarding a real second rental business.

No production service, `main`, production database, production environment variable, payment provider, or customer data was changed. The readiness gate remains closed. Shared physical private-file storage, tenant-scoped backup/restore, independent export and complete SQL sign-off, per-tenant notification delivery, and full runtime worker/payment verification remain release blockers.
