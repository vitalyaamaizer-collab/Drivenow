# TopAvto SaaS: инвентаризация текущей схемы и API

Эта карта подготовлена по текущей реализации SQLite в `src/db.js` и авторизации/маршрутам в `src/server.js`. Это технический чек-лист для дальнейшей tenant-scoping работы, а не утверждение, что данные уже изолированы.

## Уже добавлено в feature-ветке

- `tenants`: реестр организаций.
- `tenant_memberships`: членство пользователя в организации с ролью owner/manager/customer.
- `platform_admins`: отдельный реестр операторов платформы; существующий владелец TopAvto автоматически туда не добавляется.
- Однократный безопасный backfill всех существующих пользователей в организацию `topavto`; существующие ID и бизнес-таблицы не меняются.
- `src/tenancy.js`: выбор организации только среди активных членств; переданный slug сам по себе не даёт доступ.
- Auth middleware добавляет `req.tenant` из проверенного членства. При нескольких членствах требуется явный selector `x-topavto-tenant`.
- Регистрация клиента и создание/изменение роли сотрудника синхронизируют членство с текущей организацией.
- Unit tests покрывают выбор организации, отказ при чужом slug, обязательный выбор при нескольких членствах, trial/suspended tenants и host mapping.

## Текущие бизнес-таблицы

32 tenant-owned таблицы теперь получают tenant_id через additive migration. При этом большинство route SQL ещё не ограничено tenant_id, а межтабличная согласованность не проверяется повсеместно. Поэтому tenant_id column не означает завершённую изоляцию; второй автопрокат подключать нельзя.

### Пользователи и бронирования
- `users` — аккаунты клиентов и сотрудников. Модель пользователей требует решения, можно ли одному человеку иметь отдельные профили в разных компаниях или общий логин с несколькими членствами.
- `cars` — автопарк.
- `bookings` — бронирования, связь с пользователем и автомобилем.
- `documents`, `profile_documents` — документы клиента.
- `payments`, `booking_deposits`, `payment_refunds`, `booking_cancellation_requests` — финансовые операции и запросы.
- `notifications` — уведомления пользователей.
- `booking_status_history`, `booking_reminders`, `booking_extension_requests` — история и сопровождение бронирования.
- `contract_signatures` — журнал согласия/подписи.

### Автомобили и операции
- `vehicle_events`, `vehicle_event_photos`, `vehicle_event_odometer_corrections` — события, фото и корректировки показаний.
- `vehicle_maintenance`, `vehicle_expenses`, `vehicle_incidents` — ТО, расходы, инциденты.
- `vehicle_preparation_checks` — подготовка к выдаче.
- `vehicle_documents`, `vehicle_document_alerts` — документы автомобилей и напоминания.
- `penalties` — штрафы.
- `maintenance_alerts` — уведомления по ТО.

### CRM и настройки
- `customer_notes` — внутренние заметки клиентов.
- `promo_codes`, `promo_redemptions` — промокоды.
- `extra_services`, `booking_extras` — дополнительные услуги.
- `audit_logs` — аудит действий.
- `loyalty_settings`, `loyalty_ledger` — legacy-таблицы программы лояльности; вкладка уже удалена, не возвращать её в интерфейс.
- `app_settings` — сейчас глобальные настройки; при переносе определить, какие настройки должны быть tenant-scoped, а какие остаются платформенными.

## Границы API, которые нужно закрыть

### Авторизация и членство
- Вход по телефону клиента и вход сотрудников.
- Регистрация клиента: публичный tenant определяется по подтверждённому slug/домену; по умолчанию сейчас `topavto`.
- Создание сотрудника и смена роли должны создавать/обновлять membership только в активном tenant.
- Приглашения, сброс пароля, блокировка сотрудника и смена активной организации должны быть tenant-aware.

### Административные API
Все существующие `/api/admin/**` маршруты нужно проверить, включая:
- автомобили, доступность, календарь и бронирования;
- документы клиентов, выдачу/возврат, осмотры, фото и подписи;
- операции, ремонты, ТО, штрафы и инциденты;
- расходы, финансы, прибыльность и отчёты;
- CRM, заметки, сегменты и уведомления;
- договоры, промокоды и дополнительные услуги;
- аудит, экспорт и резервные копии.

