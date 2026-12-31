# Vibe Deck for D200X

Turn your **Ulanzi D200X** into a live status monitor + control deck for **Claude Code**, **Codex (ChatGPT)**, **Cursor**, and **Gemini (Antigravity)** on macOS.

Inspired by OpenAI's Codex Micro — and built to go further: one unified layout for four AI coding tools, state-guarded keys that make misfires impossible, and five live agent lanes.

**Docs / Manual (EN·JA):** https://goonobu-dot.github.io/vibe-deck-for-d200x/

## Features

- **Unified layout (Vibe Deck OS)** — the same key always means the same thing across all four tools. Tool-specific keystrokes (Enter / `a` / ⌘⌫ …) are absorbed by a translation table inside the plugin; only the theme color changes (purple = Claude Code, teal = Codex, blue = Cursor, indigo-violet sparkle = Gemini).
- **Supervisor deck (2026-12-20)** — agents now run on their own, so the deck is built for supervising, not approving: watch every AI's remaining quota, notice what needs you, check finished work, send the next instruction, stop. Page 1 ("Watch") has one **quota key per AI** in the middle row and **Inbox** (how many things need you; press = jump to the next one), **Continue** and **Stop** below. Page 2 ("Control") has **Diff**, **New**, **Voice**, **Health** (read-only checks of your background jobs) and **Fuel** (the one quota that runs out first). At night the deck goes dark except what needs you. See *Supervisor deck* below.
- **5 dynamic lane cards** — each top-row key is a full-color card in the state color with knocked-out text: state label, elapsed time, session name, and — while orange — what is awaiting approval (e.g. `Bash: git push`). Thinking breathes, Input blinks, a finished turn pops a white check, and the lanes light up left to right at startup. Claude Code lanes cover desktop *and* CLI sessions. The five lanes are **mixed across all four tools**: sessions that need you (question, error, unread finish) and running ones are always shown, idle ones fill the rest, and each card carries a small tool-name tag (Claude / Codex / Cursor / Gemini) top-right. Lanes are sticky — a session keeps its key, so cards never slide sideways.
- **Lane names that mean something** — Claude Code shows the session title, Codex shows the thread name (unnamed threads show the start time, e.g. `7/31 10:19` — name the thread and the name appears), Cursor shows the project folder name, Gemini (Antigravity) shows the conversation title.
- **Press a lane to acknowledge + focus** — pressing a lane marks a finished turn as read (dark green / green → white), points the control keys at that lane's tool (quietly, no badge splash) and focuses the tool. Pressing an empty lane brings the active tool's app forward. Cursor jumps straight to that project's window via a `cursor://` deep link (Claude / Codex / Gemini, and Cursor when the path cannot be resolved, bring the app to the front).
- **State-guarded action keys** — Accept / Reject / Stop fire only when the agent state makes them meaningful. A guard-blocked press sends nothing — you get a warning sound and a red flash on the pressed key.
- **Approval flow via Claude Code hooks** — Notification / Stop hooks report to the bridge's `/event` endpoint, so a lane turns orange the moment approval is requested. While a lane is orange, the Accept key itself blinks orange (Armed).
- **Web dashboard** — `http://127.0.0.1:17823/dashboard` shows every tool's lanes live in a browser on the same Mac.
- **Auto-focus pipeline** — every action key activates the target app, verifies it is frontmost, then sends the keystroke. No manual focusing.
- **One profile, four tools, instant switching** — a single Studio profile ("Vibe Deck") serves all four tools. The bridge holds the active tool and the plugin re-targets every key in place within ~20 ms: no Ulanzi Studio restart, no dead deck. On a switch the control keys briefly (0.9 s) show the new tool's badge, then repaint in that tool's icons and theme colour (the lanes show every tool, so they do not change). Tool-specific keys and Help change meaning and icon with the tool, and prompt keys (Skills / Commands) paste into the active tool's app (brought to the front first). Keys are sent instantly when that app is already frontmost.
- **Three dials** — the left dial rotation switches the tool (right = next, left = previous: Claude Code → Codex → Cursor → Gemini → wraps), the middle dial switches sessions/chats, and the right dial is a menu jog dial (↑/↓/Return). Pressing the left dial opens the active tool's picker, pressing the middle dial opens its mode menu / history / conversation picker. The dials are handled by a small resident (`scripts/dial-hotkeys`, LaunchAgent `com.vibe.deck.dialhotkeys`) that `install.sh` builds and installs: Studio never delivers dial events to plugins, so the dial sends a Hyper(⌃⌥⇧⌘) combo and the resident forwards it to the bridge, which tells the plugin to send the right keystroke for the active tool.
- **Night mode** — the deck goes dark except what needs you (question/error lanes stay lit, dimmed). On by a schedule in `settings.json` or `POST /night?mode=on|off|auto`; following `quiet.py` is opt-in (`"followQuiet": true`) because quiet.py also runs all day during remote work. **Touch to wake**: any press lights the whole deck for 60 s; a press on a dark key only wakes it.
- **Quota keys** — every AI's subscription limits on the main screen, one AI per key.
- **Skills page** — 8 shared prompt starters (Plan / Implement / Review / Fix / Test / Explain / Commit / Summary).

