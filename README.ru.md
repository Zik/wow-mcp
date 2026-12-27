<div align="center">

# ⚔️ WoW MCP

[English](README.md) | **Русский**

**Данные World of Warcraft Retail — прямо в ChatGPT, Codex и других MCP-клиентах.**

![Tools](https://img.shields.io/badge/MCP_tools-200-C9A44C)
![OAuth](https://img.shields.io/badge/OAuth-PKCE_%2B_refresh_tokens-5865F2)
![Docker](https://img.shields.io/badge/Docker-Compose-2496ED?logo=docker&logoColor=white)
[![CI](https://github.com/Zik/wow-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/Zik/wow-mcp/actions/workflows/ci.yml)

</div>

🐉 **Игровые данные:** маунты, питомцы, предметы, достижения, подземелья, рейды и аукционы.

🧙 **Персонажи и гильдии:** экипировка, коллекции, репутации, профессии, PvP и Mythic+.

🧩 **Составные запросы:** сводка персонажа, сравнение экипировки и поиск сущностей с подробностями.

🌍 **Все регионы:** US, EU, KR и TW; язык задаётся в запросе, например `region: eu`, `locale: ru_RU`.

🔎 **Поиск:** фильтры обычным объектом, страницы и сортировка; прежний `searchQuery` поддерживается.

🧭 **MCP-клиенты:** подсказки «только чтение», структурированные результаты и понятные коды ошибок.

🔐 **Авторизация:** OAuth с PKCE, автоматическим обновлением токенов и хранением сессий в PostgreSQL.

🐳 **Свой сервер:** HTTP MCP для локального использования и удалённого размещения, с Docker Compose и примером Nginx для HTTPS. Транспорт — Streamable HTTP; stdio не поддерживается.

## 🚀 Запуск

### Общая подготовка

Выполни эти шаги на компьютере или сервере, где будет работать MCP.

Нужны Docker Compose v2 и ключи приложения из [Blizzard Developer Portal](https://develop.battle.net/access/clients). Готовый образ для Linux/amd64 публикуется в [GHCR](https://github.com/Zik/wow-mcp/pkgs/container/wow-mcp) после успешного CI.

```bash
mkdir wow-mcp && cd wow-mcp
curl -fsSLO https://raw.githubusercontent.com/Zik/wow-mcp/main/docker-compose.yml
curl -fsSL https://raw.githubusercontent.com/Zik/wow-mcp/main/.env.example -o .env
chmod 600 .env
```

Заполни четыре поля в `.env`:

| Поле | Что указать |
| --- | --- |
| `BNET_CLIENT_ID` | Client ID приложения Blizzard |
| `BNET_CLIENT_SECRET` | Client Secret приложения Blizzard |
| `MCP_AUTH_SECRET` | Случайный пароль для входа в MCP |
| `POSTGRES_PASSWORD` | Отдельный случайный пароль PostgreSQL в hex-формате |

Для каждого пароля можно получить новое значение командой `openssl rand -hex 32`.

```bash
docker compose pull
docker compose up -d --wait --wait-timeout 120
curl http://127.0.0.1:3000/health
```

MCP слушает `127.0.0.1:3000`; база доступна только внутри Docker. Сессии сохраняются в `data/postgres/`. Файл `.env`, ключи и данные базы исключены из Git и Docker-контекста.

Кэш ответов и служебный токен Blizzard используются повторно между запросами одного экземпляра сервера. Для отключения кэша задай `CACHE_TTL_SECONDS=0` или `CACHE_SIZE=0`.

### Локальный запуск

Выполни общую подготовку на своём компьютере и подключи локальный MCP-клиент с поддержкой Streamable HTTP:

```text
URL:  http://127.0.0.1:3000/mcp
Auth: OAuth
```

Для такого loopback-подключения HTTPS не нужен. Клиент должен работать на том же компьютере и поддерживать OAuth для локальных HTTP-серверов. Облачные клиенты, например ChatGPT, не видят `127.0.0.1` твоего компьютера — для них нужен публичный HTTPS-адрес, как в следующем варианте.

### Удалённый запуск

Выполни общую подготовку на сервере. Направь DNS-запись своего домена на этот сервер и настрой HTTPS по [примеру Nginx](deploy/nginx.conf.example). Замени `wow-mcp.example.com` на свой домен и укажи пути к своему сертификату и ключу. Пример рассчитан на Nginx 1.25.1+ на том же хосте; выпуск и продление сертификата настраиваются отдельно. Разреши внешние HTTPS-подключения на порту 443; порт MCP оставь привязанным к loopback-адресу.

В ChatGPT, Codex или другом совместимом MCP-клиенте укажи:

```text
URL:  https://wow-mcp.example.com/mcp
Auth: OAuth
```

Для облачных клиентов этот HTTPS-адрес должен быть доступен из интернета.

## 🔄 Обновление

В каталоге с Compose-файлом и `.env`:

```bash
docker compose pull mcp
docker compose up -d --no-deps --wait --wait-timeout 120 mcp
```

Обновляется только MCP; данные PostgreSQL и `.env` сохраняются. Тег `latest` указывает на последний опубликованный образ из `main`. Для закрепления версии или отката укажи в `.env` значение `MCP_IMAGE=ghcr.io/zik/wow-mcp:sha-<полный SHA коммита>` и выполни те же команды.

## 🔌 Подключение

Используй локальный или удалённый адрес из быстрого старта и выбери OAuth в MCP-клиенте.

Клиент регистрируется автоматически. На странице входа введи `MCP_AUTH_SECRET`. Ключи Blizzard остаются на сервере.

Для входа используется PKCE S256. Адрес возврата проверяется по регистрации: HTTPS для удалённых клиентов, HTTP — только для loopback-адресов локальных клиентов. Локальный клиент может выбрать свободный порт, сохранив остальной адрес.

Access token действует час. Refresh token обновляется при использовании; сессия истекает после 90 дней бездействия. Личный вход в аккаунт Battle.net не предусмотрен — сервер использует ключи приложения и доступные ему API.

## 🔎 Поиск и ответы

В поисковых инструментах, например `wow_mount_search`, можно передать:

```json
{
  "region": "eu",
  "locale": "ru_RU",
  "filters": { "name.ru_RU": "Непобедимый" },
  "page": 1,
  "pageSize": 20,
  "orderBy": "id"
}
```

Фильтры зависят от выбранного Blizzard API. `pageSize` — от 1 до 1000. При совместном использовании приоритет такой: `searchQuery` → `filters` → явные `page`, `pageSize`, `orderBy`. Регион и язык задаются отдельными аргументами.

Успешный ответ сохраняет JSON-текст и дублирует данные в `structuredContent.data`. Ошибки, обработанные инструментом, возвращают `isError: true` и `structuredContent.error` с кодом, объяснением и признаком `retryable`. Время ожидания повтора указывается только при корректном `Retry-After` от Blizzard. Ошибки проверки схемы до вызова инструмента формирует MCP SDK в своём стандартном формате.

## 🧩 Составные инструменты

| Инструмент | Возможности |
| --- | --- |
| `wow_character_overview` | Профиль, исходные боевые характеристики и итоги достижений — до трёх запросов Blizzard. |
| `wow_character_compareEquipment` | Сравнение двух персонажей по кодам слотов, включая разные миры и регионы. Разница item level — справа минус слева; это не оценка DPS. |
| `wow_entity_lookup` | Поиск предмета, маунта или существа по имени с подробностями максимум пяти совпадений; `limit` по умолчанию — 3. |

Недоступные данные и неоднозначные слоты отмечаются отдельно. Составной результат может быть частичным; при полном сбое сравнения или получения подробностей возвращается MCP-ошибка с безопасными причинами. Поиск не выбирает нужный объект за пользователя и не обещает полноту выдачи Blizzard.

## 🛠️ Разработка

Node.js 22+. Клонируй репозиторий для работы с исходниками. Для запуска без Docker передай переменные окружения из `.env.example` через оболочку или `node --env-file=.env dist/index.js`. Без `DATABASE_URL` OAuth-состояние хранится в памяти.

```bash
npm ci
npm run lint
npm test
npm run build
```

Для интеграционных тестов нужен отдельный PostgreSQL 17 с БД `wow_mcp_test`. Передай `TEST_DATABASE_URL`, например `postgresql://postgres:test@127.0.0.1:5432/wow_mcp_test`, и запусти `npm test`. Тесты создают и удаляют собственную схему. Без тестовой БД эти сценарии пропускаются локально; в CI они обязательны.

---

Основано на [brunofin/wow-mcp](https://github.com/brunofin/wow-mcp). Автор оригинала — [Bruno Fin](https://github.com/brunofin); доработки форка — [Zik](https://github.com/Zik). World of Warcraft и Battle.net — продукты Blizzard Entertainment.
