import { test } from "node:test";
import assert from "node:assert/strict";
import { checkGraphqlRequest } from "../src/canvas/graphql.ts";

const O = "https://school.instructure.test";
const G = O + "/api/graphql";
const post = (body: unknown, url = G, method = "POST") =>
  checkGraphqlRequest(O, method, url, typeof body === "string" ? body : JSON.stringify(body));
const allowed = (d: ReturnType<typeof checkGraphqlRequest>) => (d.allow ? d.ops : null);

test("AC-5.8 a single named query goes through, logged by operation name", () => {
  assert.deepEqual(allowed(post({ operationName: "GetCards", query: "query GetCards { allCourses { _id name } }" })), ["GetCards"]);
});

test("AC-5.8 a batched array of queries goes through, every name logged", () => {
  const d = post([
    { operationName: "A", query: "query A($id: ID!) { course(id: $id) { _id } }", variables: { id: "1" } },
    { query: "query B @live { b }" },
  ]);
  assert.deepEqual(allowed(d), ["A", "B"]);
});

test("AC-5.8 shorthand, comments, strings and fragments next to queries are reads", () => {
  assert.deepEqual(allowed(post({ query: '# mutation X { y }\n{ search(q: "mutation { del }") { id } }' })), ["anonymous"]);
  assert.deepEqual(allowed(post({ query: 'query Q { a(t: """ } mutation { x } """) }' })), ["Q"]);
  assert.deepEqual(allowed(post({ query: "fragment F on Course { _id } query WithFrag { allCourses { ...F } }" })), ["WithFrag"]);
});

test("AC-5.8 a mutation is aborted", () => {
  assert.equal(post({ operationName: "M", query: "mutation M { markRead { ok } }" }).allow, false);
});

test("AC-5.8 a subscription is aborted", () => {
  assert.equal(post({ query: "subscription S { events { id } }" }).allow, false);
});

test("AC-5.8 a mutation hidden after a query, or in one entry of a batch, is aborted", () => {
  assert.equal(post({ operationName: "Q", query: "query Q { a } mutation M { b }" }).allow, false);
  assert.equal(post([{ query: "query Q { a }" }, { query: "mutation M { b }" }]).allow, false);
});

test("AC-5.8 missing query text is aborted", () => {
  assert.equal(post({ operationName: "P", extensions: { persistedQuery: { version: 1, sha256Hash: "abc" } } }).allow, false);
  assert.equal(post({ query: "" }).allow, false);
  assert.equal(post([]).allow, false);
  assert.equal(post({ query: "fragment F on Course { _id }" }).allow, false, "fragments alone are no query");
});

test("AC-5.8 an unparseable body is aborted", () => {
  assert.equal(post("not json {").allow, false);
  assert.equal(checkGraphqlRequest(O, "POST", G, null).allow, false);
  assert.equal(post("42").allow, false);
  assert.equal(post({ query: "query Q { a " }).allow, false, "unbalanced braces");
  assert.equal(post({ query: "type T { a: Int }" }).allow, false, "schema definitions");
});

test("AC-5.8 another path is aborted", () => {
  const q = { query: "query Q { a }" };
  assert.equal(post(q, O + "/api/graphql2").allow, false);
  assert.equal(post(q, O + "/api/graphql/x").allow, false);
  assert.equal(post(q, O + "/api/v1/graphql").allow, false);
});

test("AC-5.8 another origin is aborted", () => {
  const q = { query: "query Q { a }" };
  assert.equal(post(q, "https://evil.test/api/graphql").allow, false);
  assert.equal(post(q, "http://school.instructure.test/api/graphql").allow, false);
});

test("AC-5.8 other write methods are aborted, and a GET carrying a mutation is aborted", () => {
  assert.equal(post({ query: "query Q { a }" }, G, "PUT").allow, false);
  assert.equal(checkGraphqlRequest(O, "GET", G + "?query=" + encodeURIComponent("mutation M { b }"), null).allow, false);
  assert.deepEqual(allowed(checkGraphqlRequest(O, "GET", G + "?query=" + encodeURIComponent("query Q { a }"), null)), ["Q"]);
});

test("AC-5.8 operation names that are not plain identifiers are not logged", () => {
  const d = post({ operationName: "a b <script>", query: "query Real { a }" });
  assert.deepEqual(allowed(d), ["Real"]);
});
