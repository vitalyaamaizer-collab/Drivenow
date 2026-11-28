# Карта владения данными для SaaS multi-tenancy

Статус: проектная спецификация для ветки `feature/saas-multitenancy-foundation`.
Документ не включает миграцию и не разрешает подключать второй автопрокат. Текущие бизнес-таблицы пока общие; изоляция данных ещё не реализована.

## 1. Базовая модель

- `users` — глобальная учётная запись (идентичность и способ входа). Сам факт существования пользователя не даёт доступ ни к одной организации.
- `tenants` — организации-автопрокаты.
- `tenant_memberships` — единственный источник доступа пользователя к конкретной организации и его роли в ней.
- `platform_admins` — отдельные операторы SaaS-платформы. Владелец TopAvto не становится platform admin автоматически.
- Все данные бизнеса, настройки автопроката, файлы и фоновые задания принадлежат конкретному tenant.
- Tenant ID никогда не принимается как доказательство доступа из body/query/header. Сначала сервер проверяет membership, затем использует `req.tenant.tenantId`.
- Публичные страницы и регистрация должны разрешать tenant через доверенный домен/публичную конфигурацию. Заголовок `x-topavto-tenant` допустим только как selector после проверки membership для закрытых запросов; для регистрации нужен отдельный allowlisted public tenant resolver.

## 2. Классификация текущих 37 таблиц

### Глобальные таблицы платформы / идентификации

| Таблица | Владение | Целевое решение |
|---|---|---|
| `users` | Глобальная идентичность | Оставить глобальной. Не хранить в ней бизнес-данные конкретного автопроката. Роли и доступ брать из membership. Уникальность телефона/email остаётся глобальной, пока продуктово не принято иное. |
| `tenants` | Платформа | Оставить глобальной: организация, slug, статус, тариф/план. |
| `tenant_memberships` | Платформа + пользователь | Оставить глобальной связующей таблицей; уникальность `(tenant_id,user_id)`, роль и статус проверяются на каждом запросе. |
| `platform_admins` | Платформа | Оставить глобальной; доступ к ней только отдельной платформенной авторизацией. |

### Tenant-owned: клиенты, автопарк и бронирования

| Таблица | Основной владелец / связь | Обязательное изменение |
|---|---|---|
| `cars` | Автопрокат | `tenant_id NOT NULL`; уникальные бизнес-ключи и выборки в рамках tenant. |
| `bookings` | Автопрокат; ссылки на клиента и машину | `tenant_id NOT NULL`; проверять, что customer membership и car принадлежат тому же tenant. |
| `documents` | Автопрокат; booking + customer | `tenant_id NOT NULL`; доступ к файлу только через tenant-scoped booking/document. |
| `profile_documents` | Конфиденциальные документы клиента в контексте автопроката | `tenant_id NOT NULL`; уникальность `(tenant_id,user_id,document_type)`; не считать глобальным профилем. |
| `notifications` | Автопрокат + пользователь | `tenant_id NOT NULL`; пользователь должен иметь membership в tenant. |
| `customer_notes` | CRM автопроката + customer | `tenant_id NOT NULL`; customer и автор должны быть допустимы в tenant. |
| `booking_status_history` | История бронирования | `tenant_id NOT NULL`; booking и actor проверяются в том же tenant. |
| `booking_extension_requests` | Запрос по бронированию | `tenant_id NOT NULL`; booking, customer и reviewer должны совпадать по tenant. |
| `booking_cancellation_requests` | Запрос по бронированию | `tenant_id NOT NULL`; те же правила согласованности. |
| `booking_reminders` | Напоминания по бронированию | `tenant_id NOT NULL`; уникальность и выборки включают tenant. |
| `contract_signatures` | Подпись по бронированию | `tenant_id NOT NULL`; booking и signer должны принадлежать tenant. |

### Tenant-owned: деньги, тарифы и дополнительные услуги

