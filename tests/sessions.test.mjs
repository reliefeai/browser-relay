import test from "node:test";
import assert from "node:assert/strict";
import { createSessions, requestSessionId } from "../extension/sessions.js";
import { createTaskQueue, pause } from "../extension/tasks.js";

test("legacy tab commands accept the owning session and still block other clients", () => {
  const s = createSessions();
  s.claim("t_OWNER", "alice");
  const guard = (tabId, body, query = new URLSearchParams()) =>
    s.check(tabId, requestSessionId(body, query));

  // The owner may keep using eval/click/navigate/screenshot/... after claiming,
  // whether the session id arrives in a POST body or a GET query string.
  for (const [body, query] of [
    [{ sessionId: "alice" }, new URLSearchParams()],
    [{}, new URLSearchParams("sessionId=alice")],
  ])
    assert.doesNotThrow(() => guard("t_OWNER", body, query));
  assert.throws(() => guard("t_OWNER", { sessionId: "bob" }), {
    code: "tab_claimed",
  });
  assert.throws(() => guard("t_OWNER", {}), { code: "tab_claimed" });
  // Unclaimed tabs keep working for clients that name no session at all.
  assert.equal(guard("t_FREE", {}), undefined);
  s.release("t_OWNER", "alice");
});

test("requestSessionId prefers the JSON body, then the query string", () => {
  const query = new URLSearchParams("sessionId=from-query");
  assert.equal(requestSessionId({ sessionId: "from-body" }, query), "from-body");
  assert.equal(requestSessionId({}, query), "from-query");
  assert.equal(requestSessionId(undefined, undefined), undefined);
  assert.equal(requestSessionId({ sessionId: "" }, new URLSearchParams()), undefined);
});
test("session events mirror claim, handoff, release and stop for tab grouping", () => {
  const events = [];
  const s = createSessions({ onEvent: (event) => events.push(event) });
  s.claim("t_A", "alice", { label: "task one" });
  s.claim("t_A", "alice", { label: "task one" });
  s.handoff("t_A", "alice", "bob");
  s.stop("bob");
  s.forget("t_GONE");

  assert.deepEqual(
    events.map((event) => event.type),
    ["claim", "release", "claim", "release", "forget"],
  );
  assert.equal(events[0].label, "task one");
  assert.equal(events[2].sessionId, "bob");
  assert.equal(events[2].label, "task one");
});

test("leases reject competing and anonymous clients, transfer ownership and keep created-tab provenance", () => {
  const s = createSessions();
  s.claim("a", "alice", { created: true });
  assert.throws(() => s.check("a", "bob"), { code: "tab_claimed" });
  assert.throws(() => s.check("a"), { code: "tab_claimed" });
  const next = s.handoff("a", "alice", "bob");
  assert.equal(next.created, true);
  assert.equal(next.sessionId, "bob");
  assert.throws(() => s.release("a", "alice"), { code: "tab_claimed" });
  s.release("a", "bob");
  assert.equal(s.list().length, 0);
});
test("heartbeats renew leases; expiry cancels pending work and cannot silently revive the session", async () => {
  let time = 0;
  const q = createTaskQueue();
  const s = createSessions({
    now: () => time,
    ttlMs: 100,
    cancelTab: q.cancelTab,
    cancelSession: q.cancelSession,
    active: q.active,
  });
  s.claim("a", "alice");
  const job = q.start(
    "a",
    (_, signal) => pause(10000, signal),
    20000,
    undefined,
    "alice",
  );
  await new Promise((r) => setTimeout(r, 1));
  time = 80;
  s.touch("alice");
  time = 120;
  s.sweep();
  assert.equal(s.list().length, 1);
  assert.throws(() => s.handoff("a", "alice", "bob"), { code: "tab_busy" });
  time = 241;
  s.sweep();
  assert.equal((await job.done).error.code, "session_expired");
  assert.equal(s.list().length, 0);
  assert.throws(() => s.claim("a", "alice"), { code: "session_expired" });
  s.claim("a", "new-alice");
});

test('remote focus keeps its transport and disconnect stops only remote leases',async()=>{
 const {createAutomation}=await import('../extension/automation.js');
 const executor=createAutomation({
  resolveTab:async id=>id==='t_AAAAAAAAAA'?1:2,
  focusTab:async()=>{},
  send:async()=>({result:{value:{url:'https://fixture.test',viewport:{width:800,height:600},readyState:'complete'}}}),
 });
 await executor.request('POST','/api/tabs/claim',{tabId:'t_BBBBBBBBBB',sessionId:'local-reader'},'local');
 await executor.request('POST','/api/tabs/focus',{tabId:'t_AAAAAAAAAA',sessionId:'remote-reader',observe:'none'},'remote');
 executor.disconnect('remote');
 assert.deepEqual(executor.sessions.list().map(c=>c.sessionId),['local-reader']);
 await assert.rejects(()=>executor.request('POST','/api/sessions',{sessionId:'remote-reader',action:'heartbeat'},'remote'),{code:'extension_disconnected'});
 assert.equal((await executor.request('POST','/api/sessions',{sessionId:'local-reader',action:'heartbeat'},'local')).ok,true);
 executor.disconnect('local');
});