### Клиентские API
Все клиентские маршруты должны получать организацию из `req.tenant`, а не из произвольного ID в запросе:
- профиль и документы;
- список автомобилей и доступность;
- создание, просмотр, продление и отмена брони;
- история статусов, договор и подпись;
- уведомления, оплаты и возвраты.

### Файлы и фоновые процессы
- Multer uploads и выдача приватных файлов должны проверять membership и tenant_id записи.
- Имена/ключи файлов должны включать непредсказуемый tenant-scoped идентификатор; сам префикс не заменяет авторизацию.
- Напоминания, уведомления, Telegram, webhooks и резервные копии должны иметь tenant context.
- Резервное копирование должно сохранять tenant boundary и не допускать экспорт одной компании другой.

## Критическая оговорка текущего этапа

Добавление реестра организаций и `req.tenant` — только фундамент. Большинство SQL-запросов бизнес-функций пока не ограничено tenant_id. Поэтому эта ветка не должна сливаться в production и не должна использоваться для подключения второго автопроката, пока не выполнена следующая работа:

1. Добавить tenant_id во все tenant-owned таблицы.
2. Заполнить их TopAvto tenant в транзакционной миграции с проверками связей.
3. Обеспечить tenant_id во всех SELECT/INSERT/UPDATE/DELETE и связях.
4. Закрыть прямой доступ к файлам и экспорту.
5. Добавить интеграционные тесты cross-tenant для каждого семейства API.
6. Прогнать полную CI и тестовый запуск на копии базы.

## Целевой порядок включения второго клиента

Второго клиента можно создавать только после завершения пунктов выше. Пока доступна лишь внутренняя заготовка tenant registry и проверенного контекста; SaaS onboarding, биллинг и изоляция данных ещё не готовы.


## Реестр маршрутов (118 объявлений в src/server.js)

Каждый маршрут ниже требует классификации как platform-wide, tenant-scoped или public tenant discovery. Для tenant-scoped маршрутов необходимо проверить чтение, запись, связанные ID и файлы.

