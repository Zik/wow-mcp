<div align="center">

# ⚔️ WoW MCP

**Данные World of Warcraft Retail — прямо в ChatGPT, Codex и других MCP-клиентах.**

![Tools](https://img.shields.io/badge/MCP_tools-197-C9A44C)
![OAuth](https://img.shields.io/badge/OAuth-PKCE_%2B_refresh_tokens-5865F2)
![Docker](https://img.shields.io/badge/Docker-Compose-2496ED?logo=docker&logoColor=white)
[![CI](https://github.com/Zik/wow-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/Zik/wow-mcp/actions/workflows/ci.yml)

</div>

🐉 **Игровые данные:** маунты, питомцы, предметы, достижения, подземелья, рейды и аукционы.

🧙 **Персонажи и гильдии:** экипировка, коллекции, репутации, профессии, PvP и Mythic+.

🌍 **Все регионы:** US, EU, KR и TW; язык задаётся в запросе, например `region: eu`, `locale: ru_RU`.

🔐 **Авторизация:** OAuth с PKCE, автоматическим обновлением токенов и хранением сессий в PostgreSQL.

🐳 **Свой сервер:** Docker Compose, локальный порт и пример Nginx для HTTPS.

## 🚀 Запуск

Нужны Docker Compose и ключи приложения из [Blizzard Developer Portal](https://develop.battle.net/access/clients).

```bash
git clone https://github.com/Zik/wow-mcp.git
cd wow-mcp
cp .env.example .env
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
docker compose up -d --build
curl http://127.0.0.1:3000/health
```

MCP слушает `127.0.0.1:3000`; база доступна только внутри Docker. Сессии сохраняются в `data/postgres/`. Файл `.env`, ключи и данные базы исключены из Git и Docker-контекста.

Кэш ответов и служебный токен Blizzard используются повторно между запросами одного экземпляра сервера. Для отключения кэша задай `CACHE_TTL_SECONDS=0` или `CACHE_SIZE=0`.

## 🔌 Подключение

Настрой HTTPS перед MCP: используй [пример Nginx](deploy/nginx.conf.example), замени `wow-mcp.example.com` на свой домен и укажи пути к своему сертификату и ключу. Пример рассчитан на Nginx 1.25.1+ на том же хосте; выпуск и продление сертификата настраиваются отдельно.

В ChatGPT, Codex или другом MCP-клиенте укажи:

```text
URL:  https://wow-mcp.example.com/mcp
Auth: OAuth
```

Клиент регистрируется автоматически. На странице входа введи `MCP_AUTH_SECRET`. Ключи Blizzard остаются на сервере.

Для входа используется PKCE S256. Адрес возврата проверяется по регистрации: HTTPS для удалённых клиентов, HTTP — только для loopback-адресов локальных клиентов. Локальный клиент может выбрать свободный порт, сохранив остальной адрес.

Access token действует час. Refresh token обновляется при использовании; сессия истекает после 90 дней бездействия. Личный вход в аккаунт Battle.net не предусмотрен — сервер использует ключи приложения и доступные ему API.

## 🛠️ Разработка

Node.js 22+. Для запуска без Docker передай переменные окружения из `.env.example` через оболочку или `node --env-file=.env dist/index.js`. Без `DATABASE_URL` OAuth-состояние хранится в памяти.

```bash
npm ci
npm run lint
npm test
npm run build
```

Для интеграционных тестов нужен отдельный PostgreSQL 17 с БД `wow_mcp_test`. Передай `TEST_DATABASE_URL`, например `postgresql://postgres:test@127.0.0.1:5432/wow_mcp_test`, и запусти `npm test`. Тесты создают и удаляют собственную схему. Без тестовой БД эти сценарии пропускаются локально; в CI они обязательны.

---

Основано на [brunofin/wow-mcp](https://github.com/brunofin/wow-mcp). Автор оригинала — [Bruno Fin](https://github.com/brunofin); доработки форка — [Zik](https://github.com/Zik). World of Warcraft и Battle.net — продукты Blizzard Entertainment.
