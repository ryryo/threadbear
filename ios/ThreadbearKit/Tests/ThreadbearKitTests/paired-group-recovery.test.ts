import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const source = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
const view = source("../../../Threadbear/DeviceBotsView.swift");

test("the paired Group composer uses the guarded mailbox watch and model-owned edit permission", () => {
  const composer = view.slice(view.indexOf("private struct DevicePairedGroupView"), view.indexOf("private struct DeviceGroupAccess"));
  assert.match(composer, /PhoneGroupPostDraft\.follow\(/);
  assert.match(composer, /\.disabled\(busy \|\| !draft\.canEdit\)/);
  assert.match(composer, /access\.current\(\) != nil/);
});

test("inventory renegotiates on socket changes and selected read routes remain exact after replacement", () => {
  assert.match(view, /PhoneGroupCapability\.follow\(/);
  assert.match(view, /selectedGroup == target/);
  const gate = view.slice(view.indexOf("private struct DeviceGroupGate"), view.indexOf("private struct DevicePairedGroupDetails"));
  assert.match(gate, /read\?\.state\.receive\(reply, now: \.now\)/);
  assert.match(gate, /read\.state\.accessId == accessId/);
  assert.doesNotMatch(gate, /guard reply\.preview[^\n]*break/);
});