- L46: `app.post("/api/csp-report",cspReportLimiter,express.raw({type:["application/csp-report","application/reports+json"],limit:"8kb"}),(req,res)=>{`
- L146: `app.get("/api/admin/session",auth,admin,(req,res)=>res.json({user:req.user}));`
- L147: `app.get("/api/admin/loyalty/settings",auth,admin,(req,res)=>res.json({settings:getLoyaltySettings()}));`
- L148: `app.put("/api/admin/loyalty/settings",auth,admin,(req,res)=>{`
- L155: `app.get("/api/admin/extras",auth,admin,(req,res)=>{`
- L159: `app.post("/api/admin/extras",auth,admin,(req,res)=>{`
- L175: `app.patch("/api/admin/extras/:id",auth,admin,(req,res)=>{`
- L183: `app.get("/api/admin/promos",auth,admin,(req,res)=>{`
- L187: `app.post("/api/admin/promos",auth,admin,(req,res)=>{`
- L204: `app.patch("/api/admin/promos/:id",auth,admin,(req,res)=>{`
- L270: `app.get("/api/admin/backup",auth,admin,rateLimit({windowMs:60*60*1000,limit:2,standardHeaders:"draft-7"}),createEncryptedBackup);`
- L271: `app.get("/api/internal/backup",backupJobAuth,rateLimit({windowMs:60*60*1000,limit:2,standardHeaders:"draft-7"}),createEncryptedBackup);`
- L292: `app.get("/api/admin/audit",auth,admin,(req,res)=>{`
- L300: `app.get("/api/admin/audit/export",auth,admin,(req,res)=>{`
- L316: `app.get("/api/admin/staff",auth,admin,(req,res)=>{`
- L321: `app.post("/api/admin/staff",auth,admin,(req,res)=>{`
- L340: `app.patch("/api/admin/staff/:id/role",auth,admin,(req,res)=>{`
- L349: `app.patch("/api/admin/staff/:id/status",auth,admin,(req,res)=>{`
- L420: `app.get("/api/health",(_,res)=>res.json({ok:true,service:"drivenow-api"}));`
- L423: `app.post("/api/auth/register",(req,res)=>{`
- L438: `app.post("/api/auth/login",(req,res)=>{`
- L442: `app.post("/api/auth/logout",auth,(req,res)=>{`
- L450: `app.get("/api/auth/me",auth,(req,res)=>res.json({user:req.user}));`
- L451: `app.post("/api/auth/change-password",auth,(req,res)=>{`
- L464: `app.patch("/api/profile",auth,(req,res)=>{`
- L472: `app.get("/api/cars",(req,res)=>{`
- L478: `app.get("/api/cars/:id/availability",(req,res)=>{`
- L498: `app.get("/api/loyalty",auth,(req,res)=>{`
- L504: `app.get("/api/extras",(_,res)=>{`
- L508: `app.post("/api/promos/validate",auth,(req,res)=>{`
- L520: `app.post("/api/bookings",auth,(req,res)=>{`
- L606: `app.post("/api/bookings/:id/extensions",auth,(req,res)=>{`
- L631: `app.get("/api/bookings/:id/extensions",auth,(req,res)=>{`
- L637: `app.get("/api/admin/extension-requests",auth,admin,(req,res)=>{`
- L644: `app.patch("/api/admin/extension-requests/:id",auth,admin,(req,res)=>{`
- L676: `app.get("/api/bookings/:id/history",auth,(req,res)=>{`
- L684: `app.get("/api/bookings",auth,(req,res)=>{`
- L693: `app.patch("/api/bookings/:id/cancel",auth,(req,res)=>{`
- L701: `app.post("/api/bookings/:id/cancellation-request",auth,(req,res)=>{`
- L722: `app.get("/api/admin/cancellation-requests",auth,financeAccess,(req,res)=>{`
- L732: `app.patch("/api/admin/cancellation-requests/:id/status",auth,financeAccess,(req,res)=>{`
- L773: `app.get("/api/admin/fleet-calendar",auth,admin,(req,res)=>{`
- L799: `app.get("/api/admin/bookings",auth,admin,(req,res)=>{`
- L807: `app.get("/api/admin/bookings/:id/history",auth,admin,(req,res)=>{`
- L815: `app.get("/api/admin/bookings/:id/alternatives",auth,admin,(req,res)=>{`
- L830: `app.post("/api/admin/bookings/:id/reject",auth,admin,(req,res)=>{`
- L844: `app.patch("/api/admin/bookings/:id/status",auth,admin,(req,res)=>{`
- L881: `app.get("/api/admin/overview",auth,admin,(req,res)=>{`
- L904: `app.get("/api/admin/cars",auth,fleetReadAccess,(_,res)=>res.json({cars:db.prepare("SELECT * FROM cars ORDER BY id DESC").all().map(c=>({...carOut(c),active:!!c.active}))}));`
- L905: `app.post("/api/admin/cars",auth,admin,(req,res)=>{`
- L913: `app.put("/api/admin/cars/:id",auth,admin,(req,res)=>{`
- L923: `app.delete("/api/admin/cars/:id",auth,admin,(req,res)=>{`
- L932: `app.get("/api/admin/customers",auth,admin,(req,res)=>{`
- L951: `app.get("/api/admin/customers/:id",auth,admin,(req,res)=>{`
- L987: `app.post("/api/admin/customers/:id/notes",auth,admin,(req,res)=>{`
- L998: `app.post("/api/admin/customers/:id/offer",auth,admin,(req,res)=>{`
- L1095: `app.post("/api/admin/booking-reminders/run",auth,operationsAccess,(req,res)=>{`
- L1100: `app.post("/api/payments/tbank/notification",(req,res)=>{`
- L1119: `app.get("/api/profile/documents",auth,(req,res)=>{`
- L1123: `app.post("/api/profile/documents",auth,(req,res)=>upload.single("document")(req,res,err=>{`
- L1139: `app.delete("/api/profile/documents/:type",auth,(req,res)=>{`
- L1149: `app.post("/api/bookings/:id/documents",auth,(req,res)=>upload.single("document")(req,res,err=>{`
- L1164: `app.get("/api/bookings/:id/documents",auth,(req,res)=>{`
- L1168: `app.get("/api/admin/settings/document-verification",auth,admin,(req,res)=>{`
- L1171: `app.put("/api/admin/settings/document-verification",auth,admin,(req,res)=>{`
- L1178: `app.get("/api/admin/documents",auth,admin,(req,res)=>res.json({documents:db.prepare("SELECT d.id,d.booking_id bookingId,d.user_id userId,d.document_type documentType,d.original_name originalName,d.status,d.review_note reviewNote,d.created_at createdAt,u.name customerName,u.email,b.start_date startDate,b.end_date endDate FROM documents d JOIN users u ON u.id=d.user_id JOIN bookings b ON b.id=d.booking_id ORDER BY d.created_at DESC").all()}));`
- L1179: `app.get("/api/admin/documents/:id/file",auth,admin,(req,res)=>{`
- L1184: `app.patch("/api/admin/documents/:id/review",auth,admin,(req,res)=>{`
- L1191: `app.post("/api/bookings/:id/checkout",auth,async(req,res)=>{`
- L1229: `app.get("/api/bookings/:id/payment",auth,async(req,res)=>{`
- L1248: `app.get("/api/bookings/:id/contract",auth,(req,res)=>{`
- L1254: `app.get("/api/notifications",auth,(req,res)=>res.json({notifications:db.prepare("SELECT id,title,body,read_at readAt,created_at createdAt FROM notifications WHERE user_id=? ORDER BY id DESC LIMIT 50").all(req.user.id)}));`
- L1255: `app.patch("/api/notifications/:id/read",auth,(req,res)=>{const r=db.prepare("UPDATE notifications SET read_at=CURRENT_TIMESTAMP WHERE id=? AND user_id=?").run(Number(req.params.id),req.user.id);res.json({ok:!!r.changes});});`
- L1259: `app.get("/api/admin/calendar",auth,operationsAccess,(req,res)=>{`
- L1266: `app.get("/api/admin/vehicles/:id/condition-history",auth,operationsAccess,(req,res)=>{`
- L1298: `app.post("/api/admin/vehicle-events/:eventId/odometer-corrections",auth,operationsAccess,(req,res)=>{`
- L1322: `app.get("/api/admin/alerts",auth,admin,(req,res)=>{`
- L1352: `app.get("/api/admin/operations",auth,operationsAccess,(req,res)=>{`
- L1359: `app.get("/api/admin/vehicle-events/:eventId/photos/:photoId",auth,operationsAccess,(req,res)=>{`
- L1368: `app.get("/api/admin/bookings/:id/inspection-act/:eventType",auth,operationsAccess,(req,res)=>{`
- L1394: `app.get("/api/admin/bookings/:id/inspection-comparison",auth,operationsAccess,(req,res)=>{`
- L1434: `app.post("/api/admin/bookings/:id/inspection",auth,operationsAccess,(req,res)=>upload.array("photos",8)(req,res,err=>{`
- L1480: `app.get("/api/admin/incidents",auth,operationsAccess,(req,res)=>{`
- L1484: `app.post("/api/admin/bookings/:id/incidents",auth,operationsAccess,(req,res)=>upload.single("photo")(req,res,err=>{`
- L1528: `app.get("/api/admin/incidents/:id/photo",auth,operationsAccess,(req,res)=>{`
- L1535: `app.patch("/api/admin/incidents/:id/repair-status",auth,operationsAccess,(req,res)=>{`
- L1597: `app.patch("/api/admin/incidents/:id/status",auth,financeAccess,(req,res)=>{`
- L1607: `app.get("/api/admin/inspections/:id/photo",auth,operationsAccess,(req,res)=>{`
- L1612: `app.post("/api/admin/bookings/:id/penalties",auth,financeAccess,(req,res)=>{`
- L1619: `app.get("/api/admin/finance-summary",auth,financeAccess,(req,res)=>{`
- L1633: `app.get("/api/admin/deposits",auth,financeAccess,(req,res)=>{`
- L1637: `app.post("/api/admin/bookings/:id/deposit",auth,financeAccess,(req,res)=>{`
- L1651: `app.patch("/api/admin/deposits/:id/status",auth,financeAccess,(req,res)=>{`
- L1667: `app.get("/api/admin/payments",auth,financeAccess,(req,res)=>{`
- L1674: `app.get("/api/admin/refunds",auth,financeAccess,(req,res)=>{`
- L1683: `app.post("/api/admin/payments/:id/refunds",auth,financeAccess,(req,res)=>{`
- L1697: `app.patch("/api/admin/refunds/:id/status",auth,financeAccess,(req,res)=>{`
- L1727: `app.get("/api/admin/penalties",auth,financeAccess,(req,res)=>res.json({penalties:db.prepare('SELECT p.*,b.user_id userId,b.customer_name customerName,c.name carName FROM penalties p JOIN bookings b ON b.id=p.booking_id JOIN cars c ON c.id=b.car_id ORDER BY p.created_at DESC').all()}));`
- L1728: `app.patch("/api/admin/penalties/:id/status",auth,financeAccess,(req,res)=>{`
- L1732: `app.get("/api/admin/expenses",auth,financeAccess,(req,res)=>{`
- L1739: `app.post("/api/admin/expenses",auth,financeAccess,(req,res)=>{`
- L1760: `app.get("/api/admin/fleet-profitability",auth,financeAccess,(req,res)=>{`
- L1800: `app.get("/api/admin/finance-reconciliation",auth,financeAccess,(req,res)=>{`
- L1837: `app.get("/api/admin/finance-export/:type",auth,financeAccess,(req,res)=>{`
- L1910: `app.get("/api/admin/cars/:id/profile",auth,fleetReadAccess,(req,res)=>{`
- L1941: `app.get("/api/admin/cars/:id/documents",auth,fleetReadAccess,(req,res)=>{`
- L1948: `app.post("/api/admin/cars/:id/documents",auth,fleetAccess,(req,res)=>{`
- L1965: `app.patch("/api/admin/vehicle-documents/:id/archive",auth,fleetAccess,(req,res)=>{`
- L1972: `app.get("/api/admin/vehicle-documents/alerts",auth,fleetAccess,(req,res)=>{`
- L1986: `app.patch("/api/admin/cars/:id/restore",auth,admin,(req,res)=>{`
- L1993: `app.get("/api/admin/preparation",auth,fleetAccess,(req,res)=>{`
- L2000: `app.put("/api/admin/cars/:id/preparation",auth,fleetAccess,(req,res)=>{`
- L2015: `app.get("/api/admin/maintenance",auth,fleetAccess,(req,res)=>{`
- L2019: `app.get("/api/admin/maintenance/alerts",auth,fleetAccess,(req,res)=>{`
- L2056: `app.post("/api/admin/maintenance",auth,fleetAccess,(req,res)=>{`
- L2080: `app.patch("/api/admin/maintenance/:id/status",auth,fleetAccess,(req,res)=>{`
- L2099: `app.post("/api/bookings/:id/signature",auth,(req,res)=>{`
- L2106: `app.get("/api/admin/signatures",auth,operationsAccess,(_,res)=>res.json({signatures:db.prepare("SELECT s.booking_id bookingId,s.signer_name signerName,s.signed_at signedAt,u.email,b.start_date startDate,b.end_date endDate FROM contract_signatures s JOIN users u ON u.id=s.user_id JOIN bookings b ON b.id=s.booking_id ORDER BY s.signed_at DESC").all()}));`


