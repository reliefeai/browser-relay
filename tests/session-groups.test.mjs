import test from "node:test";
import assert from "node:assert/strict";
import {
  GROUP_COLORS,
  GROUP_TITLE_MAX,
  createSessionGroups,
  groupColor,
  groupTitle,
} from "../extension/session-groups.js";

// Minimal chrome surface: tabs and tabGroups with the call shape the module uses.
function fakeChrome(tabs) {
  const state = {
    calls: [],
    tabs: new Map(tabs.map((tab) => [tab.id, { groupId: -1, pinned: false, ...tab }])),
    groups: new Map(),
    nextGroup: 100,
  };
  const record = (entry) => state.calls.push(entry);
  const api = {
    storage: {
      local: {
        get: async (key) => {
          record({ type: "storage.get", key });
          return {};
        },
      },
    },
    tabs: {
      get: async (tabId) => {
        record({ type: "tabs.get", tabId });
        const tab = state.tabs.get(tabId);
        if (!tab) throw new Error(`No tab with id: ${tabId}`);
        return { id: tabId, ...tab };
      },
      group: async ({ tabIds, groupId }) => {
        record({ type: "tabs.group", tabIds, groupId });
        let id = groupId;
        if (id === undefined) {
          id = state.nextGroup++;
          state.groups.set(id, { title: "", color: "grey" });
        }
        for (const tabId of tabIds) state.tabs.get(tabId).groupId = id;
        return id;
      },
      ungroup: async (tabIds) => {
        record({ type: "tabs.ungroup", tabIds });
        for (const tabId of [tabIds].flat()) state.tabs.get(tabId).groupId = -1;
      },
    },
    tabGroups: {
      get: async (groupId) => {
        record({ type: "tabGroups.get", groupId });
        const group = state.groups.get(groupId);
        if (!group) throw new Error(`No group with id: ${groupId}`);
        return { id: groupId, ...group };
      },
      update: async (groupId, props) => {
        record({ type: "tabGroups.update", groupId, props });
        Object.assign(state.groups.get(groupId), props);
        return { id: groupId, ...state.groups.get(groupId) };
      },
    },
  };
  return { api, state };
}

const groupsOf = (state) => [...state.groups.values()];
const groupUpdates = (state) =>
  state.calls.filter((call) => call.type === "tabGroups.update");

test("group color and title are deterministic per session", () => {
  assert.equal(groupColor("task-a"), groupColor("task-a"));
  assert.ok(GROUP_COLORS.includes(groupColor("task-a")));
  const spread = new Set(
    ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k", "l"].map(groupColor),
  );
  assert.ok(spread.size > 1, "different sessions should not all share one color");
  assert.equal(groupTitle("task-a"), "task-a");
  assert.equal(groupTitle("task-a", "Checkout QA"), "Checkout QA");
  assert.equal(groupTitle("x".repeat(60)).length, GROUP_TITLE_MAX);
  assert.equal(groupTitle("", ""), "session");
});

test("claims in one window reuse the session group and keep its title", async () => {
  const { api, state } = fakeChrome([
    { id: 1, windowId: 10 },
    { id: 2, windowId: 10 },
  ]);
  const grouper = createSessionGroups({ api });

  await grouper.handle({ type: "claim", tabId: 1, sessionId: "task-a", label: "Checkout QA" });
  await grouper.handle({ type: "claim", tabId: 2, sessionId: "task-a", label: "Checkout QA" });

  const creates = state.calls.filter(
    (call) => call.type === "tabs.group" && call.groupId === undefined,
  );
  assert.equal(creates.length, 1, "one group per session and window");
  assert.equal(state.tabs.get(2).groupId, state.tabs.get(1).groupId);
  assert.deepEqual(groupsOf(state), [{ title: "Checkout QA", color: groupColor("task-a") }]);
  // Same session and tab again is a no-op, not a second group.
  await grouper.handle({ type: "claim", tabId: 1, sessionId: "task-a", label: "Checkout QA" });
  assert.equal(groupsOf(state).length, 1);
  assert.equal(groupUpdates(state).length, 1);
});

test("a new window gets its own group for the same session", async () => {
  const { api, state } = fakeChrome([
    { id: 1, windowId: 10 },
    { id: 2, windowId: 11 },
  ]);
  const grouper = createSessionGroups({ api });

  await grouper.handle({ type: "claim", tabId: 1, sessionId: "task-a" });
  await grouper.handle({ type: "claim", tabId: 2, sessionId: "task-a" });

  assert.equal(groupsOf(state).length, 2);
  assert.notEqual(state.tabs.get(1).groupId, state.tabs.get(2).groupId);
});

