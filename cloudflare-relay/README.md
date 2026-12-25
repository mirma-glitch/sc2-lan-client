# SC2 LAN Relay — Cloudflare Worker (Free Tier)

Self-hosted Global Lobby Browser + Zero-Port-Forward NAT Signaling for **SC2 LAN Client**.

- **100% Cloudflare Workers Free Plan compatible** — uses **SQLite-backed Durable Objects** (`new_sqlite_classes`) + **WebSocket Hibernation API** (idle connected Lobby Browsers do not burn GB-s duration).
- **Zero external runtime dependencies** — end users never install Wrangler or `npm`. Only the developer runs `npx wrangler deploy` once.

## Quick Deploy (3 Steps)

1. Sign in to your free Cloudflare account:
   ```powershell
   cd cloudflare-relay
   npx wrangler login
   ```
2. Deploy the Worker:
   ```powershell
   npx wrangler deploy
   ```
   Wrangler prints your live URL, e.g.:
   `https://sc2-lan-relay.<your-subdomain>.workers.dev`
3. Verify health:
   ```powershell
   curl https://sc2-lan-relay.<your-subdomain>.workers.dev/health
   # {"ok":true,"service":"sc2-lan-relay","version":1}
   ```
4. Wire it into the desktop client:
   - Paste the URL into **Settings → Global Relay URL** and click **Test Connection**, OR
   - Set `DEFAULT_CLOUDFLARE_RELAY_URL` in `src/store/config.js` so every user connects out of the box.

## Endpoints

| Endpoint | Purpose |
| :--- | :--- |
| `GET /health` | Health check (`{ ok: true, service: "sc2-lan-relay", version: 1 }`) |
| `GET /api/lobbies` | List active non-expired lobbies |
| `POST /api/lobbies` | Create or refresh a lobby (returns `hostToken` on creation; required on refresh) |
| `DELETE /api/lobbies/:lobbyId` | Remove a lobby (`Authorization: Bearer <hostToken>` required) |
| `GET /ws/directory` | Live WebSocket push (`snapshot`, `lobby_upsert`, `lobby_removed`) |
| `GET /ws/room/:roomId?role=host\|peer&peerId=...` | Instant NAT signaling WebSocket for `RelayLobbyHost` ↔ `RelayLobbyClient` |

The Worker stores and forwards no files.

## TURN credentials (optional, off by default)

A socket connected to a room can send `{"type":"request_turn_credentials"}` and gets `turn_credentials` or `turn_unavailable` back. There is no HTTP endpoint. The desktop client does not use this yet.

Off until both secrets exist (create a TURN key in the Cloudflare dashboard under Realtime):
```powershell
npx wrangler secret put TURN_KEY_ID
npx wrangler secret put TURN_KEY_API_TOKEN
```

**Kill switch:** enter `true` at the prompt. Credentials already given out stay valid for up to 1 hour.
```powershell
npx wrangler secret put TURN_DISABLED
```

Limits: 2 requests per peer in 10 minutes and 10 per room in an hour. **They do not cap the whole account:** anyone can open new rooms, and each room has its own limit. TURN traffic above Cloudflare's free allowance is billed, so add an account-wide limit before turning this on.
