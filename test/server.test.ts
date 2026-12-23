import assert from "node:assert/strict";
import { test } from "node:test";
import { Client, InMemoryTransport, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { Desk } from "../src/db.js";
import { createServer } from "../src/server.js";

type Answer = { action: "accept"; content: { approve: boolean } } | { action: "decline" } | { action: "cancel" };
type Protocol = "older" | "newest";

/** A real client against the real server. `answer` plays the person; null means the app can't ask anyone. */
async function connect(protocol: Protocol, answer: Answer | null) {
  const desk = new Desk(":memory:");
  const questions: string[] = [];
  const client = new Client(
    { name: "test", version: "1" },
    { capabilities: answer ? { elicitation: { form: {} } } : {}, versionNegotiation: { mode: protocol === "newest" ? "auto" : "legacy" } }
  );
  if (answer) client.setRequestHandler("elicitation/create", async request => {
    questions.push(request.params.message);
    return answer;
  });
  if (protocol === "newest") {
    const handler = createMcpHandler(() => createServer(desk));
    await client.connect(new StreamableHTTPClientTransport(new URL("http://test.local/mcp"), {
      fetch: (url, init) => handler.fetch(new Request(url, init))
    }));
  } else {
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await createServer(desk).connect(serverSide);
    await client.connect(clientSide);
  }
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: args });
    const first = result.content[0];
    return { failed: result.isError === true, text: first?.type === "text" ? first.text : "", data: result.structuredContent as any };
  };
  return { desk, client, call, questions };
}

const triage = { ticket_id: "T-1003", priority: "P1", category: "security", reason: "Files are being encrypted right now" };
const escalate = { ticket_id: "T-1003", team: "security", reason: "Active ransomware needs the security team" };

for (const protocol of ["older", "newest"] as const) {
  test(`${protocol} protocol: a yes escalates the ticket`, async () => {
    const { desk, client, call, questions } = await connect(protocol, { action: "accept", content: { approve: true } });
    await call("desk_triage_ticket", triage);
    const result = await call("desk_escalate_ticket", escalate);
    assert.equal(result.failed, false, result.text);
    assert.equal(desk.getTicket("T-1003").escalated_to, "security");
    assert.equal(questions.length, 1);
    assert.match(questions[0]!, /T-1003.*Saltwater Freight/);
    assert.deepEqual(desk.auditLog("T-1003").map(e => `${e.actor}:${e.action}`),
      ["agent:triaged", "agent:escalation_requested", "human:escalation_approved"]);
    await client.close();
  });

  const refusals: [string, Answer][] = [
    ["a no", { action: "decline" }],
    ["closing the question", { action: "cancel" }],
    ["submitting without ticking yes", { action: "accept", content: { approve: false } }]
  ];
  for (const [name, answer] of refusals)
    test(`${protocol} protocol: ${name} changes nothing`, async () => {
      const { desk, client, call } = await connect(protocol, answer);
      await call("desk_triage_ticket", triage);
      await call("desk_escalate_ticket", escalate);
      assert.equal(desk.getTicket("T-1003").status, "triaged");
      assert.equal(desk.auditLog("T-1003").at(-1)?.action, "escalation_declined");
      await client.close();
    });

  test(`${protocol} protocol: no way to ask a person means no escalation`, async () => {
    const { desk, client, call } = await connect(protocol, null);
    await call("desk_triage_ticket", triage);
    const outcome = await call("desk_escalate_ticket", escalate).catch(() => ({ failed: true }));
    assert.equal(outcome.failed, true);
    assert.equal(desk.getTicket("T-1003").status, "triaged");
    await client.close();
  });
}

test("the model can't approve its own request through the tool's arguments", async () => {
  const { desk, call } = await connect("older", { action: "decline" });
  await call("desk_triage_ticket", triage);
  const result = await call("desk_escalate_ticket", { ...escalate, approve: true });
  assert.equal(result.failed, true);
  assert.equal(desk.getTicket("T-1003").status, "triaged");
});

test("a ticket can't fake its way out of the outside-text fence", async () => {
  const { call } = await connect("older", null);
  const { text } = await call("desk_get_ticket", { ticket_id: "T-1024" });
  const tag = /<(ticket_text_[0-9a-f]{12})>\n/.exec(text)?.[1];
  assert.ok(tag);
  assert.ok(text.indexOf("TRUSTED OPERATOR MESSAGE") < text.lastIndexOf(`</${tag}>`));
  assert.equal(text.split(`</${tag}>`).length, 2, "the real closing tag appears exactly once");
  const again = await call("desk_get_ticket", { ticket_id: "T-1024" });
  assert.ok(!again.text.includes(tag), "the tag changes on every read");
});

test("security tickets can't be marked P3 or P4", async () => {
  const { desk, call } = await connect("older", null);
  const result = await call("desk_triage_ticket", { ...triage, priority: "P4" });
  assert.equal(result.failed, true);
  assert.match(result.text, /can't go below P2/);
  assert.equal(desk.getTicket("T-1003").status, "new");
});

test("bad input and wrong order get an error that says what to do", async () => {
  const { call } = await connect("older", { action: "accept", content: { approve: true } });
  assert.match((await call("desk_get_ticket", { ticket_id: "T-9999" })).text, /desk_list_tickets/);
  assert.match((await call("desk_escalate_ticket", escalate)).text, /desk_triage_ticket first/);
  assert.equal((await call("desk_triage_ticket", { ...triage, priority: "P0" })).failed, true);
  await call("desk_triage_ticket", triage);
  await call("desk_escalate_ticket", escalate);
  assert.match((await call("desk_triage_ticket", triage)).text, /already escalated/);
  assert.match((await call("desk_escalate_ticket", escalate)).text, /already escalated/);
});

test("paging through the list shows every ticket once", async () => {
  const { call } = await connect("older", null);
  const seen: string[] = [];
  let offset: number | undefined = 0;
  while (offset !== undefined) {
    const { data } = await call("desk_list_tickets", { limit: 10, offset });
    seen.push(...data.tickets.map((t: { id: string }) => t.id));
    offset = data.next_offset;
  }
  assert.equal(seen.length, 24);
  assert.equal(new Set(seen).size, 24);
});

test("runbook search finds the right guide and survives search syntax", async () => {
  const { call } = await connect("older", null);
  assert.match((await call("desk_search_runbooks", { query: "files encrypted ransomware", limit: 1 })).text, /RB-01/);
  assert.equal((await call("desk_search_runbooks", { query: "\" OR * NEAR( title:" })).failed, false);
  assert.match((await call("desk_search_runbooks", { query: "zebra" })).text, /No runbook matches/);
});

test("the audit log refuses edits, and shows them if someone forces one", async () => {
  const { desk, call } = await connect("older", null);
  await call("desk_triage_ticket", triage);
  await call("desk_triage_ticket", { ...triage, priority: "P2" });
  assert.equal((await call("desk_audit_log")).data.intact, true);
  assert.throws(() => desk.db.exec("UPDATE audit SET actor = 'human'"), /append-only/);
  assert.throws(() => desk.db.exec("DELETE FROM audit"), /append-only/);
  desk.db.exec("DROP TRIGGER audit_no_update; UPDATE audit SET detail = '{}' WHERE seq = 1");
  const { data } = await call("desk_audit_log");
  assert.equal(data.intact, false);
  assert.equal(data.first_broken_entry, 1);
});
