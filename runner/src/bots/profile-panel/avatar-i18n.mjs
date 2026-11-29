import japanese from './profile-ja.json' with { type: 'json' };

const runnerMessages = {
  'The current memory tidy changed.': '覚書の整理結果が更新されました。',
  'This tidy is not the latest one for these notes': 'この覚書の最新の整理だけを元に戻せます。',
  'A file changed after the tidy': '整理後に覚書が変更されたため、まとめて元に戻せません。',
};

export const language = new URLSearchParams(globalThis.location?.search).get('lang') === 'ja' ? 'ja' : 'en';
export const dateLocale = () => language === 'ja' ? 'ja-JP' : 'en-US';
export const t = (text, fields = {}) => (language === 'ja' ? japanese[text] ?? runnerMessages[text] ?? text : text)
  .replace(/\{(\w+)\}/g, (slot, field) => fields[field] ?? slot);

// Avatar errors from DS-Bot's HOST_ERRORS_JA.
const avatarErrors = [
  [/^The avatar library holds at most (\d+) photos\.$/, 'アバターライブラリには最大 $1 枚まで写真を保存できます。'],
  [/^The avatar must be a PNG, JPEG, WebP, or GIF image\. Use a square image; 256x256 is recommended\.$/, 'アバターは PNG、JPEG、WebP、または GIF 画像にしてください。正方形の画像（256x256 推奨）を使用してください。'],
  [/^The avatar image is too large: .+$/, 'アバター画像のサイズが大きすぎます'],
];

export function hostText(message) {
  if (language === 'en') return message;
  if (Object.hasOwn(japanese, message) || Object.hasOwn(runnerMessages, message)) return t(message);
  const match = avatarErrors.find(([pattern]) => pattern.test(message));
  return match ? message.replace(...match) : message;
}
