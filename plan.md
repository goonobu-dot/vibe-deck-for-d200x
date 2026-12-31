# Vibe Deck OS — 統一レイアウト実装計画（承認済み・source of truth）

Date: 2026-07-23 / 承認: ユーザー（チャットにて）

## 目的

Claude Code / Codex / Cursor の3ツールで**操作端を完全共通化**する。
同じ位置のキー＝同じ意味。ツール差（キーストローク）はプラグイン内の翻訳テーブルが吸収。
ツールの識別は背景テーマ色のみ（紫=Claude / 黒ティール=Codex / 青=Cursor）。

設計原則:
1. 位置＝意味の完全固定（全ツール・全ページ）
2. 色テーマだけがツール表示
3. 押して安全（自動Focus→状態検証→送出。needs_input 以外で Accept は不発）
4. 上段エージェントレーンは全ページ常時表示

## ハードウェア仕様（確定値）

- LCDキー: 5列×3行。キー座標 `x_y` で x=0..4, y=0..2（`3_2` `4_2` 含む。計15枠だが実機は14キー。`4_2` が存在しない場合は使用しない — wire 時に現状プロファイルの既存キー枠を確認して合わせる）
- 物理ボタン: `0_3`（左）`1_3`（右）→ **Studio標準の page.prev / page.next のまま維持**
- ダイヤル(Encoder): `2_3`（左）`3_3`（中）`4_3`（右）
- 対象プロファイル（ProfilesV2 内）: **`Vibe Deck` 1つ**（4ツール共用。2026-12-17 改定。以前の `Vibe · Claude Code` / `Codex_D200X` / `Vibe · Cursor` / `Vibe · Gemini` が残っていても同一レイアウトに配線し直す）

## 統一レイアウト

### 全ページ共通・上段 y=0 — エージェントレーン

`0_0`〜`4_0`: `com.vibe.deck.status.agent` slot=1..5。**2026-12-20 改定: 4ツール混在**（bridge `/board` の5レーン。選択中のツールだけではない）。各カード右上にツール名タグ（Claude / Codex / Cursor / Gemini）。レーンは固定（セッションは自分のキーを保つ）。要対応（質問・エラー・未読の完了）と実行中は5枠に収まる限り常に表示し、空きを待機中で埋める。
押すと: 既読にする → コントロールキーをそのレーンのツールに向ける（バッジの演出なし）→ そのアプリを前面化（Cursor は `cursor://` ディープリンク）。空きレーンを押すと選択中ツールのアプリを前面化。
（詳細は「2026-12-20: 監督デッキ」節）

### Page 1 — WATCH（2026-12-31 改定）

| キー | 機能 | 実装 |
|------|------|------|
| 0_1 | Claude Code（残量） | plugin widget `plan-claude` |
| 1_1 | AG Gemini（残量） | `plan-ag-gemini` |
| 2_1 | AG Claude/GPT（残量） | `plan-ag-claude` |
| 3_1 | Codex（残量） | `plan-codex` |
| 4_1 | Grok Build（残量） | `plan-grok` |
| 0_2 | Inbox（ライブゲージ） | plugin widget `inbox`（bridge `/board`）。要対応の件数。押すと次の1件へ移動 |
| 1_2 | Continue | プロンプト貼り付け（Enter なし）「続きを完了まで進めてください。途中で止まらず、詰まったら状況を報告してください。」 |
| 2_2 | Stop | plugin verb `stop` |
| 3_2 | （小窓予約） | `smallwindow.window`（ハードの細長バー=時計ウィジェットと重なるため、全ページで Background 予約。キーは置かない） |

※ページ移動は下段の物理ボタン（0_3/1_3）で行う（→Skills キーは小窓と重なるため廃止）。
※Accept / Reject / Mode は Page 4 へ、Terminal は Page 5 へ移動（理由は「2026-12-20」節）。

### Page 2 — CONTROL（2026-12-31 改定）

| キー | 機能 | 実装 |
|------|------|------|
| 0_1 | Diff | plugin verb `diff` |
| 1_1 | New | plugin verb `new` |
| 2_1 | Voice | plugin verb `voice` |
| 3_1 | Health（ライブゲージ） | plugin widget `health`。押すと再チェック |
| 4_1 | Fuel（ライブゲージ） | plugin widget `fuel`。全 AI の中で最初に尽きる枠を1つ表示。押すと最新の値を取り直す |
| 0_2〜2_2 | （空き） | — |
| 3_2 | （小窓予約） | Background |

