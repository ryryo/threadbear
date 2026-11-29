# R12 Task Island: React 隔離部品

このディレクトリは UI 部品だけを提供する。Runner 呼出し、ファイル書込み、タスクの複製、ボットの実行は行わない。実装入口は `bot-tasks.mjs`、入出力は `bot-tasks.d.mts`。ホストは `TASKS_CSS` を読み込み、ポッドと Reader の共通祖先に `.bt-task-island-surface` を付ける。原典と同じ `body[data-ds-dark-theme]` で暗色を切り替える。外側の Liquid Glass、重なり順、表示場所・サイズ、ホバーによる入口と復帰フォーカスはホスト側に残した。`TaskIslandLocale` は既定の英語・原典の日本語を提供し、親から翻訳関数を受け取れる。

## 親側の接続点

| 利用経路 | 正本から部品へ / 部品から正本へ |
| --- | --- |
| 会話の Task と承認 | `bots.tasks.list { botId, before? }` の `{rows, more?}`。DM は `SavedTask.sourceConversationId` と Bot を照合し、Group は `row.group.groupId` とメンバーを照合する。並行する Group のラウンドは同じ Group へ帰属し、現在のラウンドだけで絞らない。`list` は新しい順 50 件ずつなので、古い稼働行を最初のページだけで落とさない。UI には必要な ID・表示項目だけを投影し、内部設定・実行パス・無関係の履歴は渡さない。 |
| 状態と表示順 | `SavedTask.state.status` に、実行 Thread の未解決カードを重ねる。`waiting_approval` は保存済み Task 状態に存在しない。未解決の通常承認で上書きし、`queued` を原典の稼働表示に投影する場合は、まだ Thread がない `reserved` と区別する。ISO 日時を epoch ms に変換する。待機・完了・中断・失敗・停止は正本に従う。`briefPreview` と `state.outcome.summary` はカード用であり、全文には使わない。`focusTaskId` で閉じた Task もデッキに含められるが、ポッドは原典どおり稼働中 Task が 0 件なら描画しない。既存の履歴入口から Reader を開けるようにする。 |
| 通常承認 | 前景 Thread と、その会話に属する実行 Thread の保留承認だけを、原典の呼出元と同じく表示順で `approvals` に渡す。`tool` のリンクには `taskId`、承認 ID・説明・コマンドを投影する。UI の表示キー `entry.id` は Thread を含めて一意にし、`approval.id` もホストが保持する対象 (execution Thread, native approvalId) に一意に解決する。`answerApproval` は `approvals.respond {threadId, approvalId, decision}` へ。`allow` は `allow`、`reject` は `deny`。実行 Thread の承認を前景 Thread へ付け替えない。 |
| 質問・秘密・アプリ承認 | 原典 Task Reader は読み取り専用。原典ホスト試験 L311–341 では Task の質問・秘密カードを拒否するが、Threadbear では実行 Thread の既存カードを保持する。`question.requested` と `secret.requested` を通常承認へ変換しない。親は既存質問カードと `approvals.respond` の `answered`、既存秘密カードと `secrets.answer` を使う。秘密値を本部品、汎用 RPC、ログへ通さない。原典の `computer-app` 3 択は別の任意ポート。Threadbear に同等の許可 RPC を確認できていないため、通常承認へ転用しない。 |
| 追加指示 | `sendTask(botId, taskId, text)` → `bots.tasks.send {taskId, text, operationId}`。ホストが Bot・会話・Task の属先を照合し、操作 ID を発行する。応答が消失した場合の同じ送信の再試行では同じ ID を使い、意図的な次の送信と区別する。失敗時は Promise を reject し、UI が対象カードに入力を戻す。未送信下書きは原典どおり開いているデッキ内だけに保持する。 |
| 停止 | `stopTask(botId, taskId)` → `bots.tasks.cancel {taskId, expectedRevision}`。ホストは表示に使った Task の revision を照合して渡す。`saved:false` は「停止は実行されたが保存失敗」として伝え、成功扱いせず同じ Cancel を無条件に再送しない。競合後は Task を再取得して操作可能か判断する。前景の `threads.interrupt` を呼ばない。 |
| 全文と履歴 | `openTask(subjectId, botId, taskId)` は開いている会話を切り替えず右側 Reader を開く。`subjectId` は `room.sessionId` / `bot.sessionId` に渡した表示元 Thread ID（なければ元 ID）。`bots.tasks.read {taskId}` → `{task, result?}` の `task.threadId` を照合し、`threads.events {threadId, beforeSeq?, limit?}` を実行 Thread に対して取得する。`readTask` は年代順の `ReaderPage` と不透明カーソルを返す。初回の `user.message` は Task の入力識別子 (`event.botInput.id === 'bot-task-input:' + taskId`、`task-threads.ts`) で brief、以後はユーザー指示。`assistant.text` の本文は切り詰めず、Tool call/result は `showSteps` で折りたたむ。ログ内の全文が得られないときだけ別の全文 `result`、最後に走行状態・短いプレビューを使い、同じ回答を二重表示しない。生の会話履歴やブラウザへの汎用イベント API は渡さない。 |

`bots.tasks.*` は Owner 権限が必要 (`runner/src/rpc-gate.ts`)。実行 Thread の履歴取得・承認操作にも既存の呼出元権限と Private Bot の検査を適用する。CEF に Owner トークンや任意 RPC を渡さず、表示中の会話・Task に束縛した権限だけをホストが発行する。切替や閉じた後は失効させ、通知の遅延や古い操作は拒否する。RPC の Promise は正本での受理または拒否を返し、`false` や transport error を成功に変換しない。成功後の表示更新、競合時の正本再取得、Markdown の外部リンク／媒体の扱いはホストが担う。

## 出典と検収境界

- DS Bot `d104d9ca18d69a35460f14e15dff4d553181433a` (Apache-2.0)。`ds-bot/src/client/bot-tasks.js` L22–162、L181–568、L648–767、L790、および記載した共通プリミティブを抽出した。Sidebar のバッジ、DetailsDrawer の一覧、外側の Island は含まない。`third_party/dsbot/LICENSE`・`NOTICE` を参照。
- `MarkdownText` は DSH npm パッケージを新規導入せず、同じ固定版の DS Bot デスクトップシェル `app/ui/src/primitives.js` L12–66 を既存の `react-markdown` と `remark-gfm` で再利用した。リンクは標準の外部リンクとして描く。DSH 固定版 `22ddee37` の実 UI と比較した証拠ではない。
- 元試験 `ds-bot/test/bot-tasks.test.js` の実行分離 L190–244、全文 L343–366、停止・承認 L404–456 / L527–555、ページと追加指示 L707–833 に対応する UI の入力と出力を個別試験で照合する。この試験は React 19 を最小 DOM fixture にマウントし、Runner を起動しない。元ホスト試験や実 GPUI/CEF、永続化、認可、再起動の検収には数えない。
