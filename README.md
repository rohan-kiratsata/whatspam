# WhatSpam — self-hosted WhatsApp inbox cleaner

A small personal tool. It links to your WhatsApp as a linked device, sorts chats into **Personal / Important / Promotional / Unknown**, and can archive (or, if you opt in, delete) promotional chats. Your contacts, groups, chats you have replied in, and any chat that contains a transactional message are never touched automatically.

Stack: Node 22 + TypeScript, [Baileys 7.1.1](https://github.com/WhiskeySockets/Baileys) (WhatsApp Web protocol, no browser), Express, SQLite (better-sqlite3), React + Vite + Tailwind, Docker Compose. Optional Gemini classification via `@google/genai`.

![Inbox with chats sorted into categories](docs/screenshots/inbox.png)

<details>
<summary>More screenshots</summary>

**Scan Inbox:** review the proposed chats before anything is archived.

![Scan Inbox review window](docs/screenshots/scan.png)

**Settings:** automation, deletion and AI are off by default.

![Settings page](docs/screenshots/settings.png)

</details>

Screenshots use made-up sample data.

---

**Contents:** [Disclaimer](#disclaimer) · [Local setup](#local-setup) · [Deploy to a server](#deploy-to-a-server) · [First-run workflow](#first-run-workflow) · [How classification works](#how-classification-works) · [AI classification](#ai-classification-optional) · [Data & security](#data--security) · [Troubleshooting](#troubleshooting) · [Known limitations](#known-limitations) · [License](#license)

---

## Disclaimer

Read this before you link an account.

**Unofficial WhatsApp access.** This project is not affiliated with, authorised by or endorsed by WhatsApp or Meta. It connects through [Baileys](https://github.com/WhiskeySockets/Baileys), an unofficial, reverse-engineered client. Using unofficial clients may breach WhatsApp's Terms of Service, and WhatsApp can **restrict or ban** accounts that use them. The app never sends messages, which should lower that risk but does not remove it. Do not link a number you cannot afford to lose. WhatsApp can also change its protocol at any time and break the app.

**Your account and your responsibility.** Use it only with a WhatsApp account you own. If you run it for anyone else, get their informed consent first, and follow the privacy laws that apply to you: the database holds other people's names, phone numbers and messages. It is built for one person's inbox. It is not a bulk-messaging, monitoring or multi-user tool.

**Mistakes happen.** Classification can be wrong. An important message can be missed or a chat archived by mistake. Permanent deletion cannot be undone. Do not rely on this app for time-critical messages such as payments, OTPs, medical or legal notices.

**Third-party services and software.**

| Third party             | Used for                                    | What it receives                                                                                             |
| ----------------------- | ------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| WhatsApp / Meta         | Linked-device connection                    | The same kind of traffic as any linked device, plus read-only business-name lookups for your existing chats  |
| Google Gemini API       | Optional classification, **off by default** | Redacted message text and, if available, the verified business name. Only after you give consent in Settings |
| npm, Docker Hub, Debian | Downloads while building                    | Nothing from your inbox                                                                                      |

If you enable Gemini, Google's API terms and pricing apply to you. Google's pricing page says free-tier content may be used to improve its products, so use a paid-tier key if that matters to you. Redaction is pattern-based and can miss personal details. Dependencies such as Baileys, Express, React and `@google/genai` are covered by their own licences.

**No warranty.** The software is provided "as is", without warranty of any kind. The authors are not liable for account bans, lost data, missed messages, API charges or any other damage from its use. WhatsApp, Meta, Google and Gemini are trademarks of their respective owners.

**Protect the session.** The login stored in `auth/` gives **full access to your WhatsApp account**. Never commit or share it, or any backup that contains it. To revoke access at any time: phone → Settings → Linked devices, or **Settings → Unlink device** in the dashboard.

---

## Local setup

### What you need

- A phone with WhatsApp, to scan a QR code.
- **Option A (recommended):** [Docker Desktop](https://www.docker.com/products/docker-desktop/), or Docker Engine with the Compose plugin.
- **Option B:** Node.js 22 or newer.

### 1. Get the code and create `.env`

```bash
git clone <your-repo-url> whatspam     # or copy the folder
cd whatspam
cp .env.example .env
sed -i.bak "s/^DASHBOARD_PASSWORD=.*/DASHBOARD_PASSWORD=$(openssl rand -hex 16)/" .env && rm .env.bak
chmod 600 .env
grep DASHBOARD_PASSWORD .env           # your dashboard password
```

Only `DASHBOARD_PASSWORD` (8 characters or more) is required. `.env.example` explains the other options.

### 2a. Run with Docker

```bash
docker compose up -d --build
docker compose ps                      # wait for "healthy"
```

### 2b. Or run without Docker

```bash
nvm use 22                             # or any Node 22+
npm ci
npm run build
set -a; . ./.env; set +a               # load .env into this shell
npm start
```

Data goes to `./data`. For development with hot reload, load `.env` as above, then run `npm run dev:server` and `npm run dev:web` in two terminals and open http://localhost:5173. Run the checks with `npm test` and `npm run typecheck`.

### 3. Link WhatsApp

1. Open http://127.0.0.1:3080 and sign in.
2. Click **Connect / QR login**.
3. On your phone: WhatsApp → Settings → Linked devices → Link a device, then scan the code.

Continue with the [first-run workflow](#first-run-workflow). Nothing in your inbox changes until you approve it. Restarts and rebuilds reconnect **without** a new scan.

---

## Deploy to a server

Run it on a small always-on machine if you do not want to keep your computer on. These steps are for Debian 12 on a Google Cloud VM; other Debian or Ubuntu servers work much the same way. The container is limited to 512 MB of RAM, but building needs more, so choose a VM with 2 GB (for example `e2-small`) or add swap.

**Never run two copies with the same session.** Either link the server as a new device with its own QR code, or stop the local copy for good before you move its data.

### 1. Install Docker on the VM

```bash
sudo apt-get update && sudo apt-get install -y ca-certificates curl git rsync
curl -fsSL https://get.docker.com | sudo sh
sudo usermod -aG docker $USER          # then log out and back in
```

### 2. Copy the code

Clone your private repository on the VM, or copy it from your computer:

```bash
rsync -av --exclude .env --exclude .git --exclude node_modules --exclude dist --exclude data ./ USER@VM_IP:~/whatspam/
```

### 3. Configure and start

On the VM, in `~/whatspam`, create `.env` as in [local setup step 1](#1-get-the-code-and-create-env), then:

```bash
docker compose up -d --build
curl -s http://127.0.0.1:3080/healthz
```

### 4. Open the dashboard through an SSH tunnel

The dashboard listens on `127.0.0.1` **on the VM only**. Keep it that way: do not open port 3080 in the firewall or change the port binding to `0.0.0.0`. The app has no HTTPS of its own. Run one of these on your computer:

```bash
gcloud compute ssh VM_NAME --zone ZONE -- -N -L 3080:127.0.0.1:3080
ssh -N -L 3080:127.0.0.1:3080 USER@VM_IP
```

Then open http://127.0.0.1:3080 and link WhatsApp. If a local copy already uses port 3080, use `-L 3081:127.0.0.1:3080` and open port 3081. Closing the tunnel or browser does not stop the service, and it starts again after a reboot.

### Maintenance

```bash
docker compose logs -f --tail 100                # logs never contain message text or credentials
docker compose restart
git pull && docker compose up -d --build         # update; data and login are kept
docker compose down                              # stop; data is kept
```

`docker compose down -v` also deletes the volume: your login, settings and history. Unlink the device first if you are removing the app for good.

**Back up** (the archive contains your WhatsApp login, so store it encrypted):

```bash
docker compose stop
docker run --rm -v whatspam_whatspam-data:/d:ro -v "$PWD":/b busybox tar czf /b/whatspam-backup.tgz -C /d .
docker compose start
```

**Restore** (replaces the current data):

```bash
docker compose down
docker run --rm -v whatspam_whatspam-data:/d -v "$PWD":/b busybox sh -c 'rm -rf /d/* && tar xzf /b/whatspam-backup.tgz -C /d'
docker compose up -d
```

The volume name starts with the project folder name. If your folder is not called `whatspam`, find it with `docker volume ls`.

---

## First-run workflow

1. **Connect** with the QR code. The header shows the connection state, and a blue banner shows history-sync progress.
2. Wait for the sync banner to finish. WhatsApp sends recent history for your chats. Set `SYNC_FULL_HISTORY=true` to request more (uses more memory).
3. **Scan Inbox**. Every chat gets classified and you get a review list of proposed cleanups. **Nothing changes until you approve.** Chats with no synced messages are flagged _Incomplete history_ and are never proposed.
4. Select chats (individually or all), then click **Archive selected**. The review window shows succeeded / failed / skipped per chat. The **Activity log** keeps the full history.
5. **Live-test first** (see below), then switch the header mode to **Auto Archive**. From then on, newly received promotional messages are archived automatically. Messages received _before_ you enabled automation are never auto-processed.
6. **Pause** in the header is the emergency stop for all automatic changes.

### Live test protocol (do this before enabling automation)

Use a disposable conversation, e.g. a second number or a business you don't care about:

1. From the dashboard, **Archive** that one chat. Check on your phone that it moved to _Archived_.
2. Turn on **Settings → Mute archived promotional chats**, archive the chat again (Restore it first), and check that it shows as muted.
3. Click **Restore**. The chat should come back to the inbox and be unmuted.
4. Only then enable **Auto Archive**.

**Permanent deletion** is off by default. It is disabled until you type `DELETE` in Settings, and every manual delete also asks you to type `DELETE`. It uses WhatsApp's _Delete chat_ (removes the chat from your account only, never "delete for everyone"). Baileys supports this operation, but it was **not live-tested during development**. Test it on one disposable chat before relying on it, and prefer Archive.

---

## How classification works

Pipeline for every incoming message:

1. **Normalize**: extract text and captions only. Media is never downloaded. Status updates, channels and broadcasts are ignored. Phone-number JIDs and the newer **LID** identifiers (`…@lid`) are mapped to one chat through `remoteJidAlt`, `pnJid`/`lidJid` and `lid-mapping.update` events.
2. **Protection** (local): groups, saved contacts, chats you have replied in, and _Always keep_ rules.
3. **Transactional detection** (local, takes priority over promotional keywords): OTPs, bank debits/credits, EMI and card-payment dues, orders/deliveries/refunds, insurance, application/KYC status, bookings, and your custom protected keywords.
4. **Promotional scoring** (local): English, Hindi and Hinglish marketing patterns (discounts, sale events, coupons, pre-approved/instant loans, CTAs like "shop now" / "abhi kharidein", unsubscribe footers, prize bait, business-sender signal, custom keywords). Weak signals alone (one "offer" or a link) only produce _Unknown_.
5. **Optional AI** (Gemini, see below) for unprotected messages that are not locally transactional.
6. **Decision engine** (local, chat level): any important message means the chat is preserved, even if it also has promotions. Uncertain chats stay _Unknown_ and are never auto-cleaned. Unknown numbers are **not** assumed to be spam.

| Example                                           | Result      |
| ------------------------------------------------- | ----------- |
| "Black Friday sale, flat 50% off"                 | Promotional |
| "Your credit card payment is overdue. Pay now"    | Important   |
| "Get an instant loan. Apply now"                  | Promotional |
| "Your loan application is under review"           | Important   |
| "Rs 500 debited from A/c XX12… Get 10% cashback!" | Important   |
| "Hi, is this the right number? Got it from Priya" | Unknown     |

**Sender rules** (Settings → Sender preferences): _Always keep / Always archive promotions / Always review_, matched by number/LID, by business name (e.g. `GIVA`, which works across different numbers), or by message keyword. Name and keyword rules **never** override important-message, contact or group protection, because business names are not proof of identity. A number rule can override contact/replied protection, but never important-message protection.

**Automation guards**: only live messages received after automation was enabled; never while paused; never protected or uncertain chats; never chats with important messages; every queued automatic action is re-validated right before it runs.

## AI classification (optional)

Off by default. To enable it, set `GEMINI_API_KEY` in `.env` (or paste the key in Settings, where it is stored server-side only). Then, in **Settings → AI classification**, tick the **consent** box and enable it. `AI_CLASSIFICATION_ENABLED=false` is a server-side kill switch.

- Model: `gemini-3.5-flash-lite` by default (configurable); Google closed `gemini-2.5-flash-lite` to new accounts. JSON schema output, temperature 0, thinking off or minimal, capped output tokens, no tools/grounding.
- Up to `AI_BATCH_SIZE` (20) messages per request. Identical texts are deduplicated and results are cached in SQLite by text hash.
- **Never sent**: protected chats, OTPs, locally detected transactional messages, attachments, full histories. Phone numbers, account/card numbers, OTP-like codes, emails, UPI IDs, PAN/IFSC and URL paths are redacted before sending. Only the business name (if WhatsApp verified it) is sent as sender context.
- Only live messages go to AI automatically. **Scan Inbox** sends at most the latest 3 messages of each unprotected chat.
- AI output is advisory. Promotional/Spam/Scam with confidence ≥ `AI_CONFIDENCE_THRESHOLD` (0.95) counts as "confirmed". Local transactional detection always wins. If Gemini is unavailable, rate-limited, returns invalid JSON or is uncertain, the conversation is **preserved** (bounded retries, then marked failed).
- The dashboard shows messages classified, API requests, tokens, estimated cost (an estimate from built-in prices; check them against Google's pricing page and override via env if needed), cache hits and errors. **Test API connection** runs two sample messages.

## Data & security

- Everything lives in the `whatspam-data` volume (`/app/data`): `whatspam.db` (chats, message metadata, classifications, rules, settings, queue, activity, AI cache), `auth/baileys-auth.db` (WhatsApp session, kept separate) and `session-secret`.
- Message text is wiped from the local DB 30 days after storage (`MESSAGE_RETENTION_DAYS`). Classification metadata is kept. Only the latest 50 messages per chat are kept (`MAX_MESSAGES_PER_CHAT`), except important ones, which are always retained so their protection survives.
- Dashboard: password login (constant-time check, brute-force throttling), signed HttpOnly SameSite=Strict cookie, strict CSP. Bound to localhost by default (`HOST=127.0.0.1` outside Docker; `127.0.0.1:3080` port binding in Compose).
- Logs never include message bodies, OTPs, QR codes, cookies or credentials. The OTP digits in dashboard previews are masked.
- Message content goes to no external service, except Gemini when you explicitly enable it (redacted).
- `.gitignore` excludes `data/`, `*.db`, `.env`.

## Operations reference

| Thing                | Behavior                                                                                                                                                                                                                                                                        |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Queue                | Persistent in SQLite. One operation at a time (`QUEUE_INTERVAL_MS`). Duplicate pending ops are rejected. Max 3 attempts with backoff. Metadata validation (latest message key/timestamp/participant) happens before every archive/delete. Interrupted ops resume after restart. |
| Disconnect vs Unlink | _Disconnect_ keeps the session (reconnect without QR). _Unlink device_ logs out and deletes `auth/`.                                                                                                                                                                            |
| Reconnect            | Recoverable disconnects retry with exponential backoff (max 60 s). Logged-out sessions are wiped and show "Scan QR again".                                                                                                                                                      |
| Health               | `GET /healthz` (unauthenticated): `{ ok, whatsapp, uptime }`. Used by the Docker HEALTHCHECK.                                                                                                                                                                                   |

## Troubleshooting

| Problem                                        | What to do                                                                                                                                                                                                        |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Stuck on **Reconnecting** right after scanning | WhatsApp sometimes drops the connection during the first encryption-key upload (`Failed to upload pre-keys` in the logs). The app retries by itself, at most 60 s apart. Wait a few minutes before scanning again |
| QR code expired                                | Click **Connect** for a new one                                                                                                                                                                                   |
| Asks for a QR code again                       | The session ended or was unlinked on the phone. Scan again; your settings are kept                                                                                                                                |
| Chats show only a phone number                 | Business names load in batches after connecting. Senders without a verified or profile name keep the number                                                                                                       |
| A message shows no text                        | It is a photo or sticker without a caption, or WhatsApp hides it on linked devices. Check it on your phone                                                                                                        |
| Gemini reports that a model is not available   | Set `GEMINI_MODEL`, or the model in Settings, to one your Google account can use                                                                                                                                  |
| `better-sqlite3` fails to install or load      | Use Node 22 or newer and run `npm ci` again                                                                                                                                                                       |
| Port 3080 is in use                            | Change the **first** 3080 in the port line of `docker-compose.yml`, keeping `127.0.0.1`                                                                                                                           |
| Forgot the dashboard password                  | Change it in `.env`, then run `docker compose up -d`                                                                                                                                                              |

## Known limitations

- **Sender names.** WhatsApp identifies many senders by a private ID. The app maps it to the phone number and looks up the verified business name with the same read-only query WhatsApp Web uses (batches of 40, repeated weekly). Senders without a verified name show their own profile name or phone number.
- **Marketing flag.** Chats that WhatsApp itself flags as marketing are proposed as _Likely_ promotional even when their text is unavailable. They are never cleaned automatically on that flag alone, and chats with unreadable messages cannot be deleted, only archived.
- **Saved-contact detection** depends on what WhatsApp syncs to linked devices. Names that come from history sync are treated as saved contacts unless they match the sender's verified business name. If a business chat shows as _Saved contact (protected)_, add a number rule (_Always archive promotions_) for it.
- If your phone's _Keep chats archived_ setting is off, WhatsApp un-archives a chat when a new message arrives. With Auto Archive on, WhatSpam re-archives it if the new message is promotional. Use **Keep** on a chat to stop this.
- Mute uses WhatsApp's "always" mute value (`-1`). Verify it in the live test.
- Old history only contains what WhatsApp sends to a linked device.

## License

[MIT](LICENSE). Dependencies keep their own licences.
