# 🎬 WatchParty

Watch **your own video files, video links (like a movie on an FTP server), YouTube, YouTube Music and Netflix** together with friends, in sync, with **voice chat, text chat and emoji reactions**. It's a website: open your server's address on a phone or computer and you're in. There's nothing to install (Netflix needs a small Chrome helper, see below).

```
┌──────────── Any browser: phone, tablet, computer ─────────────┐
│  Our Library (your own files)  │  YouTube · YT Music · Netflix│
│        ▲ play / pause / seek kept in sync for everyone ▲      │
│  Chat · Reactions · Voice (WebRTC) · Who's in sync / loading  │
└───────────────┬───────────────────────────────────────────────┘
                │ HTTPS + WebSocket            ▲ voice: peer-to-peer
┌───────────────▼────────── Your server (Docker) ───────────────┐
│ app     : website, rooms, sync clock, chat, uploads, ffmpeg   │
│ tunnel  : (optional) Cloudflare Tunnel for a public https://  │
└───────────────────────────────────────────────────────────────┘
```

## What you get

- **Rooms:** make a room, share the link, and everyone in it sees and hears the same thing.
  - **Public** (the default): everyone on the server sees it and can join, guests included.
  - **Private:** only people you invite. Others can **Ask to join** and anyone inside gets a **Let in** button. An invited person sees the room in their list right away (and a **Join** notification) and goes in with one click.
- **Our Library:** your own movies and shows, streamed from the server.
  - **Point it at a folder you already have** (`SHARED_PATH`, say a downloads folder). Everything in it shows up, sorted into show and season folders, and streams without being copied or converted.
  - **Plays on any device.** Each viewer gets the file as it is, repackaged on the fly, or converted live when the device can't play the original (for example x265 on an older phone). The **quality button** (Original / 1080p / 720p / 480p) helps on slow connections.
  - **Uploads** (moderators and the admin) are resumable and survive Wi-Fi drops. They land in the server folder, inside the library folder you picked. Subtitles (`.srt`) next to a video are picked up.
