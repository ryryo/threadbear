# R10-tidy-card: 覚書の整理カード

親へ渡す未接続の抽出物。`threadbear-bot-port-roadmap.md` の R10 のうち「原典memory表示、最新バッチのUndo」に対応する。製品ファイル、ルート、共有ロードマップは変更しない。

## 原典と抽出範囲

DS Bot `d104d9ca18d69a35460f14e15dff4d553181433a`。`third_party/dsbot/baseline/ds-bot/` と指定された scratch の該当ファイルはバイト一致。公式 Apache-2.0 `LICENSE`・`NOTICE` は `third_party/dsbot/` にあり、Runner 配布用の参照先は `runner/src/bots/ported/`。

- `src/client/memory-panel.js:172–190,387–392`（blob `06f33201da90e21ab0f9c900ac2ef5d8dca23e21`）の `<details>` / `<summary>` / 項目リスト、Entries 先頭への差し込み、`memoryTidyUndo(ownerId, scope, batch)` を抽出した。Entries のほかの操作や Change history（個別変更の履歴）はコピーしない。
- `src/client/styles.js:1274–1276`（blob `748aa1387037762d67c6414dde733e9e4fa47f0d`）の整理カード3規則は無変更。組み込み側で既存の `bt-soft` / `bt-soft-sm`、`bt-error` とテーマ変数を供給する。
- `src/client/locales/ja.js`（blob `5c675a05e477c6a2b6113f52551de3272056541d`）の整理済み集計と Undo、および原典の既存 `Saving…` を英日で使用する。原典 `hostText` と同じく、組み込み側が拒否理由を翻訳できる。原典に訳がない拒否理由はそのまま表示する。
- `src/host/memory-tidy.js:18,189–202,205–228`（blob `ab5658b6ba4c239b74e4153f637bcbdc12dbce1f`）と `src/host/memory.js:1874–1879` は、最新の整理を選び、対象ファイルの一致を確認し、バッチを全件復元してから最新ビューを返す。これらの保存処理は今回のUIへ複製しない。

## 組み込み時の契約

`EntriesTidyNote` は親が選んだ最新の `view.tidy`（または `null`）を Entries 先頭に描く。`scope` は `own | team | group`、`batch` は保存済み整理を指す不透明なID。`merged` / `moved` / `retired` はバッチ全体の集計。`items` は原典順の表示用テキストで、先頭20件まで表示する。ボタンは表示項目だけでなくバッチ全体を Undo する。

1. Undo クリックは折り畳みを変えず、`Saving…` と disabled を表示する。保留中の重複クリックは送信しない。
2. 成功時だけ `show(next)` を呼ぶ。`next` は対象の覚書パネルを保存後に読み直したビューで、Undo 済みバッチは含まない。別 scope に原典上の次の最新バッチがあれば、そのカードを閉じた状態で表示する。ビュー適用が成功表示で、独自の成功通知は足さない。
3. 拒否時は覚書と折り畳みを維持し、エラーを表示して Undo を再度押せるようにする。同じ owner・scope・batch を送る。新しい操作IDの生成はこの部品の責務ではない。
4. React が owner・scope・batch の切替または閉鎖を反映した時点で、古い結果は適用しない。退場アニメーションがある場合は閉鎖時に `active: false` にする。同じ owner の別パネル世代を同じ位置に表示する場合は、親がパネルを React `key` で区別する。`show` は現在の lease とビュー更新順を確認し、成功前に発行した古いポーリング応答を上書きに使わない。UI側で結果を捨てても、Runner で成立済みの変更は取り消さない。

共有 worktree の `memory-dialog.mjs::Entries` は現時点で tidy を描画せず、`MemoryDialog::change` は `memoryChange` 後に再取得する。`profile-panel.ts::serveMemory` はビューに tidy を投影せず、`MemoryPanel.history()` は tidy 行を除外する。一方 `PersonalMemory.restore()` は最新 tidy 行の全体復元を扱い、`draftTidy()` は項目を生成するが `PersonalMemory.tidy()` の現行ジャーナルに項目は保存されない。接続時は親が、権限・秘匿を守った scope 別の項目投影、最新選択、`batch` と `changeId` の対応、expected revision と安定した再送操作ID、応答消失後の結果照合、保存後ビューとポーリングの順序を確定する。表示用項目を `files` や `retired` の生データのまま渡さない。

## 証拠と残件

`runner/test/unit/bots/tidy-card-port.test.ts` は原典 `test/memory.test.js:2314–2357`（blob `60feff3e4de81cab91cde988a86f310ebad92701`）のデータを使う。React DOM の委譲クリックと合成ビューで、整理前・整理後・成功後の項目値、Pin と他 scope の値、20件上限、開閉、保存中の二重送信防止、拒否後の再試行、遅延結果の破棄を確認する。DOM fixture が `<summary>` の既定動作を模擬するため、ブラウザのネイティブ開閉・キー操作・フォーカス・描画は証拠に含めない。

この試験は L3（模擬UI）。元の保存試験を実行した証拠ではない。実Runnerでの最新選択、各ファイル・アーカイブの一括復帰、旧版・再起動・応答消失時の再送、認可と実配備競合、CEFでの表示や日本語・テーマ・狭い幅・キーボード操作は未検証。親の接続・独立監査・全体検収・正式反映の判断を残す。
