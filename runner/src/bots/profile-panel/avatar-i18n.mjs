import upstreamJapanese from './profile-ja.json' with { type: 'json' };

const japanese = {
  ...upstreamJapanese,
  Add: '追加',
  Cancel: 'キャンセル',
  Edit: '編集',
  'just now': 'たった今',
  'Bot created': 'Botを作成しました',
  'Retry the previous creation before changing its settings.': '設定を変更する前に、前回の作成を再試行してください。',
  'Pick a chat': '会話を選択',
  'Review latest and keep my changes': '最新の内容を確認して編集を続ける',
  'Run requested': '実行を依頼済み',
  'Runner time zone': 'Runnerのタイムゾーン',
  Scheduled: '予約済み',
  'Scheduling is unavailable on this Runner.': 'このRunnerでは予約を利用できません。',
  'This task changed while you were editing.': '編集中にこのタスクが変更されました。',
  'This task no longer exists.': 'このタスクは削除されました。',
  'Model for new conversations': '新しい会話で使うモデル',
  'Working folder': '作業フォルダ',
  Folder: 'フォルダ',
  'Choose a folder…': 'フォルダを選択…',
  Privacy: 'プライバシー',
  Private: '非公開',
  'Private work folder': '非公開の作業フォルダ',
  'A private Bot has a dedicated folder.': '非公開Botは専用フォルダを使います。',
  'Set private work folder': '非公開の作業フォルダを設定',
  'Permission limit': '権限の上限',
  Plan: 'プラン',
  'Ask before edits': '編集前に確認',
  Auto: '自動',
  'Full access': 'フルアクセス',
  "Management grants for {name}": "{name}の管理権限",
  "Grants saved.": "権限を保存しました。",
  "Create Bots": "Botの作成",
  "Edit Bots": "Botの編集",
  "Stop Bots": "Botの停止",
  "Create Groups": "グループの作成",
  "Manage Groups": "グループの管理",
  "Allow {operation}": "{operation}を許可",
  "Maximum number": "最大件数",
  "Bot template": "Botテンプレート",
  "Template name": "テンプレート名",
  "Add template": "テンプレートを追加",
  "Remove template": "テンプレートを削除",
  "Bots this Chief can edit": "編集できるBot",
  "Fields this Chief can change": "変更できる項目",
  "Bots this Chief can stop": "停止できるBot",
  "Bots this Chief can add": "追加できるBot",
  "Templates from the same request": "同じ依頼で作成したBotのテンプレート",
  "Groups this Chief can manage": "管理できるグループ",
  "Account": "アカウント",
  "Effort": "思考の深さ",
  "plan": "プラン",
  "ask": "確認",
  "auto": "自動",
  "full": "フルアクセス",
  Sidebar: 'サイドバー',
  'Kept above the other chats.': 'ほかのチャットより上に表示します。',
  'Hide from sidebar': 'サイドバーから隠す',
  'Search still finds it.': '検索では引き続き見つかります。',
  Manage: '管理',
  'Archive {name}?': '{name}をアーカイブしますか？',
  'Archive Bot': 'Botをアーカイブ',
  'Its chats are archived.': '会話はアーカイブに残ります。',
  'Bot archived. Its conversations are kept.': 'Botをアーカイブしました。会話は残ります。',
  'Use Runner defaults': 'ランナーのデフォルトを使う',
  Pin: 'ピン留め',
  Unpin: 'ピン留めを解除',
  'Pending proposals': '保留中の提案',
  'No pending memory proposals.': '保留中の覚書の提案はありません。',
  'Refresh proposals': '提案を更新',
  'Previous note: {text}': '変更前の覚書: {text}',
  'Edit proposed note': '提案された覚書を編集',
  'Edit and accept': '編集して承認',
  Accept: '承認',
  Reject: '却下',
  'Only when needed': '必要なときだけ',
  'Every conversation': '毎回の会話で使う',
  'Move to…': '移動先を選ぶ…',
  'Tidied: {merged} merged, {moved} moved, {retired} archived': '整理完了: {merged} 件統合、{moved} 件移動、{retired} 件アーカイブ',
};

export const language = new URLSearchParams(globalThis.location?.search).get('lang') === 'ja' ? 'ja' : 'en';
export const dateLocale = () => language === 'ja' ? 'ja-JP' : 'en-US';
export const t = (text, fields = {}) => (language === 'ja' ? japanese[text] ?? text : text)
  .replace(/\{(\w+)\}/g, (slot, field) => fields[field] ?? slot);

// Avatar errors from DS-Bot's HOST_ERRORS_JA.
const avatarErrors = [
  [/^The avatar library holds at most (\d+) photos\.$/, 'アバターライブラリには最大 $1 枚まで写真を保存できます。'],
  [/^The avatar must be a PNG, JPEG, WebP, or GIF image\. Use a square image; 256x256 is recommended\.$/, 'アバターは PNG、JPEG、WebP、または GIF 画像にしてください。正方形の画像（256x256 推奨）を使用してください。'],
  [/^The avatar image is too large: .+$/, 'アバター画像のサイズが大きすぎます'],
];

export function hostText(message) {
  if (language === 'en') return message;
  if (Object.hasOwn(japanese, message)) return t(message);
  const match = avatarErrors.find(([pattern]) => pattern.test(message));
  return match ? message.replace(...match) : message;
}