## Инструмент проверки перед миграцией

Команда `npm run tenancy:preflight` читает SQLite только в режиме readonly и выводит агрегированный отчёт по 32 tenant-owned таблицам: число строк, наличие tenant_id, NULL и битые tenant-ссылки, users без membership и FK violations. `app_settings` выделена отдельно до классификации её ключей. Команда не выполняет миграцию и не меняет базу.


## Tenant ownership migration: текущая реализация

- `src/tenant-schema.js` добавляет `tenant_id NOT NULL` в 32 бизнес-таблицы, сохраняя исходные ID и значения.
- Для legacy INSERT временно установлен default на tenant TopAvto. После полной переделки всех write paths каждый INSERT обязан передавать `req.tenant.tenantId` явно; только затем можно будет убрать legacy default.
- INSERT/UPDATE triggers запрещают NULL и неизвестный tenant ID; отдельные triggers не позволяют удалить tenant или изменить его ID, пока существуют принадлежащие ему бизнес-записи.
- `npm run tenancy:preflight` проверяет таблицы, tenant_id, guard triggers, NULL/битые tenant-ссылки, memberships и foreign key violations; режим БД readonly.
- `app_settings` не мигрируется до классификации ключей: платформенные секреты нельзя переносить в настройки автопроката.

Это только первый этап миграции схемы. Все SELECT/UPDATE/DELETE, JOIN, вложенные ID, публичный каталог, файлы, webhooks, фоновые задачи и backup/export ещё должны получить сквозной tenant scope.


