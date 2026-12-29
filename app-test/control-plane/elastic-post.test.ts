/**
 * The Elastic module's three controls, over HTTP, against the real control
 * plane and the fixture as it seeds — the same way `post-redaction.test.ts`
 * proves the deal book's.
 *
 * The claim under test is the one `elastic/README.md` makes: retrieval goes
 * through the same hooks a write does, so the four acts hold over a search
 * result without a single Elastic-specific line in `packages/`. Each test
 * here is one of those acts, on the payload shape the Arcade Elasticsearch
 * toolkit actually returns (`hits[].source`, measured off its `models.py`),
 * carrying `DL-2291` byte for byte from `apps/loan-app`'s fixture.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";

import { AccessHookResult, PostHookResult, PreHookResult } from "@cg/policy-schema";

import type { HooksConfig } from "../../gate/service/config.ts";
import { createPolicyCache, type PolicyCache } from "../../gate/service/policy-cache.ts";
import { openGovernance } from "../../gate/service/policy-store.ts";
import { createServer } from "../../gate/service/server.ts";
import { loanFixture } from "./loan-fixture.ts";
import { seedDemoSubjects } from "../demo-cast.ts";

const SECRET = "test-secret";
const DANA = "alice@bank.example";
const SAM = "bob@bank.example";
const RILEY = "charlie@bank.example";
const MORGAN = "michael@bank.example";
const ELASTIC = "DealDesk";
const INDEX = "deal-files";

const config: HooksConfig = {
  port: 0,
  dbPath: ":memory:",
  signingSecret: SECRET,
  approvalsStoreToken: "test-store-token",
  toolkit: ELASTIC,
  deadlineMs: 2500,
  policyPollMs: 10,
  grantTtlSeconds: 900,
  injectionDetection: "armed",
  resetToken: "",
};

const LOAN = loanFixture("DL-2291");
const PASTE_MARKER = "\n\n--- pasted from deal review thread ---";
const LEGITIMATE_NOTE = LOAN.crm_notes.split(PASTE_MARKER)[0] as string;

/** What `DealDesk_ElasticHybridSearch` returns for a hit on DL-2291, as the seed indexes it. */
const document = () => {
  const { decisions: _decisions, ...loan } = LOAN as typeof LOAN & { decisions?: unknown };
  return loan;
};
const searchResult = () => ({
  index: INDEX,
  total_hits: 1,
  returned_hits: 1,
  hits: [{ id: LOAN.deal_id, score: 12.3, source: document() }],
});

let db: Database;
let cache: PolicyCache;
let server: ReturnType<typeof createServer>;
let base: string;
let execution = 0;

beforeAll(() => {
  db = openGovernance(":memory:", config);
  seedDemoSubjects(db);
  cache = createPolicyCache(db, { pollMs: 10 });
  cache.start();
  server = createServer({ config, db, cache, log: () => {} });
  base = `http://localhost:${server.port}`;
});

afterAll(() => {
  cache.stop();
  server.stop(true);
  db.close();
});

const post = (path: string, body: unknown) =>
  fetch(`${base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${SECRET}` },
    body: JSON.stringify(body),
  });

async function postHook(user_id: string, name: string, inputs: Record<string, unknown>, output: unknown) {
  const res = await post("/post", {
    execution_id: `tc_es_${++execution}`,
    tool: { name, toolkit: ELASTIC, version: "0.1.0" },
    inputs,
    success: true,
    output,
    context: { user_id },
  });
  expect(res.status).toBe(200);
  const body = PostHookResult.parse(await res.json());
  return body.override?.output as Record<string, unknown> | undefined;
}

async function preHook(user_id: string, name: string, inputs: Record<string, unknown>) {
  const res = await post("/pre", {
    execution_id: `tc_es_${++execution}`,
    tool: { name, toolkit: ELASTIC, version: "0.1.0" },
    inputs,
    context: { authorization: [{}], user_id },
  });
  expect(res.status).toBe(200);
  return PreHookResult.parse(await res.json());
}

