import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const view = readFileSync(new URL("../../../Threadbear/DeviceBotsView.swift", import.meta.url), "utf8");

test("legacy roster links and their mounted destinations survive negotiation without granting interim access", () => {
  assert.match(view, /switch groupCapability \{/);
  assert.match(view, /case \.legacy:[\s\S]*NavigationLink\(group\.title\)[\s\S]*let allowed = canUseGroupInventory && groupCapability == \.legacy[\s\S]*DeviceBotGroupView\(workspace: workspace, group: group\)[\s\S]*\.opacity\(allowed \? 1 : 0\)\s+\.disabled\(!allowed\)\s+\.accessibilityHidden\(!allowed\)/);
  assert.match(view, /groupCapabilityPending = capability == nil\s+if let capability \{ groupCapability = capability \}/);
  assert.match(view, /model.connected && !groupCapabilityPending && inventoryConnection == connection/);
});
