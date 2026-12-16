# polymarket_mempool_feed

> ⚠️ **Notice, 2026-12-16: the early signal is currently gone.** Since
> 2026-12-14 Polymarket's trade transactions are no longer seen pending on
> the public Polygon network. In a five-minute sample this feed decoded 464
> trade transactions; none was still pending when first heard (406 were
> already mined, 58 came from a sender we could not judge). The decoder works,
> but the feed sends nothing for trades, because it refuses transactions that
> are already mined. Likely cause, not proven: operators now submit privately
> to block producers. Redemptions, merges, splits, deposits and the orderbook
> relay are unaffected. If you need every fill, read the exchange's
> `OrderFilled` logs from confirmed blocks.

Built to show a Polymarket trade **before it is mined**.

A complete trade feed, not only a decoder: it runs the listeners on the
Polygon peer-to-peer network, picks out the transactions that settle
Polymarket trades, decodes them, checks them, and streams them to your
program over a local WebSocket. Plain Node.js, **no npm packages**.

```
Polygon p2p network
      │  every pending transaction (~7,000 a minute)
      ▼
polycli p2p sensor  ×3        ← Polygon's own listener, holds no chain data
      │  transactions sent to a Polymarket exchange
      ▼
decoder  →  freshness check  →  forged-trade check
      │
      ▼
ws://127.0.0.1:18900/ws       ← your program subscribes by wallet
```

It also includes an orderbook relay (`ws://127.0.0.1:18901/ws`) that re-serves
Polymarket's public book stream in a simpler frame format.

The WebSocket speaks the same wire format as the PolyNode trade stream, so a
program written for that service can usually switch by changing its URL.