## Status colors — see your agents' state at a glance

Each lane card changes color automatically as the agent works, so you can tell what every session is doing without looking at the screen:

| Color | Label | State | What you do |
|-------|-------|-------|-------------|
| ⚪ White | Idle | Waiting for instructions | Start a task (New / Skills) |
| 🔵 Blue | Thinking | Agent is working (breathing card; after 15 min it breathes about twice as fast — long-run alert) | Wait (or Stop) |
| 🟢 Green | Done | Turn just finished (white check pops) | Check the Diff, continue |
| 🟩 Dark green | Done | **Unacknowledged completion** — done for over 90 s, kept up to 30 min | Press the lane to mark it read (→ white) |
| 🟠 Orange | Input | **Waiting for your approval/input** (card blinks and shows what needs approval; Accept key blinks too) | Accept / Reject from the deck |
| 🔴 Red | Error | Something went wrong | Press the lane to inspect |
| ⚫ Gray | Ready | Unused lane | Press to focus the app |
| ⬛ Dark gray | OFFLINE | Bridge unreachable (shown on all lanes after 3 consecutive failed fetches) | Check the bridge; recovers automatically |

The colors update live (~150 ms paint loop) — e.g. white → blue when the agent starts, blue → orange when it needs your approval, then green when the turn completes.

## Layout

