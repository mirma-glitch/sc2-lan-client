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

A socket connected to a room can send `{"type":"request_turn_credentials"}` and gets `turn_credentials` or `turn_unavailable` back. There is no HTTP endpoint. The desktop client asks only when no direct connection works.

Off until both secrets exist (create a TURN key in the Cloudflare dashboard under Realtime):
```powershell
npx wrangler secret put TURN_KEY_ID
npx wrangler secret put TURN_KEY_API_TOKEN
```

**Kill switch:** enter `true` at the prompt. Credentials already given out stay valid for up to 1 hour.
```powershell
npx wrangler secret put TURN_DISABLED
```

A request is granted only if two or more members are connected to the room from different public IPs (an IPv6 /64 counts as one). Limits:

| Scope | Limit | Reason in `turn_unavailable` |
| :--- | :--- | :--- |
| Members on different IPs | at least 2 | `not_enough_peers` |
| Peer | 2 in 10 minutes | `rate_limited` |
| Room | 10 an hour | `rate_limited` |
| Public IP, all rooms | 10 an hour | `ip_limit` |
| Whole account | 200 a day, from 00:00 UTC | `daily_limit` |

A `daily_limit` refusal does not count against the peer or room limit. The room repeats it for up to a minute, never past 00:00 UTC, before it asks the directory again.

The last two are counted in `LobbyDirectoryDO`, which keeps a requester's IP for about an hour. If it does not answer, no credentials are given. These limits cap the number of credentials, not the traffic: TURN traffic above Cloudflare's free allowance is billed, so keep an eye on the dashboard.