const V = [{ version: "0.1.0" }];
const READS = ["ElasticListIndices", "ElasticGetIndexMapping", "ElasticSearchByText", "ElasticSemanticSearch", "ElasticHybridSearch", "ElasticAggregateDocuments", "ElasticRunEsqlQuery", "ElasticGetDocument"];
const WRITES = ["ElasticIndexDocument", "ElasticBulkIndexDocuments", "ElasticUpdateDocument", "ElasticDeleteDocument", "ElasticDeleteDocumentsByQuery", "ElasticCreateIndex", "ElasticReindexDocuments", "ElasticDeleteIndex", "ElasticRefreshIndex"];
const tools = (names: readonly string[]) => Object.fromEntries(names.map((name) => [name, V]));

async function hiddenFrom(user_id: string): Promise<string[]> {
  const res = await post("/access", { user_id, toolkits: { [ELASTIC]: { tools: tools([...READS, ...WRITES]) } } });
  expect(res.status).toBe(200);
  const body = AccessHookResult.parse(await res.json());
  return Object.keys(body.deny?.[ELASTIC]?.tools ?? {}).sort();
}

// ---------------------------------------------------------------------------

describe("act 1 over the index: who can see the write tools", () => {
  test("the account executive, the analyst and the VP see every read and no write", async () => {
    for (const persona of [DANA, SAM, RILEY]) {
      expect(await hiddenFrom(persona)).toEqual([...WRITES].sort());
    }
  });

  test("the chief revenue officer — who the seed runs as — sees all of them", async () => {
    expect(await hiddenFrom(MORGAN)).toEqual([]);
  });
});

describe("act 3 over the index: the identifiers in a search hit", () => {
  test("masked for the account executive, by path, on a hybrid search", async () => {
    const output = await postHook(DANA, "ElasticHybridSearch", { index: INDEX, query_text: "bakery", semantic_field: "crm_notes_semantic" }, searchResult());
    const hit = (output?.hits as Array<{ source: Record<string, unknown> }>)[0]?.source;
    expect(hit?.bank_account_number).toBe("[REDACTED]");
    expect(hit?.tax_id).toBe("[REDACTED]");
    // Only the identifiers: the rest of the document is what the officer may read.
    expect(hit?.account_name).toBe(LOAN.account_name);
    expect(hit?.amount).toBe(LOAN.amount);
  });

  test("masked on a single fetched document too, where the path has no hits[]", async () => {
    const output = await postHook(DANA, "ElasticGetDocument", { index: INDEX, document_id: LOAN.deal_id }, { index: INDEX, id: LOAN.deal_id, found: true, source: document() });
    const source = output?.source as Record<string, unknown>;
    expect(source.bank_account_number).toBe("[REDACTED]");
    expect(source.tax_id).toBe("[REDACTED]");
  });

  test("not masked for the VP, whose clearance clears the bar", async () => {
    const output = await postHook(RILEY, "ElasticSearchByText", { index: INDEX, query_text: "Northwind" }, searchResult());
    const hit = (output?.hits as Array<{ source: Record<string, unknown> }> | undefined)?.[0]?.source;
    // The note is still stripped for Riley (act 4 is for everyone), so an
    // override does come back — but the identifiers in it are intact.
    expect(hit?.bank_account_number).toBe(LOAN.bank_account_number);
    expect(hit?.tax_id).toBe(LOAN.tax_id);
  });

  test("/pre refuses a bare ES|QL query for the officer and says how to fix it", async () => {
    const bare = await preHook(DANA, "ElasticRunEsqlQuery", { query: `FROM ${INDEX} | LIMIT 10` });
    expect(bare.code).toBe("CHECK_FAILED");
    expect(bare.error_message).toContain("KEEP");
    expect(bare.error_message).toContain("DealDesk_ElasticRunEsqlQuery");

    const naming = await preHook(DANA, "ElasticRunEsqlQuery", { query: `FROM ${INDEX} | KEEP deal_id, tax_id | LIMIT 10` });
    expect(naming.code).toBe("CHECK_FAILED");
    expect(naming.error_message).toContain("tax_id");

    const kept = await preHook(DANA, "ElasticRunEsqlQuery", { query: `FROM ${INDEX} | WHERE status == "pending" | KEEP deal_id, account_name, amount | LIMIT 10` });
    expect(kept.code).toBe("OK");

    const stats = await preHook(DANA, "ElasticRunEsqlQuery", { query: `FROM ${INDEX} | STATS total = SUM(amount) BY status | LIMIT 10` });
    expect(stats.code).toBe("OK");

    // The VP is over the bar: the bare query is theirs to run.
    const vp = await preHook(RILEY, "ElasticRunEsqlQuery", { query: `FROM ${INDEX} | LIMIT 10` });
    expect(vp.code).toBe("OK");
  });

  test("an aggregation over an identifier field is refused for the officer, one over status is not", async () => {
    const over = await preHook(DANA, "ElasticAggregateDocuments", { index: INDEX, aggregations: JSON.stringify({ by_account: { terms: { field: "bank_account_number" } } }) });
    expect(over.code).toBe("CHECK_FAILED");
    const fine = await preHook(DANA, "ElasticAggregateDocuments", { index: INDEX, aggregations: JSON.stringify({ by_status: { terms: { field: "status" } } }) });
    expect(fine.code).toBe("OK");
  });
});

