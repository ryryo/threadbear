import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const source = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

test("Thread Bot detail presents over the existing Thread and watches its socket and foreground", () => {
  const view = source("../../../Threadbear/ThreadView.swift");
  assert.match(view, /\.fullScreenCover\(item: \$botDetailSheet\)/);
  assert.match(view, /backend\.connectionStates\(\)/);
  assert.match(view, /scenePhase == \.active/);
  assert.match(view, /model\.connection/);
  assert.match(view, /PhoneThreadBotSelection\.resolve\(/);
  assert.match(view, /Task\.sleep\(for: \.seconds\(remaining\)\)/);
});

test("Thread Bot detail uses only the exact read-only subscription", () => {
  const backend = source("../../Sources/ThreadbearKit/Backend.swift");
  assert.match(backend, /live\("phone:threadBotDetail", \[\s*"threadId": \.string\(threadId\), "requestId": \.string\(requestId\.uuidString\),\s*\], as: PhoneThreadBotDetail\.self\)/);
});