## Tenant-scoping progress (feature branch)

Added explicit tenant filters/writes across the main catalog, availability, fleet CRUD/calendar, booking creation/list/review/cancel/extension, customer and admin document workflows, contract signatures, extras/promos, customer CRM, vehicle profile, maintenance/preparation/document alerts, and booking reminder/hold-expiry workers. Public catalog endpoints now resolve the public tenant by trusted hostname mapping. Added `test/tenant-route-scope.test.js` to guard core route scoping.

Seven affected JavaScript files passed syntax parsing and the focused static route-scope assertions passed. Full npm tests and green CI are not established: GitHub Actions runs fail with no step summaries and logs return BlobNotFound.

Remaining blockers include vehicle handover/return events and photos, incidents, full finance/deposits/penalties/refunds, every private file path, audit/export/backup, T-Bank webhooks, remaining workers and notification delivery. `app_settings`, global `users.loyalty_points`, and global profile-document uniqueness still need tenant-aware design. Legacy default tenant_id remains temporarily. Do not merge or onboard a second tenant yet.


## Дополнение: tenant-local настройки и клиентские балансы

- `tenant_settings` хранит runtime-настройки организации по составному ключу `(tenant_id, key)`. Глобальная `app_settings` оставлена для миграционных маркеров платформы; пользовательская настройка проверки документов перенесена в `tenant_settings`.
- Баланс лояльности перенесён с глобальной записи `users` на `tenant_memberships.loyalty_points`. Исторический баланс переносится в членство TopAvto при первой миграции; начисление, списание, возврат и CRM-чтение работают в рамках выбранной организации.
- `profile_documents` пересоздаётся с сохранением ID и файловых имён, но с уникальностью `(tenant_id, user_id, document_type)`, чтобы один пользователь мог иметь отдельные документы в разных организациях.
- Резервная копия всей базы и общего каталога файлов больше не доступна из tenant-admin endpoint. Внутренний backup endpoint остаётся защищённым отдельным секретом и предназначен оператору платформы; tenant-scoped экспорт ещё предстоит реализовать.
- Проверены и дополнительно ограничены legacy photo route, штрафы, календарные joins, T-Bank payment updates, contract-signature subqueries и refund joins.