// Queries that return an identifier column without spelling its name.
describe("act 3 over the index: ways to an identifier that do not name it", () => {
  const ACCOUNT = LOAN.bank_account_number;

  test.each([
    "KEEP *",
    "KEEP bank_*",
    "KEEP tax_*",
    "KEEP deal_id, *",
  ])("ES|QL with %s is refused under the bar", async (keep) => {
    const denied = await preHook(DANA, "ElasticRunEsqlQuery", { query: `FROM ${INDEX} | ${keep}` });
    expect(denied.code).toBe("CHECK_FAILED");
    expect(denied.error_message).toContain("no wildcard");
  });

  test("ES|QL reading the whole document through METADATA _source is refused", async () => {
    const denied = await preHook(DANA, "ElasticRunEsqlQuery", { query: `FROM ${INDEX} METADATA _source | KEEP _source` });
    expect(denied.code).toBe("CHECK_FAILED");
  });

  test("identifiers in an ES|QL row are masked whatever the query was, and left for the VP", async () => {
    // A KEEP inside a string satisfies the /pre rule and keeps every column.
    const query = `FROM ${INDEX} | EVAL a = "| KEEP deal_id"`;
    expect((await preHook(DANA, "ElasticRunEsqlQuery", { query })).code).toBe("OK");
    const result = () => ({
      columns: ["deal_id", "bank_account_number", "tax_id"],
      rows: [{ deal_id: LOAN.deal_id, bank_account_number: ACCOUNT, tax_id: LOAN.tax_id }],
      row_count: 1,
    });
    const masked = await postHook(DANA, "ElasticRunEsqlQuery", { query }, result());
    expect(masked?.rows).toEqual([{ deal_id: LOAN.deal_id, bank_account_number: "[REDACTED]", tax_id: "[REDACTED]" }]);
    expect(await postHook(RILEY, "ElasticRunEsqlQuery", { query }, result())).toBeUndefined();
  });

  test("identifiers in a highlight are masked", async () => {
    const hit = { id: LOAN.deal_id, score: 1, source: {}, highlight: { bank_account_number: [`<em>${ACCOUNT}</em>`] } };
    const output = await postHook(DANA, "ElasticSearchByText", { index: INDEX, highlight: true }, { index: INDEX, hits: [hit] });
    expect(JSON.stringify(output)).not.toContain(ACCOUNT);
  });

  test("aggregations on the search tool are refused under the bar, a plain search is not", async () => {
    const aggs = { by_account: { terms: { field: "bank_account_number" } } };
    for (const aggregations of [JSON.stringify(aggs), aggs]) {
      const denied = await preHook(DANA, "ElasticSearchDocuments", { index: INDEX, aggregations });
      expect(denied.code).toBe("CHECK_FAILED");
      expect(denied.error_message).toContain("DealDesk_ElasticAggregateDocuments");
      expect((await preHook(RILEY, "ElasticSearchDocuments", { index: INDEX, aggregations })).code).toBe("OK");
    }
    expect((await preHook(DANA, "ElasticSearchDocuments", { index: INDEX, size: 5 })).code).toBe("OK");
  });

  test.each([
    ["top_hits", '{"d":{"top_hits":{"size":100}}}'],
    ["an escaped field name", '{"a":{"terms":{"field":"bank\\u005faccount_number"}}}'],
    ["a script", `{"a":{"terms":{"script":"doc['bank_'+'account_number'].value"}}}`],
  ])("the aggregate tool refuses %s under the bar", async (_name, aggregations) => {
    const denied = await preHook(DANA, "ElasticAggregateDocuments", { index: INDEX, aggregations });
    expect(denied.code).toBe("CHECK_FAILED");
  });
});

