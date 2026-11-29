import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const view = readFileSync(new URL("../../../Threadbear/DeviceBotsView.swift", import.meta.url), "utf8");
const bots = view.slice(0, view.indexOf("private struct DeviceBotsConnection"));
const details = view.slice(view.indexOf("private struct DevicePairedGroupDetails"), view.indexOf("private struct DeviceBotStopTask"));

test("a fresh authorized Group note editor remounts against the same exact draft owner", () => {
  assert.match(details, /\.id\(access.requestId\)/, "the editor intentionally remounts");
  assert.match(bots, /@State private var groupNoteDrafts = PhoneGroupNoteDrafts\(\)/,
    "the draft must outlive the editor and Group route; a fresh @State in the editor loses it on reconnect");
  assert.match(bots, /notes: groupNoteDrafts/);
  assert.match(details, /if let workspace = access\.memory\(\), let scope = workspace\.notes\.first/);
  assert.match(details, /group: locator, pairing: pairing, notes: notes/);
  assert.match(details, /currentMemory: access\.memory/);
});

test("paired notes require live clearance and keep mailbox effects in the request-scoped task", () => {
  const editor = view.slice(view.indexOf("private struct DevicePairedGroupNotes:"), view.indexOf("private struct DeviceBotStopTask"));
  assert.match(editor, /case \.checking/);
  assert.match(editor, /backend\.botNoteErasures\(\[target\]\)/);
  assert.match(editor, /\.task\(id: receipt\)/);
  assert.match(editor, /notes\.settle\(.*current: current\)/);
  assert.doesNotMatch(editor, /registerBotNoteDraft|PhoneBotNoteDraft\.persist|UserDefaults\.standard\.(data|set)/);
});