| Таблица | Основной владелец / связь | Обязательное изменение |
|---|---|---|
| `payments` | Автопрокат + booking/customer | `tenant_id NOT NULL`; provider IDs и поиск webhook должны быть tenant-safe и идемпотентны. |
| `payment_refunds` | Возврат по платежу | `tenant_id NOT NULL`; refund/payment tenant совпадают. |
| `booking_deposits` | Залог по бронированию | `tenant_id NOT NULL`; booking/customer/creator tenant совпадают. |
| `penalties` | Штраф по бронированию | `tenant_id NOT NULL`; booking и связанные incident/payment refs проверяются. |
| `vehicle_expenses` | Расход автопарка | `tenant_id NOT NULL`; car и created_by проверяются в tenant. |
| `promo_codes` | Промокоды автопроката | `tenant_id NOT NULL`; уникальность кода `(tenant_id,code)`, а не глобальная. |
| `promo_redemptions` | Использование промокода в бронировании | `tenant_id NOT NULL`; promo, booking и customer tenant совпадают. |
| `extra_services` | Каталог услуг автопроката | `tenant_id NOT NULL`; уникальность code в рамках tenant. |
| `booking_extras` | Снимок услуги в бронировании | `tenant_id NOT NULL`; booking и service tenant совпадают; сохранённый снимок цены остаётся неизменным. |
| `loyalty_settings` | Настройки программы конкретного автопроката | Tenant-scoped либо legacy-архив; не оставлять общими. Вкладку лояльности не возвращать в интерфейс. |
| `loyalty_ledger` | Баллы клиента конкретного автопроката | `tenant_id NOT NULL`; пользовательский баланс нельзя делить между компаниями. Текущие `users.loyalty_points` — legacy-поле, его нельзя использовать как общий баланс SaaS. |

### Tenant-owned: эксплуатация автомобилей

| Таблица | Основной владелец / связь | Обязательное изменение |
|---|---|---|
| `vehicle_events` | Выдача/возврат автомобиля по booking | `tenant_id NOT NULL`; car и booking принадлежат tenant. |
| `vehicle_event_photos` | Фото события осмотра | Tenant через event; добавить явный `tenant_id` для безопасного поиска/авторизации файлов. |
| `vehicle_event_odometer_corrections` | Корректировка показаний события | `tenant_id NOT NULL`; event и corrected_by принадлежат tenant. |
| `vehicle_maintenance` | ТО автомобиля | `tenant_id NOT NULL`; car принадлежит tenant. |
| `vehicle_preparation_checks` | Чек-лист подготовки автомобиля | `tenant_id NOT NULL`; составной ключ/уникальность по `(tenant_id,car_id)`. |
| `vehicle_documents` | Документы автомобиля | `tenant_id NOT NULL`; car и created_by tenant совпадают. |
| `vehicle_document_alerts` | Напоминание по документу машины | `tenant_id NOT NULL`; vehicle_document и адресат tenant совпадают. |
| `maintenance_alerts` | Напоминание по ТО | `tenant_id NOT NULL`; maintenance и адресат tenant совпадают. |
| `vehicle_incidents` | Инцидент по автомобилю/бронированию | `tenant_id NOT NULL`; car, booking, penalty, maintenance, expense и авторы tenant совпадают. |

### Tenant-owned: аудит и настройки

| Таблица | Владение | Обязательное изменение |
|---|---|---|
| `audit_logs` | Аудит организации | `tenant_id` для действий организации; отдельные платформенные события должны иметь явно определённый platform scope. Не писать паспорта, права, токены, пароли и содержимое файлов в details_json. |
| `app_settings` | Сейчас смешаны настройки платформы и TopAvto | Разделить на платформенные настройки и tenant-настройки. Tenant-настройки хранить с ключом `(tenant_id,key)`; переносить существующие бизнес-настройки в TopAvto. Глобальные секреты и конфигурацию провайдера не копировать в tenant settings. |

Итого: 4 таблицы платформы/идентичности; остальные 33 таблицы содержат или будут содержать tenant-owned данные и должны быть tenant-scoped либо явно выведены из эксплуатации. Перед миграцией перечень сверять с реальной схемой SQLite через `sqlite_master` и `PRAGMA table_info`, так как старые инсталляции могут содержать дополнительные legacy-таблицы.

## 3. Обязательные инварианты связей

Одного `tenant_id` в строке недостаточно. Для каждой связи между бизнес-таблицами должны выполняться оба условия:
1. внешний ключ указывает на существующую запись;
2. обе записи имеют один и тот же `tenant_id`.

Целевой подход для SQLite — добавить уникальные ключи `(tenant_id,id)` на родительских таблицах и составные внешние ключи там, где это возможно. Если миграция старой схемы не позволяет безопасно добавить составной FK, проверка выполняется транзакционно в сервисном слое и закрепляется интеграционным тестом. Нельзя полагаться только на последовательность проверки в интерфейсе.

