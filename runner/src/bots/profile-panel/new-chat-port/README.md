# R03 NewChat: 親統合への引き継ぎ

この部品は固定 DS-Bot の `NewChat` を既存の React Web パネル向けに移したものです。通常入口には未接続です。単体では通信、保存、モデル起動を行いません。

## 呼び出し契約

```js
import { NewChat, NEW_CHAT_PASTE_CSS } from './new-chat-port/new-chat.mjs'
// createElement(NewChat, { key: viewGeneration, mode, sectionId, paneLeft,
//   roster, actions, CreateBot, FishLogo })
```

- `mode` は `'new'`／`'search'`／`'group'`／`'create'`。`sectionId` は任意で、`paneLeft` は原典 `.bt-pane` の左端（CSS の `left`）。同じ画面ではマウントを維持し、別入口・区分・接続／表示世代へ切り替えたら `key` を変える。外側の CEF パネル自体が会話領域なら、その座標系に合わせて `paneLeft: 0` を渡す。
- `roster.bots` は表示並び順の Bot 配列。検索対象には同じスコープの非表示 Bot も含める。各 Bot の `id`・`name`・任意の `role`／`hidden`／`sectionId`／外見を渡し、`roster.byId` にも同じ ID を置く。初回読込中も `roster.prefs.enterToSend` の保存済み `false` を維持する。`roster.agents` は既存 DSH Agent の配列。`CreateBot` を開く場合は、そのフォームが読むモデル・実行先カタログも同じ `roster` に渡す。
- `CreateBot` には R02 が再利用している固定原典コンポーネントを同じ React ツリー・同じ `overlay-hooks.js` インスタンスで渡す。NewChat は `start: { name, fromList, sectionId }`、`brief`（入力欄とカードの連結を trim した全文）、`canGoBack`、`onBack` と `onCreated({ id })` を渡す。R02 の作成受付と写真／モデル用 action を渡し、受付確定前に `onCreated` を呼ばない。NewChat の戻る操作では親コンポーネントを再マウントしない。固定フォームの `api.js` をそのまま配線せず、R02 のローカル・カタログ用の限定アダプタを使用する。
- `FishLogo` は `actions.addAgent` を供給するときだけ必要な DSH の React 部品（`size: 16`）。DS-Bot のデスクトップ互換 `app/ui/src/primitives.js` の `FishLogo` は `null` を返すため、実際にこの入口を公開する際は公式マークを渡す。このポートは DSH パッケージやマークの複製を追加していない。

### `actions` と実行順

| 操作 | 受け渡す値と順序 |
| --- | --- |
| 既存 Bot の選択 | 非表示または指定区分と異なる場合は `await setFlags(botId, flags)`。非表示なら `hidden: false`、区分指定があれば `sectionId` を含める。本文があれば `await send(botId, text)`、その後 `openSession(botId)` → `closeOverlay()`。検索のみのモードも同じ選択処理を通る。 |
| 管理者つき Group | `await createRoom([admin, ...members], { admin, sectionId?, greet?: true })` は `{ id }` を返す。本文ありなら `await send(roomId, text)`、空なら `send` せず `greet: true` を作成アクションへ渡す。その後 `openSession(roomId)` → `closeOverlay()`。`greet` は利用者本文ではない。挨拶の発火条件は親の既存合意と別に照合する。 |
| 管理者を外して本文送信 | 参加者が1人ならその Bot へ直接送信する。複数なら `createRoom(members, { sectionId? })` → `send(roomId, text)` → `openSession(roomId)` → `closeOverlay()`。管理者や `greet` は指定しない。 |
| Bot 作成確定 | `closeOverlay()` → `openSession(botId)` → `showDetails(botId, 'settings')`。後続2件は、確定済みの作成受付を使う同じ遷移として扱う。 |
| DSH Agent の追加（任意） | `await addAgent()` → `closeOverlay()`。既存 Agent がなく、未検索の通常モードのときだけ表示する。追加後に正しい Agent を開く処理は `addAgent` 側で扱う。 |

