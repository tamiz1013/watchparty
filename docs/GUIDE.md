# WatchParty: run, deploy, and movie night

## 1 · Try it on your computer

Run once, from the `Watch-party` folder:

```bash
npm run setup
npm run server      # http://localhost:4000, prints the setup code
```

Open `http://localhost:4000` → **Create account** → paste the setup code (also in `server/data/.invite-code`). Only this first account needs it, and it becomes the admin. To test sync, open a second browser (or a private window), make a second account (no code needed), and join the same room:
- **Watch → Our Library → Upload**: drop in any video, then **Watch together**.
- Press play, pause or seek in one window and watch the other follow.
- **Watch → YouTube**: paste a video link and the other window follows.
- Chat, reactions, the **People** tab. (Voice needs two microphones, so test it with a real friend.)

> `npm run server` restarts itself when server code changes; for changes in `web/`, just reload the page.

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

This copies the code, creates secrets the first time, builds and starts the container, and prints the **setup code** (only for the first account). Run the same command again after any code change; your data and secrets are kept.

### Step B: give it a public address

**Easiest, no sudo:** if the server's `cloudflared` is logged in (`~/.cloudflared/cert.pem`) and your domain's DNS already points at a Cloudflare tunnel in that account (for example one left over from an old site), add two lines to `deploy/home.env` and deploy again:

```bash
PUBLIC_HOST=watch.example.com   # the domain (www. is served too)
TUNNEL=my-old-tunnel            # the tunnel that domain points at (cloudflared tunnel list)
```

The deploy fetches that tunnel's token into `deploy/.env` and runs it in a second container, `watchparty-tunnel`, which serves only this hostname. The tunnel your other sites use isn't touched or restarted. Invite links then use the public address, even when you copy them on the home Wi-Fi.

**Or, through the server's main tunnel (needs sudo):** pick a hostname on a domain you have in Cloudflare, e.g. `watch.example.com`.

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
| Friend installs | Nothing | Tailscale (free) + accept your share |
| YouTube / Music sync, chat | ✅ | ✅ |
| Our Library movies | ✅ OK for a few friends* | ✅ best: direct, no limits |
| Voice | ✅ works for most networks** | ❌ browsers need https for the mic |

\* Cloudflare's free plan isn't meant for streaming lots of video, so for heavy use pick 1080p or 720p in the quality menu. YouTube video never passes through your server; only small sync messages do.
\** Without router port forwarding there is no voice relay, so a friend on a very strict network may not connect to voice. Watching and chat still work.

### Use a folder of videos you already have

Got movies already on the server (a downloads folder, say)? Add it to `deploy/home.env` and deploy again:

```bash
SHARED_PATH=/home/<you>/media/downloads
```

- Everything in it shows up in Our Library within a minute, including new downloads as they finish. A folder holding a season (two or more videos) becomes a library folder; a single movie sits at the top level. Samples and unfinished downloads (`.aria2`, `.part`) are skipped.
- **Files are never moved, renamed or converted**, so torrents keep seeding and no disk space is spent on copies. Subtitles next to the video (`Movie.srt`, `Subs/…/English.srt`) are picked up.
- Each viewer gets the best way their device can play it: the file as-is, repackaged on the fly (e.g. MKV → MP4, which costs almost no CPU), or converted live to H.264 for devices that cannot decode HEVC/x265. Macs, iPhones and most new computers play x265 directly.
- The **quality button** in the player (Original / 1080p / 720p / 480p) makes the server convert live to a smaller size, handy for friends on slow connections or 4K files over the internet.
- **Uploads are saved into this folder**, inside the library folder you uploaded to.
- **Remove from library** hides a video; the file stays on disk. Delete the file from the folder and it leaves the library by itself.

### Addresses and guest links

- Open the server's address in any browser, phone or computer: the public `https://` address, `http://<lan-ip>:4000` on the same Wi-Fi, or `http://localhost:4000` on the server itself.
- **Guest links:** in a room, click **Invite → Copy guest link**. Anyone who opens it types just a name and is in, no account needed. Guests can watch, chat, talk and press play or pause. They can't upload, change the library or make rooms. Turn guests off with `ALLOW_GUESTS=false` in `deploy/.env`.
- **Voice** needs an `https://` address (the public one) or `localhost`. On plain `http://` links, chat and watching still work, but the browser won't allow the microphone.