### Page 3 — SKILLS（system.text プロンプト・全ツール同一）

| キー | 名前 | プロンプト |
|------|------|-----------|
| 0_1 | Plan | "Plan this feature before coding: " |
| 1_1 | Implement | "Implement this: " |
| 2_1 | Review | "Review this code: " |
| 3_1 | Fix | "Fix this bug: " |
| 4_1 | Test | "Write tests for: " |
| 0_2 | Explain | "Explain this: " |
| 1_2 | Commit | "Write a commit message for: " |
| 2_2 | Summary | "Summarize the diff: " |
| 3_2 | （小窓予約） | Background |

（上段はレーン。Enter は送らない＝ユーザーが続きを入力する）

### Page 4 — SYSTEM

| キー | 機能 | 実装 |
|------|------|------|
| 0_1 | Accept | plugin verb `accept`（選択中ツールに質問があるときだけ橙に点滅） |
| 1_1 | Reject | plugin verb `reject` |
| 2_1 | Mode | plugin verb `mode` |
| 3_1 | Refresh | `com.vibe.deck.status.refresh` |
| 4_1 | Model | ツール別モデルメニュー（cursor ⌘/ / codex ⇧⌘P / claude ⇧⌘I）— 位置と意味は共通 |
| 0_2〜2_2 | ツール固有ゾーン | 下表（唯一ツールで変わる行。隔離を明示） |
| 3_2 | （小窓予約） | Background |

※2026-12-20: Tool / Settings / Help キーを削除（ツール切替は左ダイヤル。Settings と Help は最も押されていなかった）。

ツール固有ゾーン（Page4 下段 0_2〜2_2 の3キー）:
- cursor: Composer ⌘I / Context ⇧⌘L / Inline ⌘K
- codex: Plan(text "/plan"+Enter) / Fast(text "/fast"+Enter) / Quick ⌘⌥N
- claude: Browser ⇧⌘B / SideChat ⌘; / Effort ⇧⌘E

### Page 5 — COMMANDS（2026-08-01 追加）

中段は全ツール共通の自走プロンプト（`system.text`・**Enter なし**＝ユーザーが続きを書くか Return で送信）:

| キー | 名前 | icon | プロンプト |
|------|------|------|-----------|
| 0_1 | Goal | goal | "ゴール: 次の状態になるまで自走で完了させてください → " |
| 1_1 | Terminal | terminal | plugin verb `terminal`（⌃`。Continue は Page 1 へ移動） |
| 2_1 | FixAll | fixall | "残っているエラー・警告・テスト失敗をすべて修正してください。" |
| 3_1 | TestAll | testall | "テストを追加・実行し、全部通るまで修正を繰り返してください。" |
| 4_1 | Ship | ship | "変更をセルフレビューして、コミットメッセージを付けてコミットまで仕上げてください。" |
| 3_2 | （小窓予約） | — | Background |

ツール固有ゾーン（Page5 下段 0_2〜2_2 の3キー・Page4 と同じ隔離方針）:

| ツール | 0_2 | 1_2 | 2_2 |
|--------|-----|-----|-----|
| claude | Compact（text `/compact` +Enter, icon compact） | Session（hotkey ⌃Tab, icon session） | PickEl（hotkey ⇧⌘S, icon pickel） |
| codex | Goal（text `/goal ` **Enterなし**＝ゴールを入力して Return, icon goal） | History（hotkey ⌘G, icon history） | Panel（hotkey ⌘J, icon panel） |
| cursor | NextDiff（hotkey ⌥↓, icon hunknext） | PrevDiff（hotkey ⌥↑, icon hunkprev） | Queue（hotkey ⌃Return, icon queue） |

配線: `layout-spec.mjs` の `PAGES` に5ページ目として定義（2026-12-31 の Page 2 追加後の番号）。`wire-deck.mjs` の `ensurePageCount`（旧 ensureThirdPage の汎用化）が `PAGES.length` にページ数を揃える（既存ページ UUID は不変・冪等）。上段レーン・下段物理ボタン・ダイヤル・3_2 Background は既存ページと同一。新アイコン id: goal / continue / fixall / testall / ship / compact / session / pickel / history / panel / hunknext / hunkprev / queue（generate-tool-themes.py で3テーマ生成）。

### ダイヤル（全ページ共通。Encoder Actions に配線）

**改訂（実機検証による）**: Ulanzi Studio はサードパーティプラグインのアクションを Encoder に一切イベント配信しない（add/rotate/press とも届かない。実機確認済み）。よってダイヤルは **Studio 標準 system.hotkey の knob_* 配線**のみで構成し、ツール切替はキーに移設した。

| ダイヤル | 回転 | 押し込み | 実装 |
|----------|------|----------|------|
| 左 2_3 **Tool** | ツール切替（右=次 / 左=前。Claude Code → Codex → Cursor → Gemini → 先頭） | 選択中ツールのピッカー（claude Effort ⇧⌘E・codex コマンドメニュー ⇧⌘P・cursor / gemini モデル ⌘/） | Hyper(⌃⌥⇧⌘) コンボ → dial-hotkeys 常駐 → bridge `/tool/*` `/dial/*` → plugin |
| 中 3_3 **Session** | 前/次セッション（claude ⌃⇧Tab/⌃Tab・codex/cursor ⌘[/⌘]・gemini ⌥↑/⌥↓） | claude Mode ⇧⌘M・codex 履歴 ⌘G・cursor Mode ⌘.・gemini 会話ピッカー ⌘K | 同上（選択中ツールに自動追従） |
| 右 4_3 **Select** | ↑/↓ | Return | 標準 hotkey（変更なし） |

ツール切替（※2026-12-20 に Tool キーは削除。左ダイヤルが切替の入口。以下は経緯）: Page 4 `0_1` にあった **Tool キー**＝plugin `dial.tool` に `mode:"cycle"`（Keypad ではプラグインアクションが動作するため）。押すたび bridge の `POST /tool/next` で次のツールへ（**その場切替**。バッジ表示は選択中のツール）。旧 Focus キーはレーン押下と重複のため廃止。dial.lane / dial.autonomy のプラグイン実装は将来 Studio が Encoder 配信に対応した場合のために残置。

~~ツール切替リングは `profile-ring.json` に3プロファイル名を書いて限定する~~ → **廃止（2026-12-17）**。ツール順は bridge 側の固定順（Claude Code → Codex → Cursor → Gemini → 先頭）。

### 2026-12-17: 単一プロファイル・その場切替

- **理由**: Ulanzi Studio にはプロファイル切替の外部APIが無い（実機検証済み）。旧方式は `CurrentProfile` を書き換えて Studio を再起動しており、切替1回あたり約10秒デッキが無反応・フィードバック無しで、再起動のたびに crashpad／プラグインの補助プロセスが残った。
- **新方式**: プロファイルは「Vibe Deck」1つ（4ツール共用）。bridge が選択中のツールを保持（永続化）し、plugin が上段レーンと全コントロールキーを約20msでその場で付け替える。Studio は再起動しない。
- **切替時の表示**: 〔2026-12-20 改定〕新ツールのバッジ（例 `Codex`）を0.9秒表示するのは**コントロールキー**（上段レーンは4ツール混在のため変わらない）→ そのツールのアイコン・色。コントロールキーはツールのテーマ色（Claude=オレンジ / Codex=ティール / Cursor=青 / Gemini=紫）で再描画。（旧: 上段5キーにバッジ。Page 4 の Tool キーは削除）
- **ツール別キー**: Page 4/5 下段左3キーと Help は選択中ツールで意味とアイコンが変わる（対応表は従来どおり）。Skills / Commands のプロンプトキーは選択中ツールのアプリを前面にして貼り付ける。ツールのアプリが既に最前面ならアクティベート待ちなしで即送出。
- **bridge API**: `GET /deck`、`GET /deck/wait?after=<seq>`（ロングポーリング）、`POST /tool/next|prev`、`POST /tool/set?tool=claude|codex|cursor|gemini`、`POST /dial/<tool_press|session_prev|session_next|session_press>`。POST は `X-Vibe-Deck: 1` 必須。`/profile/next|prev` は別名として残置、`/profile/pending`・`/profile/list` は削除。
- **プリセット**: `presets/` は「Vibe Deck」のみ（ツール別4種は削除）。install.sh / wire-deck.mjs が「Vibe Deck」を作成して現在のプロファイルにし、旧4プロファイルが残っていれば同一レイアウトに配線し直す。
- **制限（据え置き）**: Mac の画面ロック中は、ダイヤルのホットキーもキー送出も効かない（macOS が入力をロック画面へ送るため）。
- 以降の本書中の「プロファイル巡回」「Studio 自動再起動」「`/profile/*`」「既存4プロファイル」の記述は、この改定より前の経緯として読むこと。

### 2026-12-20: 監督デッキ（自走AIの計器盤）

**なぜ**: AI が自走モード（auto）で動くようになり、承認を求められる場面がほとんど無くなった。プラグインのキーログは7月以降で計103回の押下、うち97回が7月。最後の押下は 2026-08-27。Accept は16回で、すべて7月。デッキの役目は「承認リモコン」から「自走するAIの監督」（気づく・完成を確かめる・次の指示を送る・止める・燃料を見る）に移った。

**変更の要点**
- **上段5レーンを4ツール混在に**。要対応（質問・エラー・未読の完了）と実行中は5枠に収まる限り常に表示し、空きを待機中で埋める。各カード右上にツール名タグ。
- **Page 1 を Watch に改名**: 中段 Inbox / Continue / Stop / Diff / New、下段 Voice / Fuel / Health（3_2 は時計の予約のまま）。〔2026-12-31 に配置を変更。上の表が現在の配置〕
- **Page 4**: Accept / Reject / Mode / Refresh / Model。Tool / Settings / Help キーを削除。**Page 5**: 1_1 は Terminal（Continue は Page 1 へ）。
- **夜間モード**、設定ファイル、bridge の新API。

**Inbox**（ライブゲージ）: 要対応の件数。質問があれば橙、エラーがあれば赤、未読の完了だけなら緑、0件なら暗い灰色で「0 all clear」。次の1件のツール名とタイトルを表示。押すと次の1件へ（順序: 質問 → エラー → 未読の完了、各グループ内は古い順）。既読にし、コントロールキーをそのツールに向け、アプリを前面化。
**Continue**: 選択中ツールへ定型文を貼る（Enter なし。Return か右ダイヤル押し込みで送信）。
**Fuel**（サブスク残量・2026-12-31 改定）: 全 AI の中で**いちばん先に尽きる枠**を1つだけ表示（「いちばん少ない」・AI 名・残り%・「5時間／週」と回復か尽きる日時・バー）。押すと最新の値を取り直す。AI ごとの一覧は Page 1 の中段。このキーは Page 2。下の「2026-12-31: 残量キー（1窓1AI）」節を参照。
**Health**（ライブゲージ）: 緑「OK n/n jobs」または赤「NG k」＋最初に失敗した検査の名前と理由。押すと今すぐ再検査。既定の検査: ダイヤルキー常駐（launchd `com.vibe.deck.dialhotkeys` が動作中）と second-brain 週次整理ログ（`~/Projects/second-brain/ledger/curation-log.md` の最新 `- YYYY-MM-DD` 行が14日以内）。後者は、週次クラウドジョブが2か月消えたまま気づかれなかった事故の再発防止。

**判断と理由**
- **レーンは固定（sticky）、並べ替えない**: 毎回並べ替えるとカードが横にずれ、デッキが誤動作しているように見えた（slots.ts で一度直した経緯）。セッションは自分のキーを保ち、空いた枠に新しいものを入れる。
- **ツールの識別は色でなく名前タグ**: ツール色（Claude の橙・Cursor の青・Codex のティールなど）は状態色（橙=質問・青=作業中・緑=完了）と衝突して読み間違える。
- **Accept を Page 4 へ**: 実測で使用がほぼ無い（上記ログ）。誤爆防止ガード（C2）はそのまま。Page 4 の Accept は選択中ツールに質問があるときだけ橙に点滅。
- **Tool / Settings / Help を削除**: ツール切替は左ダイヤルで足り、Settings と Help は最も押されていなかったため、枠を Watch に回した。
- **既読の管理を bridge へ**: 混在レーンの並び（要対応を必ず見せる）と Inbox の件数は「未読の完了」を知らないと決められないため、既読を plugin から bridge に移した（`POST /ack`）。
- **Claude Code のプラン上限**: 〔2026-12-20〕ローカルに記録が無いので出さなかった →〔2026-12-31〕`claude -p /usage` が費用0・会話記録なしで週枠を返すと分かり、Fuel に表示（ログイン情報を Keychain から読む方式は、安全チェックで止められたため採らない）。
- **左ダイヤルの意味**: 選択中ツール（コントロールキーの向き先）だけを切り替える。レーンは全ツールを映すので変わらない。レーン押下・Inbox 押下も選択中ツールを変える（`POST /tool/set?quiet=1` でバッジ演出なし）。
- **Health は読み取り専用**: ユーザー定義のコマンドは一切実行しない（launchd の状態・ログの日付・ファイルの更新時刻を読むだけ）。

**夜間モード**: 要対応以外は消灯。質問・エラーのレーンだけ減光して残す。Inbox は質問かエラーがあるときだけ減光して残す。Health は失敗があるときだけ減光して残す。Fuel と Page 1 の残量キーは、その枠が15%未満のときだけ減光して残す。それ以外（コントロールキーなど）は黒。オンになる条件: 設定ファイルのスケジュール、または手動 `POST /night?mode=on|off|auto`。`quiet.py` への追従は `"followQuiet": true` のときだけ（〔2026-12-20 同日改定〕当初は既定で追従していたが、quiet.py は昼の遠隔操作中も12〜24時間見張るため、朝から操作キーが黒いままになり「デッキが反応しない」と見えた）。**触れば起きる**: 夜間モード中にキーを押すと60秒だけ全キーが点く。黒かったキーの1押し目は起こすだけで何も送らない（見えないキーを誤爆させない）。灯っている質問・エラーのレーンは1押し目から動く。

**設定ファイル**（任意）: `~/Library/Application Support/Vibe Deck/settings.json`（自動で再読込・再起動不要）。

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

検査の種類: `launchd`（`expect` が "running"=PID あり、"exit0"=最後の終了ステータスが0）、`dated-log`（`pattern` で日付を拾う。省略時は「- 2026-12-14」形式の行）、`file-age`。検査は最大12個、名前は24文字まで。`health` 配列を書くと既定の検査は置き換わる。

**bridge の新API**: `GET /board`（混在レーン・inbox・fuel・health・plan・night）、`POST /ack?tool=&id=`、`POST /night?mode=on|off|auto`、`POST /health/recheck`、`POST /plan/refresh`、`POST /tool/set?tool=&quiet=1`。POST は `X-Vibe-Deck: 1` 必須。

### 2026-12-31: 残量キー（1窓1AI）

**なぜ**: 1つのキーに3社をまとめた Fuel は小さくて読めなかった。ユーザーから「1窓に1AI」で、Claude Code・Antigravity・Codex・Grok Build の順に並べてほしいと要望があった。Antigravity は枠が2つ（Gemini 系／Claude・GPT 系）あるのでキーも2つ。これに伴い Skills / System / Commands は Page 3 / 4 / 5 になった（本書の以前の節のページ番号も新しい番号に直してある）。

**同日の配置換え**: 残量キーはメインの Page 1（Watch）の中段に置く。全 AI の残量を1画面で見たいという要望と、デッキが主に「見るもの」になったこと（12/20〜12/31 のキー押下は3回）が理由。Inbox / Continue / Stop は Page 1 の下段に残し、Diff / New / Voice / Health / Fuel は Page 2（Control）へ移した。

メインの Page 1（Watch）の中段に **1窓に1AI** で、各サブスクの残りを大きく表示します。全 AI の残量が1画面で見えます。上段はいつもの5レーン、下段は Inbox / Continue / Stop、右端は小窓バー（時計）です。Antigravity は枠が2つ（Gemini 系／Claude・GPT 系）に分かれているので、キーも2つです。

| キー | 表示する AI（枠） |
|------|------------------|
| 0_1 | Claude Code |
| 1_1 | AG Gemini（Antigravity の Gemini 系モデルの枠） |
| 2_1 | AG Claude/GPT（Antigravity の Claude・GPT 系モデルの枠） |
| 3_1 | Codex |
| 4_1 | Grok Build |

- **見かた**: 各キーに AI 名（Antigravity は枠の名前も）。枠ごとに「5時間」または「週」、大きな**残り%**、バー、その下に「回復 <日時>」。週のバーの白い目盛り＝均等に使ったときの残りの目安で、これより下ならペースが速すぎます（週の初日は判定しない）。ペースが速いときは「回復」の代わりに黄色の「尽きる <日時>」（このまま使うと空になる見込み）
- **色**: 残り40%以上=緑・15〜39%=黄・15%未満=赤（ペースが速い枠は、残り15%以上なら黄）。15%未満の枠があるキーは背景が暗い赤になります
- **Claude Code**: 今は週の枠だけを表示します（今のプランは5時間枠を報告しないため）。下に Fable 専用の週枠を小さく表示します
- **Grok Build**: 「—」と「残量を読む手段がまだ無い」を表示します。使用量は Grok Build アプリのログインの内側にしか無く、コマンドもローカルの記録も無いため読みません
- **押すと**: どのキーでも最新の値を取り直します（30秒に1回まで）
- **取り方**（どれも費用0・ログイン情報は読まない）: Claude=`claude -p /usage`（空のフォルダで、プロジェクト内の設定だけを読んで実行＝フックは動かない）、Codex=`codex app-server` の `account/rateLimits/read`、Antigravity=`agy usage --json`。Claude は10分、ほかは5分ごと。Cursor は月額の請求制で5時間・週の枠が無く、使用量のコマンドも無いため出しません
- **夜間モード**: その枠が15%未満のキーだけ減光して残り、ほかは消灯

**Page 2 の Fuel キー**: 全 AI の中で**いちばん先に尽きる枠**を1つだけ表示（「いちばん少ない」・AI 名・残り%・「5時間／週」と回復か尽きる日時・バー）。押すと最新の値を取り直す。AI ごとの一覧は Page 1 の中段。3列の要約と詳細の順送りは廃止。

**bridge**: `POST /plan/refresh`（`X-Vibe-Deck: 1` 必須）。`GET /board` は `plan` を含む。

## 翻訳テーブル（plugin.js 内に一元化。キーは osascript System Events keystroke/key code で送出）

| verb | claude | codex | cursor |
|------|--------|-------|--------|
| accept | Return | "a" | Return |
| reject | Esc | "d" | ⌘⌫ |
| stop | Esc | Esc | ⌘⇧⌫ |
| diff | ⇧⌘D | ⌘⌥B | ⌘E |
| new | ⌘N | ⌘N | ⌘N |
| voice | ⇪(不安定なら F5 相当は不可→⇪のまま) | ⌃⇧D | ⌘⇧Space |
| terminal | ⌃` | ⌃` | ⌃` |
| mode | ⇧⌘M | text "/permissions"+Return | ⌘. |
| autonomy_fast(左回転) | ⇧⌘E(メニュー開く) | text "/fast"+Return | ⌘/(モデルメニュー) |
| autonomy_deep(右回転) | ⇧⌘E | text "/plan"+Return | ⌘/ |

対象アプリ: claude=Claude.app / codex=ChatGPT.app / cursor=Cursor.app

## プラグイン新機能（plugin.js）

1. **verb アクション** `com.vibe.deck.status.verb`（ActionParam: `{ verb, tool }`）
   処理: ①bridge `/status?tool=` で状態取得 → ②ガード判定 → ③対象アプリを activate（自動Focus、~250ms待ち）→ ④frontmost 検証 → ⑤翻訳テーブルのキーを osascript で送出
2. **状態ガード**:
   - accept / reject: 状態が `needs_input`（cursor は `done` も許可=変更の一括承認/棄却）以外なら**送出しない**（ログのみ）
   - stop: `thinking` / `needs_input` 以外なら送出しない
   - その他 verb: ガードなし（ただし自動Focusは行う）
   - bridge 不達時: ガード不能 → 安全側（accept/reject/stop は送出しない）
3. **ダイヤル3種**（dial.tool / dial.lane / dial.autonomy）: 上表どおり
4. 翻訳・ガードのロジックは `app/verbs.js` に分離し、`node --test` でユニットテスト可能にする
5. plugin の manifest.json に新アクション（verb / dial.*）を宣言する（既存 agent / refresh の宣言形式に合わせる）

## 配線（wire-deck.mjs 全面改修）

- レイアウト定義を上記の単一スペックオブジェクトに書き換え（ツール別 CONTROL_COMMANDS / TOOL_EXTRAS の廃止。Page4 固有ゾーンのみツール別）
- verb キーは `vibeAction("com.vibe.deck.status.verb", ...)` + ActionParam `{ verb, tool }` で配線
- Encoder 2_3/3_3/4_3 に dial アクションを配線（restoreStandardBottomControls の「カスタムを剥がす」対象から新 dial アクションを除外）
- ~~3_2 の Background(smallwindow) は廃止し →Skills / Summary / ツール固有キーに置換~~ **改訂: 3_2 はハードの小窓バー（時計）と重なるため全ページ Background 予約に戻した（上のレイアウト表が正）**
- ~~profile-ring.json を3プロファイル名で書き出す~~ **廃止（2026-12-17）**: プロファイルは「Vibe Deck」1つ。ツールの選択は bridge が保持する
- アイコン: 新規 id（plan / refactor / mode / skills / lane 系）を generate-tool-themes.py に追加して3テーマ分生成。既存 id は流用

## QA（納品前必須）

1. `node --check` 全 .mjs/.js、`bridge: npm test`、`plugin: node --test`（verbs.js）
2. サンドボックス HOME（fixture の ProfilesV2 を用意）で wire-deck.mjs 実行 → 生成 JSON 構造検証（キー座標・ActionParam・レイアウトが本仕様と一致するか機械照合）
3. 3プロファイル×3ページすべてで「同一座標＝同一 verb」であることの照合スクリプト
4. 実機適用（本番 HOME で generate-icons → generate-tool-themes → wire-deck）は QA 通過後

## ビジュアル強化ロードマップ（2026-07-28 承認）

目的: 「視覚で一瞬で分かる・情報量が増える・見てて楽しい」。

### Phase A — 状態アニメーション（既存 setState 機構で確実に実現）

- 追加フレーム（agent アクションの States に**末尾追記**。既存 index 0-5 は不変）:
  - 6 = `agent-thinking-dim.png`（呼吸の暗フレーム）
  - 7 = `agent-needs_input-off.png`（点滅の暗フレーム）
  - 8 = `agent-done-pop.png`（完了ポップ=チェックが大きく弾むフレーム）
  - 9 = `agent-blocked.png`（赤✗。ガードフィードバック実験用）
- plugin.js paint(): 状態→フレームを時刻から算出（thinking=1↔6 周期1600ms / needs_input=3↔7 周期500ms / done遷移直後のみ8を600ms→2 / 他は従来）。lastKeyState はフレーム index を保持
- 起動ウェーブ: boot 後最初のペイントで L1→L5 を 80ms ずらして順点灯
- ガードフィードバック: verb ブロック時に afplay で警告音＋（実験）verb キーの blocked ステート点滅。ステート復元が不安定なら音のみに落とす
- アイコンは generate-icons.py に追記生成。QA: テスト全パス＋実機で各アニメ確認

### Phase B — 動的レーンカード（検証済み: 公式プロトコルで実装可）

**確定したワイヤ形式**（公式 plugin-common-node の実装より）: 既存 `state` コマンドの statelist 要素で
- 静止画: `{ uuid, key, actionid, type: 1, data: <base64 PNG>, textData: "", showtext: false }`
- **GIFアニメ: `{ ..., type: 3, gifdata: <base64 GIF> }`**（Studio 側がループ再生）

**実装方針（GIF主軸）**:
1. レンダラ: `scripts/lane-renderer.py`（Pillow・**常駐デーモン**。stdin に JSON 1行 `{state,title,elapsed,detail,frames}` → stdout に base64 1行）。カード描画: 上部に状態色バー、状態ラベル、セッション名（最大2行・省略記号）、経過時間、橙時は detail（承認内容）。**thinking=呼吸2コマ / needs_input=点滅2コマの ループGIF**、done遷移=ポップ→通常のGIF（ループ1回相当は不可のため2コマ短周期でも可）、idle/done/error/empty=静止PNG
2. plugin.js: レーンのコンテンツキー（state+title+elapsed分+detail）が変わったときだけレンダラに依頼し、type:3/type:1 で送信。レンダラ死亡時は**現行のフレーム式（Phase A）へ自動フォールバック**。経過時間の再レンダは1分粒度
3. bridge: claude アダプタが needs_input のとき、transcript 末尾の tool_use から `detail`（例 "Bash: git push"、ツール名＋要約 最大30字）を抽出して agent に付与。全ツールの agent に `startedAt`（現ターン開始推定）を追加できれば経過時間の質が上がる（できる範囲で）
4. QA: レンダラ単体テスト（フィクスチャJSON→PNG/GIF生成・寸法・フレーム数検証）、plugin はコンテンツキー差分ロジックの単体テスト、実機確認はリーダー

### Phase C — Web ダッシュボード

- bridge に `/dashboard`（Phase A と同じアニメ表現の大型ステータスボード。スマホ/2枚目モニタ用）

## 制約・置いた前提

- 下段物理ボタン(0_3/1_3)は Studio 標準 page nav を維持（変更しない）
- Codex の verb は ChatGPT.app（デスクトップ）前提
- ~~中ダイヤルの「レーン選択」はMVP: 点滅＋通知表示＋押しでアプリ前面化~~ **改訂: Studio が Encoder→プラグイン配信を持たないため未提供。中ダイヤルは標準ホットキーのセッション/チャット移動（「ダイヤル」節が正）**
- Claude の Voice（⇪）は環境依存で不安定（既知）。配置は維持
- docs/（取扱説明書・クイックリファレンス等）は実装確定後にリーダーが改訂

## 安全性・運用の是正（2026-12-17・独立レビュー対応）

**承認キーの誤爆防止（C2）**
- 最前面アプリの確認とキー送出を **1本の osascript**（`verbs.buildGuardedVerbScript`）に統合。System Events で frontmost のプロセス名が期待どおり（Claude / ChatGPT / Cursor / Antigravity）のときだけ送り、違えば `MISMATCH:<名前>` を返して何も送らない。キー段ごとに再確認し、クリップボードは全出口で復元
- ガード（`verbs.evaluateStatusGuard`）: `status.bridge === "ok"`、`updatedAt` が5秒以内、**可視レーン（slot 1〜5）の agent のみ**を判定対象。不可視スロット6〜8の needs_input では通さない。gemini の「thinking でも accept/reject 可」は維持（上の条件は gemini にも適用）
- 日本語入力対策: 修飾なし単一文字は key code（a=0, d=2）、文字列（/permissions /fast /plan）はクリップボード退避→⌘V→Return→復元

**bridge**
- `applyEvents` → `assignSlots` の順に変更（フックで橙になったセッションが可視レーンへ昇格）。`finalizeAgents()` に集約、`/event` は直近の生データから即再構築
- キャッシュ寿命 1500ms（ループ 700ms 以上）。`buildStatus` からの追い打ち収集を廃止（収集は定期ループのみ）。収集は世代管理でツールごとに1本、実際に終わるまで次を始めない。30秒以上終わらなければ stderr に書いて `exit(1)`（LaunchAgent の KeepAlive で再起動）
- `server.on("error")`: `EADDRINUSE` は分かるメッセージで `exit(1)`。`scripts/start-bridge.sh` は LaunchAgent を kickstart するだけに置換（デモは `VIBE_DECK_DEMO=1` 明示時のみ・別ポート17824）。install.sh の pkill＋直接起動フォールバックを廃止（二重起動経路の除去）
- ローカルAPI: CORS（`Access-Control-Allow-Origin: *`）廃止、Host が `127.0.0.1:<port>` / `localhost:<port>` 以外は 403、状態を変える `/event` `/profile/next|prev` `/invalidate` `/profile/pending?consume=1` は **POST＋`X-Vibe-Deck: 1`** 必須（GET=405、ヘッダー無し=403）。`/event` の session は英数字と `-` のみ（それ以外 400）。`/status?fresh=1` は廃止。呼び出し側（plugin.js / vibe-deck-event.sh / VibeDeckDialHotkeys.swift / switch-profile.py）を全て対応

**plugin**
- `activateApp` はアプリ名を4ツールの許可リスト、`openUrl` は `cursor://` のみ（`resolveFocusAction` も同じ検証）
- ログ: 状態が変わったときだけ書く（`logChanged`）、5MB超で `.1` に回す。`armedSent` は再登録時に掃除
- `stateSince / doneAt / ackAt / lastLogicalState` は `tool+agent.id` キー（セッション単位。レーン昇格で入れ替わっても経過時間・長考アラート・既読が付いてくる）
- `pollPendingProfile`: 1秒間隔・単一飛行（POST）。Studio 設定ファイルの書き込みは一時ファイル→rename
- STATE_LABEL に done_old / offline を追加

**M1 削除（死んだコード）**: Studio はダイヤル回転をプラグインに配信しない（実機検証済み）ため、`dial.lane` / `dial.autonomy` の回転処理・回転イベント5種の購読・`requestPage` / `handleNavAction`・`blinkLane` / `selectedLane`・manifest の `focus` / `profile.prev|next` / `page.prev|next|dial` / `dial.lane` / `dial.autonomy` 宣言を削除。既存4プロファイル（本番 ProfilesV2）が参照するのは agent / refresh / verb / dial.tool のみ（grep で確認）。Page 4 の Tool キーは `dial.tool`（mode: "cycle"）で残す

**wire-deck**: 対象を AI マップのプロファイルに限定（他プロファイルの 0_3 / 1_3 / stripTitles は触らない）。書く前に対象 manifest を `…/UlanziDeck/vibe-deck-backups/<日時>/` へ退避。JSON は一時ファイル→rename

**dial-hotkeys**: 左ダイヤル回転＝ツール切替（Hyper+J/L）。Swift 常駐（LaunchAgent `com.vibe.deck.dialhotkeys`）を `install.sh` がビルド・設置する。docs（README・クイックリファレンス・取扱説明書・各操作ガイド・index.html EN/JA）を「左ダイヤル=ツール切替」に改訂