`openSession`、`closeOverlay`、`showDetails` は原典どおり同期の表示通知。通知の引数は Bot／Group の ID で、Thread ID ではない。親は送信と表示で同じ確定済み会話を選ぶ。非同期解決とエラーを伴う受付は通知の前に済ませ、遅い完了では別のペインを閉じたり開いたりしない。作成確定時の `closeOverlay` は、新規会話ペインを閉じる通知であって、直後に続く確定済み会話・設定の表示通知を捨てる指示ではない。

NewChat は action が reject したときにエラーを表示し、同じマウントの宛先・入力欄・長文カードを消さない。連打は同じ実行中に抑止する。閉じたペイン／アンマウントしたペインでは、すでに発行済みの action を取り消さず、後続の送信・遷移を抑止する。作成フォームを閉じたり戻ったりした後の古い `onCreated` も無視する。

この部品では永続受付を作らない。再試行時は原典と同じ順序で action を再度呼ぶ。Group が作成された後で最初の投稿だけ失敗／結果不明の場合、親の `createRoom` は同じ受付から同じ Group ID を返し、`send` は別の投稿受付を再利用する必要がある。Bot の直接送信も同様に、対象 Thread・操作 ID・本文の指紋を結び付けて結果不明から照会する。Team／所有者認可、別ワークスペース・古い lease 拒否、選んだ実会話への送信、区分・非表示フラグの保存は親統合の検収に残る。

## CSS と翻訳

- 既存の `create.css` は `botOwnCss(SHELL_CSS + …)` から生成済みで、`.bt-pane`、`.bt-newchat`、宛先／トークン／管理者マーク、`.bt-drop(-list)`／`.bt-thumb`、`.bt-nc-*`、`.bt-mark`、作成フォーム、明暗トークン、関連 keyframes を含む。親はこれを再利用するか、同じ原典 SHELL_CSS と作成フォーム用 CSS を既存のビルド経路で供給する。テーマの `body[data-ds-dark-theme]`、必要に応じて `--dsh-frame-chrome-top`／`--dsh-chat-content-width` も引き継ぐ。
- 長文ペースト用に `NEW_CHAT_PASTE_CSS` を追加する。原典 `PASTE_CSS` の NewChat で使う9規則の抜粋。通常会話で使う添付レール対策の2規則は不要。
- R02 と同様に同じ固定原典 `i18n.js` の `installLocale` を用い、`DICTIONARY` の設定を React 描画前に行う。NewChat 専用の翻訳コピーはない。

## 固定原典と Git blob

DS-Bot: `Fei-Craft/DS-Bot@d104d9ca18d69a35460f14e15dff4d553181433a`。指定の現物と既存 baseline を照合した。LICENSE／NOTICE は `third_party/dsbot/` の既存コピーを再利用し、変更した移植ファイルには出典・改変を記載した。