| Control | Action |
|---------|--------|
| Top row (all pages) | 5 lanes, all four tools mixed (live status cards with a tool tag, press = mark read + point the control keys at that tool + focus) |
| Page 1 "Watch" middle row | Claude Code / AG Gemini / AG Claude/GPT / Codex / Grok Build (quota left, one AI per key) |
| Page 1 bottom row | Inbox / Continue / Stop |
| Page 2 "Control" | Diff / New / Voice / Health / Fuel (bottom row empty) |
| Page 3 "Skills" | 8 prompt starters (same on every tool) |
| Page 4 "System" | Accept / Reject / Mode / Refresh / Model + per-tool zone |
| Page 5 "Commands" | Goal / Terminal / FixAll / TestAll / Ship + per-tool zone |
| Bottom hardware buttons | Page prev / next |
| Dials (L / M / R) | Tool (rotate = next / previous tool; press = the active tool's picker) / Session (rotate = previous / next session; press = mode menu / history / conversation picker) / Select (↑ / ↓ / Return) |

## Supervisor deck

- **Inbox** — live gauge: the number of things that need you. Orange if any question, red if any error, green if only unread finishes, dark gray "0 all clear" when none; shows the next item's tool and title. Press = jump to the next item (questions, then errors, then unread finishes; oldest first in each): marks it read, points the control keys at its tool, brings the app to the front.
- **Continue** — pastes "続きを完了まで進めてください。…" into the active tool, **without Enter** (press Return or the right dial to send).
- **Quota keys (plan limits, 2026-12-31)** — the middle row of the main page ("Watch") shows every AI on one screen, one AI per key: Claude Code, Antigravity Gemini ("AG Gemini"), Antigravity Claude/GPT ("AG Claude/GPT"; Antigravity has two separate quotas), Codex, Grok Build. Each window gets a row with a big % left, a bar, and "回復 <time>"; the white tick on the weekly bar is where "left" would be at an even pace — below it you are using it too fast (not judged on the first day of a week), and the line becomes an amber "尽きる <date time>". Green ≥ 40 % left, amber 15–39 %, red < 15 % (the key also turns dark red); a window that is over pace is amber unless under 15 %. Claude Code currently shows only a weekly window (its plan reports no 5-hour window) plus a small line for the Fable-only weekly quota. Grok Build shows "—" and "残量を読む手段がまだ無い": its usage is only behind the Grok Build app's sign-in, with no CLI or local record, so it is not read. Pressing any quota key fetches fresh numbers (once per 30 s). At night a quota key stays lit (dimmed) only when its quota is under 15 %. Sources, all $0 and no token reading: Claude `claude -p /usage` (run in an empty folder with project-only settings, so no hooks fire), Codex `codex app-server` `account/rateLimits/read`, Antigravity `agy usage --json`. Polled every 10 min (Claude) / 5 min (others). Cursor bills monthly with no 5-hour/weekly windows and has no usage CLI, so it is not shown.
- **Fuel (Page 2)** — only the quota that runs out first across all AIs: "いちばん少ない", the AI name (e.g. "AG Gemini"), a big % left, the window (5時間 = 5-hour / 週 = weekly) with its refill ("回復") or projected empty ("尽きる") time, and a bar. Press = fetch fresh numbers.

  ![Quota keys: one AI per key](docs/images/plan-gauge.png)

- **Health** — green "OK n/n jobs" or red "NG k" plus the first failing check's name and reason. Press = recheck now. Default checks: dial keys resident (launchd `com.vibe.deck.dialhotkeys` running) and the second-brain weekly curation log (newest `- YYYY-MM-DD` line within 14 days).
- **Night mode** — only question/error lanes stay lit (dimmed); Inbox stays lit (dimmed) only if there is a question or error; Health only if something fails; Fuel and quota keys only when that quota is under 15 %; everything else is black. On by a schedule or `POST /night` (following `quiet.py` is opt-in). Any press wakes the deck for 60 s.

Optional `~/Library/Application Support/Vibe Deck/settings.json` (re-read automatically, no restart):

```json
{
  "night":  { "start": "23:00", "end": "07:00", "followQuiet": false },
  "health": [
    { "name": "Dial keys", "type": "launchd", "label": "com.vibe.deck.dialhotkeys", "expect": "running" },
    { "name": "Weekly", "type": "dated-log", "path": "~/Projects/second-brain/ledger/curation-log.md", "maxAgeDays": 14 },
    { "name": "Backup", "type": "file-age", "path": "~/backup/last", "maxAgeHours": 26 }
  ]
}
```

Check types: `launchd` (`expect` "running" = has a PID, "exit0" = last exit status 0), `dated-log` (newest date, optional `pattern`), `file-age`. Up to 12 checks, names up to 24 characters. No command is ever executed (read-only by design). A `health` array replaces the defaults.

Bridge API additions: `GET /board`, `POST /ack?tool=&id=`, `POST /night?mode=on|off|auto`, `POST /health/recheck`, `POST /plan/refresh` (`GET /board` includes `plan`), `POST /tool/set?tool=&quiet=1` (all POSTs need header `X-Vibe-Deck: 1`).

## Requirements

- Ulanzi D200X (USB) + Ulanzi Studio 3.1+ (Apple Silicon)
- macOS 12+, Node.js 20+, Python 3 (+ Pillow, installed automatically)
- Target apps: Claude.app, ChatGPT.app (Codex), Cursor.app, Antigravity.app (Gemini)

## Quick start

```bash
./scripts/install.sh
```

`install.sh` also builds the dial-hotkeys resident with `xcrun swiftc` (needs Xcode Command Line Tools) and installs it as the LaunchAgent `com.vibe.deck.dialhotkeys`; the bridge LaunchAgent restarts itself (`KeepAlive`) if a collector ever hangs.

`install.sh` creates one profile named **Vibe Deck** and makes it Studio's current profile (any old per-tool profiles are rewired to the identical layout, so picking one by accident still works).

Then fully quit and restart Ulanzi Studio once, and allow **Accessibility** and **Automation (System Events)** for Ulanzi Studio in System Settings → Privacy & Security (a one-time dialog appears on first key press).

## Demo mode

```bash
VIBE_DECK_DEMO=1 ./scripts/start-bridge.sh   # separate port 17824; the real bridge is untouched
```

All lanes cycle through every status color every 2.5 s.

## Rewire the profile

```bash
python3 scripts/generate-icons.py
python3 scripts/generate-tool-themes.py
node scripts/wire-deck.mjs
```

---

## 日本語

Ulanzi D200X を Claude Code / Codex / Cursor / Gemini（Antigravity）の**エージェント監視＋手元操作デッキ**にする macOS 用ツールです。4ツールで「同じ位置のキー＝同じ意味」の統一レイアウト、状態ガードによる誤爆防止、並列5セッションのライブ表示が特徴です。

**監督デッキ（2026-12-20）**: AI が自走するようになり承認の出番がほぼ無くなったため、デッキの役目を「承認リモコン」から「自走するAIの監督」に変えました。メインの Page 1（Watch）は 中段=1窓1AIの残量（Claude Code → Antigravity Gemini → Antigravity Claude/GPT → Codex → Grok Build。5時間枠・週枠。Grok Build は読む手段が無いため「—」）、下段=Inbox（要対応の件数。押すと次の1件へ）/ Continue / Stop。Page 2（Control）は Diff / New / Voice / Health（常駐ジョブの生死チェック）/ Fuel（いちばん先に尽きる枠を1つ表示）。Skills は Page 3、Commands は Page 5 です。上段5レーンは4ツール混在（要対応と実行中を常に表示、右上にツール名タグ、並べ替えず固定）。夜は要対応以外が消灯します。Accept / Reject / Mode は Page 4、Terminal は Page 5 に移りました。設定は任意の `~/Library/Application Support/Vibe Deck/settings.json`（夜間の時間帯・Health の検査項目。自動で再読込）。

**レーン＝動的カード**: 上段5キーは全面が状態色のカード（白抜き文字）で、状態ラベル・経過時間・セッション名・橙のときは承認内容（例 `Bash: git push`）を表示します。カード名は Claude Code=セッションタイトル / Codex=スレッド名（無名なら開始日時）/ Cursor=プロジェクトフォルダ名 / Gemini=会話タイトル。

**状態が色でわかる**: 白=待機中（Idle）/ 青=作業中（Thinking・呼吸アニメ。15分超で呼吸が約2倍速になる長考アラート）/ 緑=ターン完了直後（Done・白チェックがポップ）/ **深緑=未確認の完了**（90秒後から最大30分保持。レーン押下で既読=白へ）/ **橙=承認・入力待ち（Input・点滅）**/ 赤=エラー（Error）/ 灰=空きレーン（Ready）/ 濃灰=OFFLINE（bridge に3回連続で取得失敗すると全レーン表示・自動復帰）。作業開始で白→青、承認が必要になると青→橙、完了で緑、と画面を見なくても手元で進行がわかります。

**承認フロー**: Claude Code の Notification / Stop フックが bridge の `/event` に通知し、承認要求の瞬間に確実に橙になります。橙の間は Accept キー自体がオレンジ点滅（Armed）。橙以外でのガード阻止時は送出せず、警告音＋キーの赤フラッシュで知らせます。レーン押下は既読化＋フォーカスで、Cursor は `cursor://` ディープリンクで該当プロジェクトのウィンドウへ直接ジャンプします。Web ダッシュボード（`http://127.0.0.1:17823/dashboard`）で全ツールのレーンをブラウザからもライブ表示できます。

- **1プロファイルで4ツール**: プロファイル「Vibe Deck」1つで4ツールを担当します。ツール切替（左ダイヤル回転）は Studio を再起動せず、約20ミリ秒でコントロールキーが付け替わります（切替の瞬間、コントロールキーに新ツールのバッジが0.9秒出てから、そのツールのアイコン・テーマ色に。上段レーンは全ツールを映すので変わりません）。左ダイヤル=ツール切替（回転）／選択中ツールのピッカー（押し込み）、中ダイヤル=セッション移動／モード・履歴・会話ピッカー、右ダイヤル=↑/↓/Return。Skills / Commands のプロンプトキーは選択中のツールのアプリに貼り付けます。
- **導入**: `./scripts/install.sh`（プロファイル「Vibe Deck」を作成して現在のプロファイルに設定）→ Ulanzi Studio を完全再起動（初回のみ）→ アクセシビリティ／オートメーションを許可
- **制限**: Mac の画面がロック中は、ダイヤルのホットキーもキー送出も効きません（macOS が入力をロック画面に送るため）
- **説明書**: [取扱説明書](docs/取扱説明書.md) / [クイックリファレンス](docs/クイックリファレンス.md)
- **ツール別操作ガイド**: [Claude Code](docs/操作ガイド-ClaudeCode.md) · [Codex](docs/操作ガイド-Codex.md) · [Cursor](docs/操作ガイド-Cursor.md) · [Gemini](docs/操作ガイド-Gemini.md)
- **Web版マニュアル（日英）**: https://goonobu-dot.github.io/vibe-deck-for-d200x/

## Disclaimer

Unofficial community project. Not affiliated with, endorsed by, or sponsored by Ulanzi, OpenAI, Anthropic, Cursor (Anysphere), or Google. All product names, logos, and brands are trademarks of their respective owners.

非公式のコミュニティプロジェクトです。Ulanzi・OpenAI・Anthropic・Cursor・Google とは無関係であり、各製品名は各社の商標です。

## License

[MIT](LICENSE)
