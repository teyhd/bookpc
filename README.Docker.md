# Запуск BookPC в Docker

Подготовьте MariaDB и SSO по [инструкции запуска](README.md#запуск-для-разработки). Скопируйте [`.env.example`](.env.example) в `.env` и укажите адрес MariaDB, доступный из контейнера. Обратный адрес SSO должен совпадать с адресом, по которому браузер открывает BookPC.

```sh
docker compose up --build
```

Откройте [localhost:81](http://localhost:81/). Compose сохраняет журналы приложения в томе `bookpc-logs`. База данных и SSO подключаются как внешние сервисы.