Особо опасные цепочки:
- booking → car + customer;
- document/profile_document → booking/customer;
- payment → booking/customer → refund;
- deposit/penalty → booking/car/customer;
- vehicle event → booking/car → photos/corrections;
- incident → booking/car → penalty/maintenance/expense;
- maintenance/document alert → vehicle record + recipient;
- CRM note → customer + author;
- audit record → actor + entity.

## 4. API и фоновые процессы

В текущем `src/server.js` найдено 118 объявлений маршрутов. Все tenant-owned операции должны получать tenant из проверенного контекста и использовать его во всех чтениях, вставках, изменениях, удалениях, JOIN, подзапросах, подсчётах, экспортных запросах и поиске по ID.

Отдельно закрыть:
- публичный каталог и доступность машин: tenant должен разрешаться из домена/публичной конфигурации;
- auth/register: нельзя позволять произвольным slug создавать пользователей в чужой организации;
- admin/staff: сотрудник, которого редактируют, обязан состоять в текущем tenant;
- payment webhook: однозначно определить tenant по подписанному/проверенному provider reference, не доверять tenant из тела webhook;
- backup/export: tenant backup не должен включать данные соседней организации; platform backup — только отдельная привилегированная операция;
- загрузку и скачивание файлов: авторизация по связанной tenant-записи до отдачи байтов;
- напоминания, планировщики и фоновые задачи: tenant context обязателен на каждом задании;
- отчёты и агрегаты: все JOIN и суммы ограничены tenant.

## 5. Безопасный план миграции

1. Снять схему и количество строк каждой таблицы на копии базы; сохранить резервную копию.
2. Зафиксировать TopAvto tenant ID и проверить membership всех существующих пользователей.
3. Для каждой tenant-owned таблицы добавить nullable `tenant_id` и tenant-индексы.
4. Заполнить TopAvto tenant ID по графу связей, начиная с cars/users и далее через booking/car/document/payment relations. Не использовать один общий UPDATE без проверки связей.
5. Для каждой таблицы проверить: нет NULL tenant_id; нет ссылок между разными tenant; количество строк и первичные ID совпадают до/после.
6. Добавить NOT NULL / CHECK / составные FK там, где поддерживается безопасной миграцией SQLite. Если нужен rebuild таблицы — делать отдельным этапом с проверкой внешних ключей.
7. Изменить SQL во всех маршрутах и фоновых задачах; использовать параметризованные tenant filters.
8. Добавить негативные интеграционные тесты на подмену ID, tenant header, body/query tenant, вложенные foreign IDs, документы и файлы, webhook, backup/export.
9. Запустить полный `npm test`, проверку миграции на копии реальной базы и cross-tenant test suite.
10. Только после ревью и зелёного CI разрешать staging. Production и второй автопрокат — отдельный этап после проверки резервного восстановления и локализации персональных данных.

## 6. Условия допуска к следующему этапу

- В каждой tenant-owned таблице нет строк без tenant.
- Ни один JOIN/подзапрос не может пересечь границу tenant.
- Все ID-маршруты возвращают 404/403 для записи другого tenant без раскрытия её содержимого.
- Файловые URL не работают без авторизации и проверки tenant.
- Webhook, фоновые задания, экспорт и резервные копии изолированы.
- Cross-tenant тесты проходят для чтения, создания, обновления, удаления, списков, поиска, статистики и файлов.
- Полный CI зелёный; миграция проверена на копии существующей базы с сохранением ID и числа строк.

До выполнения всех условий PR остаётся draft, не сливается в main, Render не обновляется, второй автопрокат не подключается. Реальные паспорта и водительские удостоверения не загружать до готовности прав доступа, защищённого хранилища, резервного копирования и правовой проверки.


## 7. Read-only preflight перед миграцией

Добавлена команда `npm run tenancy:preflight`. Она открывает SQLite-файл в режиме `readonly` и не меняет данные. Путь задаётся через `DATABASE_FILE`; без переменной используется стандартный `data/drivenow.sqlite`.

Отчёт показывает только технические агрегаты: наличие таблиц, число строк, наличие `tenant_id`, количество NULL/битых tenant-ссылок, пользователей без membership и нарушения внешних ключей. Персональные данные клиентов не выводятся. Код завершения 2 означает, что найдены блокеры; 1 — что проверка не смогла прочитать БД.