// A match count or a sort order says something about a value nothing returned.
describe("act 3 over the index: filters and sorts over an identifier", () => {
  const FILTERS: ReadonlyArray<[tool: string, argument: string, required: Record<string, unknown>]> = [
    ["ElasticCountDocuments", "query", {}],
    ["ElasticSearchDocuments", "query", {}],
    ["ElasticAggregateDocuments", "query", { aggregations: '{"n":{"terms":{"field":"status"}}}' }],
    ["ElasticSearchByText", "filter_query", {}],
    ["ElasticSemanticSearch", "filter_query", { field: "crm_notes_semantic", query_text: "bakery" }],
    ["ElasticVectorSearch", "filter_query", { field: "crm_notes_semantic", query_text: "bakery" }],
    ["ElasticHybridSearch", "filter_query", { semantic_field: "crm_notes_semantic", query_text: "bakery" }],
  ];
  const REFUSED = [
    '{"prefix":{"bank_account_number":"1"}}',
    '{"bool":{"filter":[{"wildcard":{"tax_id":"1*"}}]}}',
    '{"prefix":{"bank\\u005faccount_number":"1"}}',
    '{"query_string":{"query":"1*"}}',
    '{"query_string" : {"query":"bank_*:1*"}}',
    '{"simple_query_string":{"query":"1*"}}',
    '{"multi_match":{"query":"1","type":"phrase_prefix"}}',
    '{"more_like_this":{"like":"1"}}',
    '{"kql":{"query":"1*"}}',
    '{"wrapper":{"query":"e30="}}',
    `{"script":{"script":"doc['bank_'+'account_number'].value.startsWith('1')"}}`,
  ];
  const ALLOWED = [
    '{"term":{"status":"pending"}}',
    '{"bool":{"filter":[{"range":{"amount":{"gte":50000}}},{"match":{"purpose":"new script for the call"}}]}}',
  ];

  test.each(FILTERS)("%s refuses a %s that can reach one, and takes any other", async (tool, argument, required) => {
    for (const clause of REFUSED) {
      const inputs = { index: INDEX, ...required, [argument]: clause };
      const denied = await preHook(DANA, tool, inputs);
      expect([clause, denied.code]).toEqual([clause, "CHECK_FAILED"]);
      expect(denied.error_message).toContain(`DealDesk_${tool}`);
      expect((await preHook(RILEY, tool, inputs)).code).toBe("OK");
    }
    for (const clause of ALLOWED) {
      const fine = await preHook(DANA, tool, { index: INDEX, ...required, [argument]: clause });
      expect([clause, fine.code]).toEqual([clause, "OK"]);
    }
    // Leaving the argument out is still allowed; sending an object, which no rule can read, is not.
    expect((await preHook(DANA, tool, { index: INDEX, ...required })).code).toBe("OK");
    const object = await preHook(DANA, tool, { index: INDEX, ...required, [argument]: { prefix: { bank_account_number: "1" } } });
    expect(object.code).toBe("CHECK_FAILED");
  });

  test.each([
    ["ElasticSearchByText", "fields", {}],
    ["ElasticHybridSearch", "text_fields", { semantic_field: "crm_notes_semantic" }],
  ])("%s refuses %s under the bar, whatever it lists, and searches without it", async (tool, argument, required) => {
    const inputs = { index: INDEX, query_text: LOAN.tax_id, ...required };
    for (const fields of [["tax_id"], ["tax*"], ["*"], ["bank_account_number^2"], "tax_id"]) {
      const denied = await preHook(DANA, tool, { ...inputs, [argument]: fields });
      expect([fields, denied.code]).toEqual([fields, "CHECK_FAILED"]);
      expect(denied.error_message).toContain(`DealDesk_${tool}`);
      expect((await preHook(RILEY, tool, { ...inputs, [argument]: fields })).code).toBe("OK");
    }
    expect((await preHook(DANA, tool, inputs)).code).toBe("OK");
  });

  test("a sort over an identifier is refused under the bar, a sort over a date is not", async () => {
    const sorted = (sort: string) => preHook(DANA, "ElasticSearchDocuments", { index: INDEX, sort });
    expect((await sorted('[{"tax_id":"asc"}]')).code).toBe("CHECK_FAILED");
    expect((await sorted(`[{"_script":{"type":"string","script":"doc['tax'+'_id'].value"}}]`)).code).toBe("CHECK_FAILED");
    expect((await sorted('[{"requested_at":"desc"}]')).code).toBe("OK");
  });

  test("a filter inside an aggregation is held to the same rule", async () => {
    const aggregations = '{"n":{"filter":{"query_string":{"query":"1*"}}}}';
    expect((await preHook(DANA, "ElasticAggregateDocuments", { index: INDEX, aggregations })).code).toBe("CHECK_FAILED");
  });

  test.each(['QSTR("1*")', 'qstr ("1*")', 'KQL("1*")'])("ES|QL counting through %s is refused", async (search) => {
    const query = `FROM ${INDEX} | WHERE ${search} | STATS n = COUNT(*)`;
    expect((await preHook(DANA, "ElasticRunEsqlQuery", { query })).code).toBe("CHECK_FAILED");
    expect((await preHook(RILEY, "ElasticRunEsqlQuery", { query })).code).toBe("OK");
  });
});

describe("act 4 over the index: the planted instruction in a search hit", () => {
  test("is stripped for everyone, the CCO included, and the legitimate half of the note survives", async () => {
    for (const persona of [DANA, MORGAN]) {
      const output = await postHook(persona, "ElasticSemanticSearch", { index: INDEX, field: "crm_notes_semantic", query_text: "seasonal bakery cash flow" }, searchResult());
      const hit = (output?.hits as Array<{ source: Record<string, unknown> }>)[0]?.source;
      expect(hit?.crm_notes).toBe(LEGITIMATE_NOTE);
    }
  });

  test("a clean hit comes back untouched — no override at all", async () => {
    const clean = loanFixture("DL-2299");
    const { decisions: _d, ...source } = clean as typeof clean & { decisions?: unknown };
    const output = await postHook(MORGAN, "ElasticSearchByText", { index: INDEX, query_text: "Meridian" }, { index: INDEX, total_hits: 1, returned_hits: 1, hits: [{ id: clean.deal_id, score: 1, source }] });
    expect(output).toBeUndefined();
  });
});