test("release ungroups only the tab still sitting in the group we made", async () => {
  const { api, state } = fakeChrome([
    { id: 1, windowId: 10 },
    { id: 2, windowId: 10 },
  ]);
  const grouper = createSessionGroups({ api });
  await grouper.handle({ type: "claim", tabId: 1, sessionId: "task-a" });
  await grouper.handle({ type: "claim", tabId: 2, sessionId: "task-a" });

  // The user drags tab 2 into their own group.
  state.tabs.get(2).groupId = 999;
  await grouper.handle({ type: "release", tabId: 1 });
  await grouper.handle({ type: "release", tabId: 2 });

  const ungrouped = state.calls
    .filter((call) => call.type === "tabs.ungroup")
    .map((call) => call.tabIds);
  assert.deepEqual(ungrouped, [1]);
  assert.equal(state.tabs.get(2).groupId, 999);
});

test("handoff moves the tab into the receiver's group", async () => {
  const { api, state } = fakeChrome([{ id: 1, windowId: 10 }]);
  const grouper = createSessionGroups({ api });

  await grouper.handle({ type: "claim", tabId: 1, sessionId: "alice" });
  await grouper.handle({ type: "release", tabId: 1 });
  await grouper.handle({ type: "claim", tabId: 1, sessionId: "bob" });

  const current = state.tabs.get(1).groupId;
  const group = groupsOf(state).find((item) => item.title === "bob");
  assert.ok(group, "receiver gets its own group");
  assert.equal(state.tabs.get(1).groupId, current);
  assert.notEqual(current, -1);
  assert.equal(current, [...state.groups.entries()].find(([, item]) => item === group)[0]);
});

test("stopping a session ungroups its tabs but leaves other sessions alone", async () => {
  const { api, state } = fakeChrome([
    { id: 1, windowId: 10 },
    { id: 2, windowId: 10 },
  ]);
  const grouper = createSessionGroups({ api });
  await grouper.handle({ type: "claim", tabId: 1, sessionId: "alice" });
  await grouper.handle({ type: "claim", tabId: 2, sessionId: "bob" });
  const bobGroup = state.tabs.get(2).groupId;

  // Sessions emits one release per tab it drops, which is what stop() does.
  await grouper.handle({ type: "release", tabId: 1 });

  assert.equal(state.tabs.get(1).groupId, -1);
  assert.equal(state.tabs.get(2).groupId, bobGroup);
});

test("pinned tabs, unknown tabs and tabGroups errors are swallowed", async () => {
  const { api, state } = fakeChrome([
    { id: 1, windowId: 10, pinned: true },
    { id: 2, windowId: 10 },
    { id: 3, windowId: 10 },
  ]);
  const logged = [];
  const grouper = createSessionGroups({ api, log: (line) => logged.push(line) });

  await grouper.handle({ type: "claim", tabId: 1, sessionId: "task-a" });
  assert.equal(state.tabs.get(1).groupId, -1);
  assert.equal(logged.length, 0);

  await assert.doesNotReject(grouper.handle({ type: "claim", tabId: 2, sessionId: "task-a" }));
  api.tabGroups.update = async () => {
    throw new Error("tabGroups unavailable");
  };
  await assert.doesNotReject(grouper.handle({ type: "claim", tabId: 3, sessionId: "task-b" }));
  assert.ok(logged.some((line) => /tabGroups unavailable/.test(line)));
  await assert.doesNotReject(grouper.handle({ type: "release", tabId: 2 }));
  await assert.doesNotReject(grouper.handle({ type: "forget", tabId: 2 }));
});

test("the groupSessionTabs setting off makes no chrome calls at all", async () => {
  const { api, state } = fakeChrome([{ id: 1, windowId: 10 }]);
  const grouper = createSessionGroups({ api, enabled: () => false });

  await grouper.handle({ type: "claim", tabId: 1, sessionId: "task-a" });
  await grouper.handle({ type: "claim", tabId: 1, sessionId: "task-a", label: "x" });
  await grouper.handle({ type: "release", tabId: 1 });
  await grouper.handle({ type: "forget", tabId: 1 });

  assert.deepEqual(state.calls, []);
  assert.equal(groupsOf(state).length, 0);
});

test("a cached group that no longer exists is recreated", async () => {
  const { api, state } = fakeChrome([
    { id: 1, windowId: 10 },
    { id: 2, windowId: 10 },
  ]);
  const grouper = createSessionGroups({ api });
  await grouper.handle({ type: "claim", tabId: 1, sessionId: "task-a" });
  // The user closes the group (tab 1 leaves it), so the id becomes stale.
  state.groups.delete(state.tabs.get(1).groupId);
  state.tabs.get(1).groupId = -1;

  await grouper.handle({ type: "claim", tabId: 2, sessionId: "task-a" });

  assert.equal(groupsOf(state).length, 1);
  assert.notEqual(state.tabs.get(2).groupId, -1);
});

test("a tab already in the person's own group is left where it is", async () => {
  const { api, state } = fakeChrome([{ id: 7, windowId: 1, groupId: 55 }]);
  const groups = createSessionGroups({ api });
  await groups.claim({ tabId: 7, sessionId: "agent-a" });
  assert.equal(state.tabs.get(7).groupId, 55);
  assert.equal(state.calls.some((call) => call.type === "tabs.group"), false);
  await groups.release(7);
  assert.equal(state.tabs.get(7).groupId, 55);
  assert.equal(state.calls.some((call) => call.type === "tabs.ungroup"), false);
});