Важно:
- сначала запускать только на резервной копии;
- команда не добавляет tenant_id и не исправляет записи;
- `app_settings` намеренно анализируется отдельно: перед миграцией нужно классифицировать каждый ключ, чтобы секреты платформы не стали настройками арендатора;
- успешный preflight — лишь инвентаризация схемы, не доказательство полной tenant-изоляции.


## 8. Реализованный этап tenant_id (feature branch)

В `src/tenant-schema.js` добавлена повторно безопасная additive migration для 32 tenant-owned таблиц (все перечисленные выше, кроме `app_settings`):

- добавляет `tenant_id INTEGER NOT NULL DEFAULT <TopAvto tenant id>`, если колонки ещё нет;
- сохраняет существующие первичные ключи и значения строк;
- добавляет индекс по `tenant_id`;
- устанавливает INSERT/UPDATE triggers, которые запрещают NULL и несуществующий tenant_id;
- запрещает удалять tenant или менять его ID, пока за ним закреплены бизнес-строки;
- выполняет проверку отсутствия строк с NULL/невалидным tenant_id;
- выполняется одной SQLite-транзакцией и останавливается, если обязательная таблица отсутствует.

Default TopAvto — временный режим совместимости, пока старые route INSERT не переведены на явный `req.tenant.tenantId`. Он не разрешает добавлять второй tenant в эксплуатацию. Все SELECT/UPDATE/DELETE и JOIN ещё требуют tenant-scoping; триггеры проверяют существование tenant, но не межтабличную согласованность. `app_settings` остаётся отдельной задачей после классификации ключей и секретов.


## 9. Дополнительная защита межтабличных связей

На feature branch `ensureTenantColumns` дополнительно строит защитные триггеры из метаданных SQLite foreign keys. При INSERT/UPDATE дочерней записи ссылка на tenant-owned родителя допускается только при совпадении `tenant_id`; ссылки на глобальных пользователей проверяются по наличию membership в том же tenant. Проверяются и составные внешние ключи. Read-only preflight теперь отдельно сообщает об отсутствующих relation-guard triggers.

Проверка SQL-поведения на SQLite in-memory подтвердила блокировку попыток связать бронирование TopAvto с автомобилем или пользователем другой организации. Полный JS test с better-sqlite3 пока не выполнен в локальной среде. Это дополнительный защитный слой, а не завершённая изоляция: все API SQL, файлы, фоновые задачи, webhooks и экспорты ещё должны быть tenant-scoped.


Дополнение к проверкам: для tenant-owned родительских таблиц установлен parent-side UPDATE trigger, который блокирует перенос родительской строки в другой tenant, если на неё уже ссылаются дочерние строки прежнего tenant. Для глобальной users применяется membership-проверка без tenant_id в users. Preflight проверяет полный ожидаемый набор relation guards, включая parent-side trigger.


## Tenant-scoped API progress

Основные API-контуры начали фильтровать и записывать `tenant_id`: каталог/доступность/автопарк, бронирования и документы, CRM, услуги/промокоды, календарь и часть операций автопарка. Для публичного каталога используется доверенный hostname resolver. Напоминания и снятие временных резервов обрабатывают tenant из самой записи. Добавлен статический regression test для ключевых маршрутов.

Не завершены операции выдачи/возврата и фото, инциденты, финансы/депозиты/штрафы/возвраты, полный файловый доступ, audit/export/backup, webhook и часть фоновых уведомлений. Также не классифицированы `app_settings`, глобальные баллы пользователей и уникальные ключи профильных документов. Наличие tenant_id и частичные фильтры не означают полной изоляции. До полного аудита и зелёного CI второй tenant запрещён.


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


### `app_settings` key classification (read-only audit)
- Audited every `app_settings` reference in `src/db.js` and `src/server.js`. Runtime request handlers do not read or write `app_settings`; its remaining keys are one-time platform migration markers (`topavto_fleet_v1`, `topavto_real_photos_v1`, `topavto_english_names_v1`, `currency_rub_migration_v1`, `tenant_loyalty_v1`) plus the legacy `require_approved_documents` value copied into TopAvto's `tenant_settings` during migration.
- `app_settings` is therefore classified as a platform migration ledger, not a tenant-owned settings store or secret vault. Do not expose it through tenant APIs or copy migration markers to new tenants. The live document-verification setting is tenant-local in `tenant_settings`.
