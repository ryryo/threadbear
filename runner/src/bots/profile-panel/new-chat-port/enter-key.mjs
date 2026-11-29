// Adapted from DS-Bot d104d9ca18d69a35460f14e15dff4d553181433a, ds-bot/src/client/enter-key.js.
// Copyright 2026 Fei2411 and the DS Bot contributors. Apache-2.0.
// Threadbear: kept the shared Enter preference and IME guard; the DSH composer insertion path is not used by NewChat.
// Enter submits only while the preference sends on Enter; off, a plain Enter is the
// field's own newline and only the send button submits. Before the roster answers,
// the snapshot's prefs come from the window's cache, so a saved `false` already holds.
export const sendsOnEnter = prefs => prefs?.enterToSend !== false

// Safari/Chromium fire keyCode === 229 on the closing Enter of a CJK IME composition
// even when isComposing has already flipped false.
export const isImeComposing = event => Boolean(
  event?.isComposing || event?.nativeEvent?.isComposing || event?.keyCode === 229 || event?.nativeEvent?.keyCode === 229,
)
