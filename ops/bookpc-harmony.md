# BookPC API для «Гармонии»

## Подготовка

Проверить, что у каждого зарегистрированного номера компьютера одна строка в `hosts`, максимум одна открытая аренда в `story` и отсутствуют открытые аренды без строки реестра. Сохранить проверенную резервную копию BookPC. Применить `bookpc-harmony.sql` к рабочей БД BookPC. Дубли открытых аренд нужно разобрать до установки уникального индекса.

Рабочей учётке BookPC нужны существующие права на `hosts` и `story` и права `SELECT, INSERT, UPDATE` на `bookpc_harmony_operations`. Уникальный индекс защищает от параллельной выдачи и при записи со старых настольных клиентов.

Подать в процесс BookPC три значения через защищённое окружение. `HARMONY_WRITE_SECRET` содержит от 32 до 256 печатных ASCII-символов, `HARMONY_OWNER_ID` — числовой ID владельца, `HARMONY_CLIENT_ID` — точный ID OAuth-клиента Dot. Виртуальный хост BookPC должен отклонять внешний доступ к `/internal/integrations/harmony/`. Шлюз интеграции обращается к BookPC по локальному адресу.

## Контракт

- `POST /internal/integrations/harmony/bookpc/rent` принимает `computer_id` и `room`.
- `POST /internal/integrations/harmony/bookpc/return` принимает `computer_id`, точный `rental_id` и необязательный `comment`.
- `GET /internal/integrations/harmony/bookpc/operations/:requestId` возвращает сохранённую квитанцию.
- `GET /internal/integrations/harmony/bookpc/rentals/:rentalId` возвращает текущее состояние аренды владельца.

Подпись `X-Harmony-Signature` — hex HMAC-SHA256 над строкой из семи полей, разделённых LF. Поля идут в порядке `X-Harmony-Timestamp` в Unix-секундах, `X-Harmony-Request-Id`, метод HTTP, исходный путь с query string, hex SHA256 точного тела запроса, `X-Harmony-Actor` со значением `oauth:<clientId>`, `X-Harmony-User-Id`. Для GET хешируется пустое тело. Время допускает отклонение до 60 секунд.

Для проверки неопределённого ответа запросить квитанцию по исходному ключу и затем перечитать аренду. Повтор с прежним ключом и телом вернёт ту же квитанцию. При переиспользовании ключа для другой операции или тела сервер ответит `409`.

## Постоянные закрепления в MainPortal

Перед выпуском из каталога BookPC запустите `node ops/bookpc-assignments.mjs preview`. Источник — резервная копия `/etc/platonportal/bookpc-assignments.json` в формате «номер → имя». Сверьте число записей. Режим `apply` создаёт и заполняет промежуточную таблицу на подключении BookPC и после сверки переименовывает её в `bookpc_assignments`. Если рабочая таблица уже существует, скрипт только сверяет её с копией. Режим `verify` требует точного совпадения. Оба режима останавливаются при расхождении. При сбое до переименования проверьте содержимое `bookpc_assignments_staging` и сохраните её под отдельным именем перед повтором.

Для переноса нужны права на создание и переименование таблиц. Приложению нужны SELECT, INSERT, UPDATE и DELETE на `bookpc_assignments`. Сначала выпустите BookPC, затем MainPortal. До первых правок откатите код в обратном порядке, оставив обе копии данных. Если закрепления уже менялись, сначала сохраните актуальные данные и согласуйте их с форматом предыдущей версии.

Защищённый GET `/internal/integrations/harmony/bookpc-portal` с заголовком `X-Portal-Assignments: 1` возвращает `assignments` и `canManageAssignments`. Только администратор портала с доступом BookPC получает сведения помимо номера. POST на тот же путь с суффиксом `/assignment` требует заголовок `X-Portal-Request-Id` с UUID и поля `computer_id`, `version`, `assignment`. Для создания передайте `version: null`, для правки или снятия — версию из GET. Поле `assignment` содержит `label` и необязательные `room`, `showInImportant`. Для снятия передайте `assignment: null`. При конфликте версии или потере ответа перечитайте GET.

## Изолированная проверка

Создать пустую схему `bookpc_harmony_test` на MariaDB. Применить `bookpc-harmony-test-fixture.sql`, затем `bookpc-harmony.sql`. Тестовый набор содержит синтетические компьютеры 900001 и 900002. Сервисный тест слушает loopback на случайном порту и использует те же HTTP-маршруты и записи в MariaDB, что и рабочий код. Указать `BOOKPC_TEST_DB_PORT`, `BOOKPC_TEST_DB_USER`, `BOOKPC_TEST_DB_PASSWORD`. При подключении к существующей MariaDB указать `BOOKPC_TEST_DB_HOST` и путь к доверенному CA в `BOOKPC_TEST_DB_CA`. Учётке тестов дать права только на тестовую схему. Запустить:

```sh
node --test test/harmony-bookpc.test.js
```

Для теста закреплений на loopback создайте отдельную пустую схему `bookpc_assignments_test`, примените те же два SQL-файла и запустите `node --test test/portal-bookpc.test.js`. Тест создаёт и удаляет свою таблицу закреплений в этой схеме.

Для проверки шлюза можно отдельно подключить `createHarmonyBookpcRouter` к Express на `127.0.0.1:33327` под `harmonyBookpcPath`. Передать `service: createBookpcRentalService(pool)`, `secret`, `ownerId`, `clientId`. Пул должен указывать только на изолированную БД, а настройки HMAC должны соответствовать тестовому шлюзу. Этот стенд поднимает только маршруты интеграции.
