<div align="center">

# ⚔️ WoW MCP

**English** | [Русский](README.ru.md)

**World of Warcraft Retail data — directly in ChatGPT, Codex, and other MCP clients.**

![Tools](https://img.shields.io/badge/MCP_tools-200-C9A44C)
![OAuth](https://img.shields.io/badge/OAuth-PKCE_%2B_refresh_tokens-5865F2)
![Docker](https://img.shields.io/badge/Docker-Compose-2496ED?logo=docker&logoColor=white)
[![CI](https://github.com/Zik/wow-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/Zik/wow-mcp/actions/workflows/ci.yml)

</div>

🐉 **Game data:** mounts, pets, items, achievements, dungeons, raids, and auctions.

🧙 **Characters and guilds:** equipment, collections, reputations, professions, PvP, and Mythic+.

🧩 **Composed queries:** character overviews, equipment comparisons, and entity searches with details.

🌍 **All regions:** US, EU, KR, and TW; set the language per request, for example `region: eu`, `locale: en_US`.

🔎 **Search:** filters as a plain object, pagination, and sorting; legacy `searchQuery` is supported.

🧭 **MCP clients:** read-only hints, structured results, and clear error codes.

🔐 **Authentication:** OAuth with PKCE, automatic token refresh, and PostgreSQL session storage.

🐳 **Self-hosting:** an HTTP MCP server for local use or remote hosting, with Docker Compose and an Nginx example for HTTPS. The transport is Streamable HTTP; stdio is not supported.

## 🚀 Quick start

### Common setup

Run these steps on the computer or server that will host MCP.

You need Docker Compose v2 and application credentials from the [Blizzard Developer Portal](https://develop.battle.net/access/clients). A ready-to-use Linux/amd64 image is published to [GHCR](https://github.com/Zik/wow-mcp/pkgs/container/wow-mcp) after CI passes.

```bash
mkdir wow-mcp && cd wow-mcp
curl -fsSLO https://raw.githubusercontent.com/Zik/wow-mcp/main/docker-compose.yml
curl -fsSL https://raw.githubusercontent.com/Zik/wow-mcp/main/.env.example -o .env
chmod 600 .env
```

Fill in four fields in `.env`:

| Field | Value |
| --- | --- |
| `BNET_CLIENT_ID` | Your Blizzard application's Client ID |
| `BNET_CLIENT_SECRET` | Your Blizzard application's Client Secret |
| `MCP_AUTH_SECRET` | A random password for signing in to MCP |
| `POSTGRES_PASSWORD` | A separate random PostgreSQL password in hexadecimal format |

Generate a fresh value for each password with `openssl rand -hex 32`.

```bash
docker compose pull
docker compose up -d --wait --wait-timeout 120
curl http://127.0.0.1:3000/health
```

MCP listens on `127.0.0.1:3000`; the database is only accessible inside Docker. Sessions persist in `data/postgres/`. The `.env` file, credentials, and database files are excluded from Git and the Docker build context.

The response cache and Blizzard application token are reused across requests within one server instance. Set `CACHE_TTL_SECONDS=0` or `CACHE_SIZE=0` to disable caching.

### Local use

Complete the common setup on your computer, then connect a local MCP client that supports Streamable HTTP to:

```text
URL:  http://127.0.0.1:3000/mcp
Auth: OAuth
```

HTTPS is not needed for this loopback connection. The client must run on the same computer and support OAuth for local HTTP servers. Cloud-hosted clients such as ChatGPT cannot reach your computer's `127.0.0.1`; use a publicly reachable HTTPS endpoint as described below.

### Remote hosting

Complete the common setup on your server. Point your domain's DNS record to that server and set up HTTPS with the [Nginx example](deploy/nginx.conf.example). Replace `wow-mcp.example.com` with your domain and set the paths to your certificate and key. The example targets Nginx 1.25.1+ on the same host; configure certificate issuance and renewal separately. Allow external HTTPS access on port 443; keep the MCP port bound to loopback.

Connect ChatGPT, Codex, or another compatible MCP client to:

```text
URL:  https://wow-mcp.example.com/mcp
Auth: OAuth
```

For cloud-hosted clients, this HTTPS endpoint must be publicly reachable.

## 🔄 Updating

In the directory containing your Compose file and `.env`:

```bash
docker compose pull mcp
docker compose up -d --no-deps --wait --wait-timeout 120 mcp
```

Only MCP is updated; PostgreSQL data and `.env` are preserved. The `latest` tag points to the most recently published image from `main`. To pin a version or roll back, set `MCP_IMAGE=ghcr.io/zik/wow-mcp:sha-<full-commit-SHA>` in `.env` and run the same commands.

## 🔌 Connecting

Use the local or remote URL from the quick start and select OAuth in your MCP client.

The client registers automatically. Enter `MCP_AUTH_SECRET` on the sign-in page. Blizzard credentials stay on the server.

Sign-in uses PKCE S256. Redirect URIs are validated against the client's registration: HTTPS for remote clients, HTTP only for local clients' loopback addresses. A local client may choose an available port while keeping the rest of the URI unchanged.

Access tokens last one hour. Refresh tokens rotate on use; sessions expire after 90 days of inactivity. Personal Battle.net account sign-in is not implemented — the server uses application credentials and the APIs available to them.

## 🔎 Search and responses

Search tools such as `wow_mount_search` accept:

```json
{
  "region": "eu",
  "locale": "en_US",
  "filters": { "name.en_US": "Invincible" },
  "page": 1,
  "pageSize": 20,
  "orderBy": "id"
}
```

Available filters depend on the Blizzard API endpoint. `pageSize` ranges from 1 to 1000. When combined, precedence is: `searchQuery` → `filters` → explicit `page`, `pageSize`, and `orderBy`. Set region and locale as separate arguments.

Successful responses preserve the JSON text and also expose the data in `structuredContent.data`. Errors handled by a tool return `isError: true` and `structuredContent.error` with a code, explanation, and `retryable` flag. A retry delay is included only when Blizzard provides a valid `Retry-After` header. Schema validation errors raised before a tool runs use the MCP SDK's standard format.

## 🧩 Composed tools

| Tool | Capabilities |
| --- | --- |
| `wow_character_overview` | Profile, original combat statistics, and achievement totals — up to three Blizzard requests. |
| `wow_character_compareEquipment` | Compare two characters by slot code, including different realms and regions. Item-level delta is right minus left; it is not a DPS estimate. |
| `wow_entity_lookup` | Search for an item, mount, or creature by name and fetch details for up to five matches; `limit` defaults to 3. |

Unavailable data and ambiguous slots are marked explicitly. Composed results may be partial; if equipment retrieval or detail loading fails entirely, the tool returns an MCP error with safe failure explanations. Search does not choose an intended match for the user or guarantee complete Blizzard results.

## 🛠️ Development

Node.js 22+. Clone the repository to work on the source. To run without Docker, supply the environment variables from `.env.example` through your shell or use `node --env-file=.env dist/index.js`. Without `DATABASE_URL`, OAuth state is stored in memory.

```bash
npm ci
npm run lint
npm test
npm run build
```

Integration tests require a separate PostgreSQL 17 instance with a `wow_mcp_test` database. Set `TEST_DATABASE_URL`, for example `postgresql://postgres:test@127.0.0.1:5432/wow_mcp_test`, and run `npm test`. Tests create and drop their own schema. Without a test database, these scenarios are skipped locally; they are required in CI.

---

Based on [brunofin/wow-mcp](https://github.com/brunofin/wow-mcp). Original author: [Bruno Fin](https://github.com/brunofin); fork improvements by [Zik](https://github.com/Zik). World of Warcraft and Battle.net are Blizzard Entertainment products.