- Настройки лояльности (процент начисления и лимит списания) также перенесены в `tenant_settings`; старая таблица `loyalty_settings` больше не используется runtime API.
- Уникальность кодов промокодов и дополнительных услуг перестраивается с глобальной на tenant-local (`tenant_id, code`); ID записей и ссылки дочерних таблиц сохраняются, после миграции выполняется `foreign_key_check`.

- `npm run tenancy:preflight` теперь использует единый `TENANT_OWNED_TABLES` и отдельно блокирует запуск при отсутствии tenant-local unique keys для профильных документов, промокодов и дополнительных услуг, при сохранении старых глобальных unique keys, а также при отсутствии `tenant_memberships.loyalty_points`.

- Authenticated sessions now expose `tenantId`, `tenantSlug`, `tenantName`, and `tenantRole` from the selected membership. Staff login authorizes by the current tenant membership, not the legacy global `users.staff_role`; admin and operations portals use `tenantRole` for UI access. When `TENANT_DOMAIN_MAP` is configured, the request hostname selects the tenant by its mapped slug; an explicit tenant selector remains membership-checked.
- Customer and staff login both use the same trusted hostname/tenant-selector resolver before membership validation; finance refund aggregates explicitly correlate refunds with the parent payment tenant in monthly overview and profitability exports.
- Booking calendar, overdue-return and alternative-car checks now correlate `vehicle_events` with the parent booking's `tenant_id`; regression tests prohibit event existence checks by booking ID alone.
- Booking cancellation, expired-hold cleanup, loyalty restoration/earning, and promo-redemption release helpers now require an explicit tenant ID and verify the booking with `(booking_id, tenant_id)` before changing tenant-owned balances or counters; payment webhooks pass the payment tenant explicitly.


