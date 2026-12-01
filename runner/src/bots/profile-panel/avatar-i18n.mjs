import upstreamJapanese from './profile-ja.json' with { type: 'json' };

const japanese = {
  ...upstreamJapanese,
  'Model for new conversations': '新しい会話で使うモデル',
  'Use Runner defaults': 'ランナーのデフォルトを使う',
  Pin: 'ピン留め',
  Unpin: 'ピン留めを解除',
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
