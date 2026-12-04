# WatchParty: run, deploy, and movie night

## 1 · Test on your Mac (no server needed)

Run once, from the `Watch-party` folder:

```bash
npm run setup
```

Then use **three terminal tabs**:

| Tab | Command | What it does |
|---|---|---|
| 1 | `npm run server` | Local server on `http://localhost:4000`. Prints the **invite code**. |
| 2 | `npm run app` | The app as **you** |
| 3 | `npm run app:friend` | A second copy as a **pretend friend**, with its own login |

In each app: server `localhost:4000` → **Create account** → paste the invite code. (You can find it later in `server/data/.invite-code`.) The first account becomes admin.

Then in one app create a room, join it from the other, and try things:
- **Watch → Our Library → Upload**: drop in any video. It converts, then **Watch together**.
- Press play, pause or seek in one window and watch the other follow.
- **Watch → YouTube**: open any video and the other window follows.
- Chat, reactions, **People** tab. (Voice needs two microphones, so test it with a real friend.)

> Changed code? Server: `npm run server` restarts itself. App: ⌘R reloads the UI; for changes under `desktop/src/main`, quit and run `npm run app` again.
> Rebuild the DMGs: `npm run dmg`.

## 2 · Deploy on a home server that already runs other sites

This is for a server that already publishes websites through a **Cloudflare Tunnel** and has **Tailscale**. (For a fresh VPS, use `deploy/install.sh` from the README instead.)
- WatchParty runs as **one container** (`watchparty`) on port **4000**. Data lives in `<DIR>/deploy/data` on the server.
- No other container, nginx site or tunnel entry is touched.

### Step A: start it (from your Mac)

Create `deploy/home.env`. It's git-ignored, so it stays private:

```bash
TARGET=you@100.x.y.z       # SSH login for the server (Tailscale IP or hostname)
DIR=apps/watchparty        # folder under the remote home directory
```

Then run:

```bash
npm run deploy
```

This copies the code, creates secrets the first time, builds and starts the container, and prints the **invite code**. Run the same command again after any code change; your data and secrets are kept.

### Step B: give it a public address (on the server, needs sudo)

Pick a hostname on a domain you have in Cloudflare, e.g. `watch.example.com`.

1. Edit the tunnel config:
   ```bash
   sudo nano /etc/cloudflared/config.yml
   ```
   Add these two lines under `ingress:`, **above** the final `- service: http_status:404`:
   ```yaml
     - hostname: watch.example.com
       service: http://localhost:4000
   ```
2. Create the DNS record. `<tunnel>` is the `tunnel:` value at the top of that file:
   ```bash
   cloudflared tunnel route dns <tunnel> watch.example.com
   ```
3. Restart the tunnel. Other sites blink for a couple of seconds:
   ```bash
   sudo systemctl restart cloudflared
   ```

Open `https://watch.example.com`: it should say *"WatchParty server is running"*.

### Two ways for friends to connect

| | **Public address** `https://watch.example.com` | **Tailscale** `http://<tailscale-ip>:4000` |
|---|---|---|
| Friend installs | Nothing extra | Tailscale (free) + accept your share |
| Netflix / YouTube / Music sync, chat | ✅ | ✅ |
| Our Library movies | ✅ OK for a few friends* | ✅ best: direct, no limits |
| Voice | ✅ works for most networks** | ✅ always direct |

\* Cloudflare's free plan isn't meant for streaming lots of video, so heavy library use is better over Tailscale. Netflix and YouTube video never passes through your server; only small sync messages do.
\** Without router port forwarding there is no voice relay. If one friend can't hear the others, have that friend use the Tailscale address.

**Sharing over Tailscale:** go to login.tailscale.com → **Machines** → your server → **⋯ → Share…** → send the link. The friend accepts it and uses `http://<tailscale-ip>:4000` as the server in WatchParty.

### No app needed: browser and guest links

- Open the server's address in any browser (`http://localhost:4000`, `http://<lan-ip>:4000`, `http://<tailscale-ip>:4000` or your public address) to use WatchParty without installing anything. Our Library and YouTube / YouTube Music work in the browser. **Netflix needs the desktop app** (its DRM only works there).
- **Guest links:** in a room, click **Invite → Copy guest link**. Anyone who opens it types just a name and is in, no account needed. Guests can watch, chat, talk and press play or pause. They can't upload, change the library or make rooms. Turn guests off with `ALLOW_GUESTS=false` in `deploy/.env`.
- **Voice in the browser** needs an `https://` address (the public one) or `localhost`. On plain `http://` links, chat and watching still work, but the browser won't allow the microphone.

### Useful commands (on the server)

```bash
cd ~/<DIR>/deploy
docker compose -f docker-compose.home.yml logs -f        # live logs
docker compose -f docker-compose.home.yml restart        # restart
docker compose -f docker-compose.home.yml down           # stop (data is kept)
grep INVITE_CODE .env                                    # invite code
```

- **Big movies:** copy them into `~/<DIR>/deploy/data/inbox/` and they're imported automatically (an instant move, no upload). Sub-folders become library folders: `inbox/Anime/Naruto/ep1.mkv` lands in **Anime › Naruto**.
- **Uploading from the same Wi-Fi as the server:** the app and the browser send the file straight to the server's local address (shown as `⚡ Local network` in the upload list), so it goes at full Wi-Fi speed, not through the internet. On the server itself, open `http://localhost:4000` and upload, or use the inbox folder.
- **Plex or Jellyfin on the same server?** Add `~/<DIR>/deploy/data/media/library` as a library and everything the group uploads also shows up on your TV and phone.
- **Disk:** converted movies are ~2–4 GB each, and originals are deleted after converting.

## 3 · Movie night with friends

**Once per friend**
1. Send them the right DMG: **arm64** for M1–M4 Macs, **x64** for Intel Macs.
2. They drag WatchParty to Applications, then **right-click → Open** the first time. If macOS says the app is "damaged", they run `xattr -cr /Applications/WatchParty.app` once.
3. In the app: server address (public or Tailscale) → **Create account** → invite code.
   Tip: **Settings → Invite friends → Invite message** copies a ready-to-paste message.
4. Netflix: they open **Watch → Netflix** once and sign in to their own Netflix. YouTube sign-in is optional (it removes ads for YouTube Premium users).

**Every movie night**
1. Everyone opens WatchParty and joins the same **room**.
2. Click **Join voice** and put on **headphones**, so the movie doesn't echo into your mic. ⌘D mutes.
3. Pick something:
   - **Netflix / YouTube / YouTube Music**: whoever opens a title brings everyone there. It arrives paused, so say "ready?" and press play.
   - **Our Library**: **Watch together** on any uploaded movie.
4. Anyone can play, pause or seek, and it happens for everyone, with a note showing who did it.
5. Theater mode (⛶) goes fullscreen; chat and reactions float over the movie. Press **Enter** to chat.
6. Someone out of sync? They press **Sync** (Netflix/YouTube bar), or check the **People** tab, which shows who is behind, buffering or watching an ad.

**Before Netflix works:** the app must be Widevine-signed once (free castLabs account). See *"Make Netflix work"* in the README, then `npm run dmg` and resend the DMGs.
