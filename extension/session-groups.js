// Chrome tab groups per managed session, so a person can see which agent or
// task owns which tabs. Best-effort: any tabGroups failure is logged and
// swallowed, and the lease result never depends on it.

export const GROUP_COLORS = [
  "grey",
  "blue",
  "red",
  "yellow",
  "green",
  "pink",
  "purple",
  "cyan",
  "orange",
];
export const GROUP_TITLE_MAX = 32;
export const GROUP_SETTING_KEY = "groupSessionTabs";

export function groupColor(sessionId) {
  let hash = 0;
  for (const char of String(sessionId || ""))
    hash = (hash * 31 + char.codePointAt(0)) >>> 0;
  return GROUP_COLORS[hash % GROUP_COLORS.length];
}

export function groupTitle(sessionId, label) {
  const text = String(label || sessionId || "").trim();
  return text.slice(0, GROUP_TITLE_MAX) || "session";
}

export async function groupingEnabled(api) {
  try {
    const stored = await api.storage.local.get(GROUP_SETTING_KEY);
    return stored?.[GROUP_SETTING_KEY] !== false;
  } catch {
    return true;
  }
}

export function createSessionGroups({
  api = globalThis.chrome,
  enabled = () => groupingEnabled(api),
  log = () => {},
} = {}) {
  const groups = new Map(), // `${sessionId}\0${windowId}` -> groupId we made
    tracked = new Map(); // tabId -> { sessionId, groupId } we moved there
  let chain = Promise.resolve();

  const keyFor = (sessionId, windowId) => `${sessionId}\u0000${windowId}`;
  const safe = async (step, run) => {
    try {
      if (!(await enabled())) return undefined;
      return await run();
    } catch (error) {
      log(`session-groups: ${step} failed: ${error?.message || error}`);
      return undefined;
    }
  };
  // Serialized so two claims for one session cannot race into two groups.
  const serial = (step, run) => {
    chain = chain.then(() => safe(step, run));
    return chain;
  };

  async function claim({ tabId, sessionId, label }) {
    return serial("claim", async () => {
      if (!sessionId) return;
      const tab = await api.tabs.get(tabId);
      if (!tab || tab.pinned) return;
      // Leave tabs the person already grouped themselves where they are.
      const ours = new Set(groups.values());
      if (tab.groupId !== undefined && tab.groupId !== -1 && !ours.has(tab.groupId)) return;
      const key = keyFor(sessionId, tab.windowId);
      let groupId = groups.get(key);
      if (groupId !== undefined) {
        try {
          await api.tabGroups.get(groupId);
        } catch {
          groups.delete(key);
          groupId = undefined;
        }
      }
      if (groupId === undefined) {
        groupId = await api.tabs.group({ tabIds: [tabId] });
        groups.set(key, groupId);
        await api.tabGroups.update(groupId, {
          title: groupTitle(sessionId, label),
          color: groupColor(sessionId),
        });
      } else if (tab.groupId !== groupId) {
        await api.tabs.group({ tabIds: [tabId], groupId });
      }
      tracked.set(tabId, { sessionId, groupId });
    });
  }

  async function release(tabId) {
    return serial("release", async () => {
      const entry = tracked.get(tabId);
      tracked.delete(tabId);
      if (!entry) return;
      const tab = await api.tabs.get(tabId);
      // Only ungroup tabs still sitting in the group this module created.
      if (tab && tab.groupId === entry.groupId)
        await api.tabs.ungroup(tabId);
    });
  }

  function forget(tabId) {
    tracked.delete(tabId);
  }

  function handle(event) {
    if (event?.type === "claim") return claim(event);
    if (event?.type === "release") return release(event.tabId);
    if (event?.type === "forget") {
      forget(event.tabId);
      return Promise.resolve();
    }
    return Promise.resolve();
  }

  return { handle, claim, release, forget };
}