> **Status:** this runs in production for one copy-trading system. It is
> young code. Read [Limits](#limits) before you trust it with money.

---

## Contents

1. [What you get](#what-you-get)
2. [Infrastructure](#infrastructure)
3. [Setup](#setup)
4. [Using the feed](#using-the-feed)
5. [Settings](#settings)
6. [Running it for real](#running-it-for-real)
7. [Health checks](#health-checks)
8. [How it stays correct](#how-it-stays-correct)
9. [Limits](#limits)
10. [Files](#files)

---

## What you get

| Frame | When | Source |
|---|---|---|
| `settlement` (status `pending`) | A trade is broadcast, before its block | mempool |
| `event` (one per order in the trade) | Same moment, one row per maker and taker | mempool |
| `redemption`, `position_merge`, `position_split`, `positions_converted` | After the block | chain logs |
| `deposit` | pUSD minted into a watched wallet | chain logs |
| `book_snapshot`, `price_change` (relay, port 18901) | Live | Polymarket book stream |

Decoded exchanges: CTF Exchange, NegRisk CTF Exchange, and ExchangeV3
(Protocol V2 markets). Since 2026-12-14 operators send trades as a **batch**
to ExchangeV3 instead of calling an exchange directly; both forms are decoded
(observed on chain, not documented by Polymarket). Each trade carries wallet, side, price, shares, token
id, order hash, and the market's slug, title and outcome names.

---

## Infrastructure

**One small Linux server is enough.** There is no chain data to store: the
listeners join the network as peers and keep nothing.

### Recommended server

| | Minimum | Recommended |
|---|---|---|
| CPU | 2 cores | 4 cores |
| Memory | 4 GB | 8 GB |
| Disk | 10 GB SSD | 20 GB SSD |
| OS | Linux x86_64 | Ubuntu 22.04 or 24.04 |
| Node.js | 18 | 22 |
| Network | Stable, unmetered outbound | Same |

What we measured on our own server, three listeners, over five days:

| Process | Memory | CPU (of one core) |
|---|---|---|
| Each listener (`polycli`) | 0.8–0.95 GB | about 25 % |
| Trade feed (`feed.js`) | about 0.65 GB | about 5 % |
| Orderbook relay (`obrelay.js`) | about 0.1 GB | under 1 % |
| **Total** | **about 3.5 GB** | **about one core** |

Disk: the market cache (`run/meta.ndjson`) reached 445 MB in two weeks and
keeps growing slowly. Logs are small.

### How many listeners

- **One** works, and is fine for trying it out.
- **Three** is what we run. Each listener has different peers, so three hear
  a transaction sooner and miss fewer.
- More than three did not remove the last misses for us (see [Limits](#limits)).

### Network

- **Outbound only.** The listeners dial out to Polygon peers and need no
  inbound port. Do not open one.
- **The feed listens on `127.0.0.1` only.** Run your program on the same
  server. That is the simplest and safest layout.
- **Program on another server?** Join the two with a private network (for
  example WireGuard), then set `FEED_EXTRA_HOSTS` to the feed server's private
  address and `FEED_ALLOW_FROM` to your program's private address. The feed
  refuses `0.0.0.0` and refuses any source address not on the list.
- **Never put the feed on a public address.** It has no login.

### Chain access (RPC)

The feed makes a few small chain reads: it follows new blocks, and checks who
may operate each exchange. It does **not** need its own Polygon node.

- **Default:** two free public endpoints, asked together, first answer wins.
- **Recommended for real use:** put one paid endpoint first in
  `FEED_RPC_URLS` and keep a free one as the second. Free endpoints throttle
  during bursts, and a failed read makes the feed drop that trade rather than
  risk sending a stale one.

### Clock

**Keep the server's clock synced** (`chrony` or `systemd-timesyncd`). The feed
trusts a block only when its timestamp is under 12 seconds old. A drifting
clock makes it fall back to slower per-trade reads.

### Where to host

Anywhere with a good connection. We have only run it in one location, so we
have no measurement of how much location changes the timing.

---

## Setup

About ten minutes on a fresh server.

### 1. Install Node.js and Go

```bash
node -v    # need 18 or newer
```

```bash
go version # needed once, to build the listener
```

### 2. Get this repository

```bash
git clone https://github.com/0xkenobit/polymarket_mempool_feed.git
```

```bash
cd polymarket_mempool_feed
```

There is nothing to `npm install`.

### 3. Build the listener (`polycli`)

The listener is Polygon's own tool,
[`0xPolygon/polygon-cli`](https://github.com/0xPolygon/polygon-cli). We built
ours from commit `57dff48`.

```bash
git clone https://github.com/0xPolygon/polygon-cli.git /tmp/polygon-cli
```

```bash
cd /tmp/polygon-cli && make build
```

Copy the binary into this repository as `bin/polycli` (the build puts it under
`out/`; check that project's README if the path has moved):

```bash
mkdir -p bin && cp /tmp/polygon-cli/out/polycli bin/polycli && bin/polycli version
```

### 4. Run the test

```bash
npm test
```

Expected: both test files report that all checks passed.

### 5. Start the feed

```bash
bash scripts/feedctl.sh start
```

Give it about a minute to find peers, then:

```bash
bash scripts/feedctl.sh status
```

You should see one `feed.js` process, three `polycli` processes, and a line of
JSON where `decoded` is rising.

### 6. Watch a wallet

```bash
node examples/client.js 0xWALLET_YOU_WANT_TO_WATCH
```

Use the wallet's **Polymarket proxy address** (the one shown on its profile).
Each pending trade prints one line.

### 7. Optional: the orderbook relay

```bash
bash scripts/obctl.sh start
```

---

## Using the feed

Connect to `ws://127.0.0.1:18900/ws?key=anything`. The `key` is not checked;
it only labels your connection in `/stats`.

**Subscribe** (send one message per channel):

```json
{"action":"subscribe","type":"settlements","filters":{"wallets":["0x…"],"status":"all"}}
```

```json
{"action":"subscribe","type":"fills","filters":{"wallets":["0x…"]}}
```

```json
{"action":"subscribe","type":"wallets","filters":{"wallets":["0x…"],"status":"all"}}
```

```json
{"action":"subscribe","type":"deposits","filters":{"wallets":["0x…"]}}
```

| Channel | You receive |
|---|---|
| `settlements` | One `settlement` frame per transaction, every order in `data.trades[]`, taker last |
| `fills` | One `event` frame per order in the transaction |
| `wallets` | Redemptions, merges, splits, conversions (confirmed) and deposits |
| `deposits` | Deposits only |

**Keep alive:** send `{"action":"ping"}` every 10 seconds; the reply is
`{"type":"pong"}`.

**Reconnecting:** add `"since": <unix ms>` to the filters and the feed replays
what you missed from its 15-minute buffer.

**A `settlement` frame, shortened:**

```json
{
  "type": "settlement",
  "timestamp": 1796892864546,
  "data": {
    "status": "pending",
    "tx_hash": "0x…",
    "taker_wallet": "0x…", "taker_side": "BUY", "taker_price": 0.38, "taker_size": 8.05,
    "condition_id": "0x…", "market_slug": "…", "market_title": "…",
    "outcomes": ["Over", "Under"], "token_ids": ["…", "…"], "neg_risk": false,
    "trades": [
      {"maker": "0x…", "side": "SELL", "price": 0.38, "size": 8.05,
       "outcome": "Over", "token_id": "…", "order_hash": "0x…", "exchange_version": 2}
    ]
  }
}
```

Three things to get right in your program:

1. **Dedupe on `tx_hash`.** The same trade arrives on `settlements` and on
   `fills` if you subscribe to both.
2. **Pending is not final.** A pending transaction can still fail or be
   replaced. The feed does not send a "confirmed" frame for trades; confirm
   against the chain or Polymarket's API if you need certainty.
3. **Outcome names are free text.** Match by `token_id`, never by the words
   "Yes" or "No".

**Orderbook relay** (`ws://127.0.0.1:18901/ws`): send
`{"action":"subscribe","markets":["<token id>", …]}` and read `book_snapshot`
and `price_change` frames.

---

## Settings

All settings are environment variables. The defaults work on one server.

| Variable | Default | Meaning |
|---|---|---|
| `FEED_PORT` | `18900` | Trade feed port |
| `FEED_SENSORS` | `1` (`3` via `feedctl.sh`) | Number of listeners |
| `FEED_DIR` | current directory (`run/` via `feedctl.sh`) | Where listeners and the market cache keep their files |
| `POLYCLI` | `$FEED_DIR/../polycli` (`bin/polycli` via `feedctl.sh`) | Path to the listener binary |
| `FEED_RPC_URLS` | two free public endpoints | Comma-separated Polygon RPC URLs, best first |
| `FEED_EXTRA_HOSTS` | empty | Extra private addresses to listen on |
| `FEED_ALLOW_FROM` | `127.0.0.1` | Source addresses allowed on the extra addresses |
| `FEED_PORT_BASE` | `30321` | First port the listeners use locally |
| `FEED_META_WAIT_MS` | `2000` | Longest a trade waits for its market's details |
| `FEED_OPERATOR_CACHE_MS` | `3600000` | How long an operator check stays valid |
| `FEED_OPERATOR_WARM_MS` | `500` | Gap between background operator checks |
| `GAMMA_HOST` | `gamma-api.polymarket.com` | Market details source |
| `OB_PORT` | `18901` | Orderbook relay port |
| `OB_UPSTREAM` | Polymarket's market stream | Relay's source |

---

## Running it for real

Pick **one** of these.

**A. Cron watchdog** (what we use). Starts the feed and relay if they are not
running; never restarts a running one. Add to the user's crontab:

```
* * * * * bash /path/to/polymarket_mempool_feed/scripts/watchdog.sh
```

**B. systemd.** Copy [`deploy/polymarket-feed.service`](deploy/polymarket-feed.service),
fix the user and paths, then enable it.

Either way:

- Run it as an **ordinary user**, not root. It holds no keys.
- Stop it with `bash scripts/feedctl.sh stop`. Avoid `pkill -f` typed over
  SSH: the pattern can match your own SSH command.
- **After a Polygon hard fork, rebuild `polycli`.** A listener that speaks an
  old protocol version stops hearing transactions.

---

## Health checks

```bash
curl -s localhost:18900/stats
```

| Field | Healthy |
|---|---|
| `decoded` | Rising |
| `threw` | `0` (a decode that failed) |
| `verifyFailed` | `0` or near it (trades dropped because a chain read failed) |
| `nonces.lastTickAt` | Within the last few seconds |
| `nonces.headAgeMs` | A few thousand at most |
| `sensors.*.restarts` | Not climbing |
| `clients` | Lists your connection and its subscriptions |

A cheap alert: page yourself when `nonces.lastTickAt` is more than a minute
old, or when `decoded` has not moved for a minute.

---

## How it stays correct

The mempool is hostile and noisy. Three guards sit between a decoded
transaction and your program.

- **Old transactions are refused.** Peers re-gossip transactions mined days
  earlier. The feed follows the chain's blocks and knows each exchange
  sender's confirmed transaction count; anything below it is dropped.
- **Forged trades are refused.** Anyone can broadcast a call to the exchange
  with invented orders. It would revert on chain, but it would look real while
  pending. The feed only passes transactions from addresses the exchange
  itself reports as operators.
- **A failed check drops the trade.** When the chain cannot be read, the feed
  sends nothing. A missed trade is a smaller mistake than a false one.

---

## Limits

- **Since 2026-12-14 no trade has been seen pending** (see the notice at the top).
- **Not every trade crosses the public mempool.** With three listeners we
  still saw a rare trade arrive only in its block. Treat the feed as fast, not
  complete, and reconcile against Polymarket's API.
- **Combo (parlay) bets are not decoded.**
- **A batch can carry several trades, and each has its own gas allowance.**
  We have not checked whether one trade in a batch can fail while the batch
  still succeeds. If it can, a mined batch may contain a trade that did not
  settle.
- **Trades are pending only.** No confirmed frame, no fee field.
- **A burst of several hundred trades in a few seconds** is the case the
  block follower was built for. It has passed tests and quiet days; it has not
  yet met a burst that size in production.
- **Exchange addresses are fixed in `src/decode.js`.** A new Polymarket
  exchange contract needs a code change here.
- **No authentication.** Loopback or a private network only.

---

## Files

| File | Job |
|---|---|
| `src/decode.js`, `src/decode.test.js`, `src/keccak.js` | Exchange calldata (direct or batched) → orders, fills, order hashes; and its test |
| `src/frames.js` | Decoded trade → WebSocket frames |
| `src/feed.js` | Starts the listeners, runs the guards, serves the WebSocket |
| `src/nonces.js`, `src/nonces.test.js` | Block follower for the freshness check, and its test |
| `src/metadata.js` | Market details from Polymarket, cached |
| `src/chainwatch.js`, `src/chainlogs.js`, `src/positions.js` | Redemptions, merges, splits, deposits from chain logs |
| `src/wsserver.js`, `src/wsclient.js` | WebSocket server and client, written here to avoid packages |
| `src/obrelay.js`, `src/obcheck.js` | Orderbook relay and its check against Polymarket's REST book |
| `src/shadow.js` | Recorder: subscribes like a client and writes every frame to a file |
| `examples/client.js` | Smallest useful client |
| `scripts/` | Start, stop, status, cron watchdog |
| `deploy/` | systemd unit |

---

## License

MIT. See [LICENSE](LICENSE).

Not affiliated with Polymarket, Polygon or PolyNode. Use at your own risk.