### Useful commands (on the server)

```bash
cd ~/<DIR>/deploy
docker compose -f docker-compose.home.yml logs -f        # live logs
docker compose -f docker-compose.home.yml restart        # restart
docker compose -f docker-compose.home.yml down           # stop (data is kept)
grep INVITE_CODE .env                                    # setup code (first account only)
```

- **Big movies:** copy them into `~/<DIR>/deploy/data/inbox/` and they're imported automatically (an instant move, no upload). Sub-folders become library folders: `inbox/Anime/Naruto/ep1.mkv` lands in **Anime › Naruto**.
- **Uploading from the same Wi-Fi as the server:** open `http://<lan-ip>:4000` (or `http://localhost:4000` on the server itself) so the file goes at full Wi-Fi speed instead of out through the tunnel and back. Or copy it into the inbox folder.
- **Plex or Jellyfin on the same server?** Add `~/<DIR>/deploy/data/media/library` as a library and everything the group uploads also shows up on your TV and phone.
- **Disk:** converted movies are ~2–4 GB each, and originals are deleted after converting.

## 3 · Movie night with friends

**Once per friend:** send them the address (**Settings → Invite friends → Invite message** copies a ready-to-paste message). They open it on a phone or computer and choose **Create account** (free, no code) or **Join as guest**. Or send a **guest link** from a room.

**Every movie night**
1. Everyone opens the address and joins the same **room** (or opens the room link you send).
2. Click **Join voice** and put on **headphones**, so the movie doesn't echo into your mic. ⌘D / Ctrl+D mutes. Reloading the page puts you back in voice by itself (muted if you were). Too quiet or too loud? The ⚙ next to Voice has **Microphone volume** (how loud friends hear you) and **Friends' voices volume** (how loud you hear them), each 0–200%.
3. Pick something:
   - **Our Library**: **Watch together** on any movie or episode.
   - **YouTube / YouTube Music**: paste a link. It arrives paused, so say "ready?" and press play.
   - **A video link** (a movie on an FTP server, ending in .mkv or .mp4): **Paste a link** and paste it. If only your own internet connection can open it, your Chrome passes it on to everyone through the WatchParty helper: keep your tab open.
   - **Netflix** (computer, Chrome / Edge / Brave): everyone installs the Netflix helper once (**Netflix → How to add it**) and signs in to their own Netflix in that browser. Pick **Netflix**, choose a title in the Netflix tab that opens, and friends press **Watch on Netflix**. Keep the room tab open for chat and voice; friends' messages also pop up over the Netflix video.
4. Anyone can play, pause or seek, and it happens for everyone, with a note showing who did it.
5. Theater mode (⛶) goes fullscreen; chat and reactions float over the movie. Press **Enter** to chat.
6. Dual audio movie? The **Audio** button (it shows the language, like ENG) switches to the other track, say Hindi. **Subtitles** (CC) lists every subtitle track the movie has; Blu-ray picture subtitles are drawn in by the server, so they take a few seconds to start. Both are your own choice: friends keep theirs.
7. Someone stuttering? They pick 720p or 480p in the quality menu. The **People** tab shows who is behind or loading.
8. Sound and picture feel off, or someone is behind? Press **Sync** (⟳ in the top bar or the player, or the **s** key): you jump back to the room's spot with sound and picture lined up, and anyone who drifted catches up too.
9. A friend's voice reaches you late (their loud scene arrives in your ears a second after you saw it)? Open **Offset** (⏱ in the top bar or the player) and move yourself behind, from 0.1 s up to 5 s, until their reactions match your picture. It moves only your own screen, starts at 0, and is kept per room on that device. **[** and **]** step it by 0.1 s; **Reset** puts it back to 0.
10. On a phone, the first tap may show "Click to join the watch party": tap it once so the browser allows sound.
