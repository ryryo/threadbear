import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const source = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

test("the Bots row opens a paired Group before its details, using a locator rather than inventory history", () => {
  const view = source("../../../Threadbear/DeviceBotsView.swift");
  assert.match(view, /selectedGroup = DeviceGroupTarget\(locator: locator, pairing: pairing\)/);
  assert.match(view, /\.navigationDestination\(item: \$selectedGroup\)/);
  assert.match(view, /DevicePairedGroupView\(locator: locator, pairing: pairing, draft: Binding\(/);
  const route = view.slice(view.indexOf("private struct DevicePairedGroupView"), view.indexOf("private struct DeviceBotStopTask"));
  assert.match(route, /\.navigationDestination\(isPresented: \$showDetails\)/);
  assert.match(route, /\.scrollPosition\(id: \$scrollID/);
  assert.match(route, /backend\.connectionStates\(\)/);
  assert.match(route, /scenePhase == \.active/);
  assert.match(route, /backend\.groupDetail\(locator: locator, requestId: requestId\)/);
  assert.match(route, /notesWorkspace\(for: locator, requestId: requestId, now: \.now\)/);
  assert.match(route, /DeviceBotNotes\(workspace: workspace, scope: scope, fromPairedGroup: true/);
  assert.doesNotMatch(route, /threadId|backend\.botWorkspaces\(/);
  assert.match(view, /DeviceBotGroupView\(workspace: workspace, group: group\)/);
});

test("the paired Group transport reads the exact locator and posts through the shared workspace mailbox", () => {
  const backend = source("../../Sources/ThreadbearKit/Backend.swift");
  assert.match(backend, /live\("phone:groupDetail"/);
  assert.match(backend, /"groupId": \.string\(locator\.groupId\), "requestId": \.string\(requestId\.uuidString\)/);
  assert.match(backend, /\.postToGroup\(groupId: locator\.groupId, text: submission\.text\)/);
  assert.match(backend, /operationId: submission\.operationId\.uuidString/);
});