| 固定原典パス | Blob | 使用箇所 |
| --- | --- | --- |
| `ds-bot/src/client/new-chat.js` | `c9203b3fe1a69732a411b240f2dd7c43ebcfff7e` | DOM・状態・分岐の本体。注入点、CEF IME、連打／表示寿命、アクセシビリティ属性を適応 |
| `ds-bot/test/new-chat.test.js` | `d5b515635c4231fbcaf482d822a7e27023086fe1` | 原典4ケース。ローダだけ Node の hook に替え、操作検証を追加 |
| `ds-bot/src/client/paste-card.js` | `9473cc26779756b1194a482278a38effd92ee862` | fold、`PasteCard`、CSS 規則を抜粋 |
| `ds-bot/src/client/enter-key.js` | `e59d55ba68209c4ffe2e5afae7c23e72b9261c92` | Enter 設定、CEF にも必要な `isImeComposing` を抜粋 |
| `ds-bot/src/client/icons.js` | `e49be4496feb3b8dd255c637e3378e53b4aa6868` | 既存 baseline の図形を直接 import |
| `ds-bot/src/client/mark.js` | `2c11b4c570ec10f34a86690ab6e3421d5a2d392f` | 同 `BotMark`・`AdminStar` |
| `ds-bot/src/client/overlay-hooks.js` | `32bbe5b3f207938c74b5439095e7fa7c3ded2f14` | 同、共有 Escape スタック |
| `ds-bot/src/client/motion.js` | `2fe74e75dd9d2c7d8046dcbac30944ee60b32877` | 同 `useGlide`・`useFlip`・`useMorph` |
| `ds-bot/src/client/i18n.js` | `0c5908c30247fee44db8bc91edcfbfa842f62c31` | 同、翻訳とパラメータ展開 |
| `ds-bot/src/client/locales/ja.js` | `5c675a05e477c6a2b6113f52551de3272056541d` | 同、日本語辞書 |
| `ds-bot/src/client/styles.js` | `748aa1387037762d67c6414dde733e9e4fa47f0d` | 同 `SHELL_CSS` と `botOwnCss` |
| `ds-bot/src/client/create-bot.js` | `25b82754e052074695c67e5b1da25db7a0f90a92` | 親が既存 baseline から注入 |
| `ds-bot/src/client/dsh-primitives.js` | `8ba86d42c871faaa4ba681a843e2300ad969eadf` | 原典 `FishLogo` 再 export。親が必要時に注入 |
| `ds-bot/src/client/overlays.js` | `cdb670efeebaa416482ff4acb2cdc8e45ff28f97` | 原典の入口、ペイン位置・マウント寿命 |
| `ds-bot/src/client/team-actions.js` | `3c1d1f714f46c1d2ab4dfe8ab869a8ef3e1bb3e2` | 原典の更新・送信・作成・閉じるアクション |
| `ds-bot/src/client/index.js` | `b65416af89f8c03b3ee946c825925caba2e16521` | 原典の会話表示・Agent 追加アクション |
| `LICENSE` | `261eeb9e9f8b2b4b0d119366dda99c6fd7d35c64` | 公式 Apache-2.0 |
| `NOTICE` | `d9618dc66b0ac5e0e15b2e29cc4bd9a86259b0b0` | 公式帰属通知。指定スナップショットにはなく、repo のコピーを固定版証拠ログの blob と照合 |

## 担当内で再現する試験

`runner/` で `THREADBEAR_SENTRY=off node --test test/unit/bots/new-chat-port.test.ts`。

原典の4ケースは Group の管理者とメンバーを選び `hello team` を入力して、Enter 既定／明示オン・オフと未ロード、Shift+Enter、IME の送信有無を確認する。追加ケースは次を検査する。

- 同じ役割の表示／非表示 Bot と漢字の名前を検索し、矢印・Enter で選んだ非表示 ID だけを再表示して開く。検索画面で未登録の名前から作成へ進まない。
- Group の管理者→メンバー選択、選択済み ID の除外、Backspace・削除ボタン、明示本文と空本文の action 引数、管理者なしの宛先集合を確認する。
- 1500 と 1501 UTF-16 コード単位、ファイル付きの貼付、戻す・取り除く操作、送信や作成フォームに渡す全文を確認する。
- 新しい名前・区分・brief と作成受付の ID、フォームから戻った入力、古い作成結果による遷移の抑止を確認する。
- 直接送信と Group 投稿の拒否で入力・カード・宛先を保つ。実行中と同じ描画内の連打を防ぐ。Escape は最上位だけを閉じ、IME 中は閉じない。終了・ペイン切替後に遅れた結果で送信や遷移を続けない。

証拠は Node の React 要素／DOM ハンドラ fixture と注入 action の呼び出しまで。実ブラウザでのフォーカス・IME・アニメーション、通常入口、実会話との照合、受付の永続化・再起動・認可、親の独立最終監査と正式反映は未検証。
