# 原典Task Islandの移植

`bot-tasks.mjs` はDS-Botの `TaskIslandPod`、`TaskIslandPanel`、`TaskReaderView` を使う。 `task-styles.mjs` の `TASKS_CSS` はプロフィール資産のビルドで `task-island.css` に出力する。 `TaskIslandLocale` が原典の英語・日本語の表示を担当する。

Threadbear側の `task-conversation.browser.mjs` が会話のTaskと承認カードを部品に渡す。Runnerの `task-conversation-panel.ts` が表示データを作り、同じ会話のTaskに対して既存の承認、追加指示、停止、結果の経路を使う。全文表示には実行Threadの保存履歴を使う。権限と配信の契約は [Botプロトコル](../../../../../docs/protocol/bots.md#background-bot-tasks) に記載する。

原典はDS-Bot `d104d9ca18d69a35460f14e15dff4d553181433a` の `ds-bot/src/client/{bot-tasks,goal,styles}.js`、`ds-bot/src/client/locales/ja.js` と `app/ui/src/primitives.js`。Apache-2.0の帰属は [LICENSE](../../../../../third_party/dsbot/LICENSE) と [NOTICE](../../../../../third_party/dsbot/NOTICE) を参照。