- **Series:** episodes are listed in order (S01E02 before S01E10). The player has previous / next buttons and an **Episodes** list, and the next episode starts by itself after a short countdown (in a room, for everyone).
- **Watch on your own:** pick anything from the library to play without a room. It picks up where you stopped, and the home page shows **Continue watching** and **Recently added**. **Watch together** turns it into a room at the same spot.
- **Add to Home Screen** on a phone for an app-like icon.
- **YouTube / YouTube Music:** paste a link and it plays for everyone through YouTube's own player.
- **Video links:** paste a link to a video file (say `http://…/Movie (2011) 1080p.mkv` on your ISP's FTP server) in **Paste a link** and the room watches it like a library video: the server streams it, copies the picture, turns 5.1 AC3/DTS sound into AAC, converts it for phones, and seeking works. Links aren't added to the library.
- **Audio and subtitle tracks:** when a video has two or more sound tracks (dual audio, like Hindi + English), an **Audio** button in the player picks the language; your pick is remembered for the next video. The **Subtitles** button lists every subtitle track: text subtitles (SRT, ASS) show at once, and picture subtitles (Blu-ray PGS, DVD) are drawn into the video by the server. Each viewer chooses for themself.
  - **Links only your own connection can open** (ISP FTP servers like `172.16.x.x` are usually open only to that ISP's customers): if the server can't reach the link but your browser can, the **WatchParty helper** in your Chrome reads the file and passes it on to the server, which streams it to everyone. Keep that tab open while you watch; it uses your upload speed (roughly the movie's bitrate, about 5 Mbps for a 1080p movie). Anyone else in the room who can open the link relays too, so the movie keeps going if one of you leaves.
  - The server never opens its own addresses (`localhost`, its own IPs) for a link.
- **Netflix** (Chrome, Edge or Brave on a computer): Netflix can't play inside another website, so it plays in each viewer's **own Netflix tab**, signed in to their own Netflix account, and the **WatchParty Netflix helper** (a small Chrome extension, downloaded from your own site) keeps that tab in step with the room.
  - Pick **Netflix** in a room: Netflix opens on Browse in a new tab. Pick a title there and it starts for everyone; friends get a **Watch on Netflix** button. When Netflix moves on to the next episode, the room follows.
  - Play, pause and seek in the Netflix tab and everyone follows. Room notes ("Sam paused") and friends' chat messages pop up over the Netflix video. Keep the room tab open for chat and voice.
  - Install once: **Netflix → How to add it** in a room, or `https://<your site>/netflix-helper.zip` → unzip → `chrome://extensions` → **Developer mode** → **Load unpacked** → the `watchparty-netflix` folder → reload the room. The download is made for the address you got it from.
  - Everyone needs their own Netflix account. Phones and tablets can't play Netflix rooms (they can still chat and talk).
- **Accounts:** anyone can **Create account** for free. A full account can start rooms and invite people.
- **Admin and moderators:** the admin makes anyone a **moderator** (People → ⋯ → Make moderator) and can take it back. Only moderators and the admin can upload, rename, move or delete videos and folders; everyone else just watches.
- **Guests:** anyone can choose **Join as guest** and type just a name, no account or link needed. Guests can watch the library on their own and join every public room. A guest link (**Invite → Copy guest link**) takes them straight to a room.
- **People:** the **People** button lists everyone on the server, guests included, with who is online and which room they are in. Invite anyone to a room from there. Admins can **remove** any account or guest, which signs them out at once. Guests who have not been back for 30 days are tidied away.
- **Voice, chat, reactions.** Voice needs an `https://` address (or `localhost`). Your microphone only goes out while you talk: a voice gate learns how loud your own movie sounds in your microphone and keeps it out of the call, so friends don't hear your speakers (turn it off in **Microphone & speakers**). Headphones are still best.
- **Microphone & speakers:** the ⚙ in the Voice panel (or **Settings → Audio**) picks the microphone, where friends' voices play and where the movie plays, with a level meter and test sound. Switching the microphone works mid-call. Safari and iPhones always use the system output.
- **Sync:** whoever plays, pauses or seeks controls it for everyone, and the People tab shows who is in sync, behind or loading. Every 15 seconds the server also checks everyone's position; if anyone has drifted, everybody gets the room clock again and jumps to the right spot.
- **Phones:** players read less ahead so phone memory never fills up, check that the phone can really decode the format (otherwise the server converts it to 720p), switch to a converted stream by themselves if the picture freezes, and show **Tap to play** when the browser blocks autoplay.
- **Keyboard (library videos):** `Space` play/pause, `←/→` ±5s, `J/L` ±10s, `N/P` next/previous episode, `M` mute, `C` subtitles, `F` fullscreen, `Enter` chat.

## Put it on a server

**A home server or laptop that already runs other sites** (Cloudflare Tunnel, Tailscale) uses `npm run deploy` from your computer. It needs no root and touches nothing else on the server. See [docs/GUIDE.md](docs/GUIDE.md).

**A fresh Ubuntu VPS with a domain:**

```bash
git clone https://github.com/tamiz1013/watchparty.git
cd watchparty/deploy
sudo ./install.sh watch.yourdomain.com     # Docker, firewall, HTTPS (Caddy), voice relay (coturn)
```

It prints the address and a one-time **setup code**. Open the address, choose **Create account**, and use the code: the first account becomes the admin. After that anyone can sign up for free, no code needed; **Settings → Invite friends** copies a ready-to-send message.

## How the sync works

The server keeps one clock per room (`position`, `paused`, `updatedAt`). Each browser measures its offset to that clock, like NTP, and steers its player toward the room position every second:
- **Library videos** are corrected invisibly, by playing up to 8% faster or slower.
- **YouTube** and **Netflix** are corrected with a seek when they drift more than about 1.7 s.

Late joiners and slow connections catch up on their own.

## Troubleshooting

| Problem | Fix |
|---|---|
| Can't join voice | Use the `https://` address. Browsers block the microphone on plain `http://` (except `localhost`). |
| Someone is constantly "behind" | Their connection is slow: pick 720p or 480p in the quality menu. |
| A video won't start | Check `docker compose logs -f app`. 4K files being converted live need a moment. |
| YouTube ads desync someone | Normal: ads are per person. Sync resumes when the ad ends. |
| A video link says "The server can’t open that link" | The server's internet connection can't reach it. Add the WatchParty helper in Chrome (Watch → Netflix → How to add it) on a computer whose connection can open the link, reload, and paste it again. |
| A video link plays for nobody | The person relaying it closed their tab. Anyone whose connection can open it: reload the room page. |
| Netflix: "Add the Netflix helper first" | Install the helper (see above) and reload the room page. It only works in Chrome, Edge or Brave on a computer. |
| Netflix tab doesn't follow the room | Open Netflix from the room's **Watch on Netflix** button, so the helper links that tab to the room. Only one room tab and one Netflix tab are linked at a time. |

## Project layout

```
server/   Node.js: Express + Socket.IO + SQLite + ffmpeg   (npm test = end-to-end tests)
  extension/  the WatchParty helper (Chrome extension: Netflix + video-link relay), served as /netflix-helper.zip
web/      the website (vanilla JS, no build step), served by the server
deploy/   docker-compose files, install.sh (VPS), deploy-home.sh (home server)
```

Run locally:

```bash
npm run setup     # once
npm run server    # http://localhost:4000 (prints the setup code for the first account)
npm test          # end-to-end tests
npm run deploy    # deploy/update on the home server (deploy/home.env)
```