### Payment/refund tenant boundary audit — T-Bank webhook hardening
- Admin payment list and refund list are filtered by the current tenant; payment-to-booking and booking-to-car joins require matching tenant IDs.
- Refund request creation, review, totals, payment status updates, reconciliation, and CSV export use tenant-scoped payment/refund rows. Refund aggregates correlate `payment_refunds.tenant_id` with the parent payment tenant.
- T-Bank notification now resolves a payment only through its tenant-owned booking, and only transitions a payment from `pending` to `paid` or `failed`. Repeated or late notifications cannot change an already-paid, refunded, or failed payment, and side effects/notifications run only when the guarded update changes a row.
- A regression assertion covers the webhook join and guarded status transition. This is a static/source-level regression test; full CI and the complete Node test suite remain unverified.


### Inspection photos and odometer history follow-up
- Corrected the fleet vehicle-profile inspection photo count: the child photo aggregate now matches both `vehicle_event_photos.tenant_id` and its parent event tenant, as well as the event ID. This closes a cross-tenant aggregate leak where colliding legacy event IDs could inflate another tenant's photo count.
- Re-audited inspection photo retrieval and upload paths: photo rows are selected by tenant plus event/photo ID, and new photo/correction rows are inserted with the active tenant ID. Odometer correction lookups correlate the correction tenant to the parent event tenant.
- Added a source-level regression assertion for the photo-count correlation. Runtime integration tests and CI remain pending; this does not authorize second-tenant onboarding.


### Cancellation request status tenant correlation
- The customer booking list now correlates the latest cancellation-request status to the booking's tenant (`cr.tenant_id=b.tenant_id`) as well as booking ID. This prevents a same-ID child row in another tenant from influencing the displayed status.
- Re-audited the cancellation request flow: create, admin list, review lookup/update, linked booking, payment lookup and refund reservation are all constrained to the active tenant.
- Added a source-level regression assertion to the customer booking-list scope test. Runtime integration/CI verification remains outstanding.


### Notification delivery boundary
- The shared notification helper now requires an explicit tenant ID; it no longer guesses a tenant from the recipient's membership count. The INSERT succeeds only when the recipient has an active membership in that exact tenant. All current call sites pass the tenant ID from the authenticated request, tenant-owned booking/payment, or tenant-aware background job.
- Customer notification list/read endpoints remain filtered by `(tenant_id,user_id)`. Vehicle-document and maintenance alerts select active owner/manager memberships from the current tenant before inserting tenant-tagged notifications.


### Staff portal phone authentication
- Staff portal login accepts the existing phone/password path as well as the legacy email/password path. When phone login resolves an active `owner` or `manager` membership, it issues the staff-session cookie (not the customer-session cookie); customer memberships continue to receive the customer-session cookie. The staff portal login field is text-based and explains both accepted identifiers.
- The staff portal sends the `X-TopAvto-Portal: staff` selector on authenticated requests, so the correct cookie is read. Membership role remains authoritative; global `users.role` is not used to grant tenant staff permissions.

- Password-change session refresh now also selects customer vs staff cookie from the current `tenantRole`, not the legacy global `staffRole` field. This avoids misclassifying a user who is staff in one tenant and a customer in another.


### Tenant-local staff membership linking

- Added an authenticated owner/manager endpoint to attach an existing active customer account to the current tenant as an owner or manager. The target is resolved by its globally unique email; a global administrator account is rejected, and an existing membership in the same tenant returns a conflict.
- The operation creates only a `tenant_memberships` row. It does not change the account's global role, password, or global active state, so the same identity can hold different tenant-local roles in separate organizations.
- Staff role and membership status updates now rely on the current tenant membership and ordinary customer account type, not the legacy global `users.staff_role` marker. This removes a blocker for users who are linked to a second tenant without modifying their global profile.
- The API endpoint has a source-level regression test. The admin interface does not yet expose an account-linking workflow; invitation delivery, acceptance, and self-service tenant switching remain unimplemented. Do not treat this backend endpoint as a complete tenant onboarding flow.
