import { test } from "node:test";
import assert from "node:assert/strict";
import { checkGraphqlRequest, isGraphqlLike } from "../src/canvas/graphql.ts";

const O = "https://school.instructure.test";
const G = O + "/api/graphql";
const JSON_CT = "application/json";
const post = (body: unknown, url = G, method = "POST", contentType: string | undefined = JSON_CT) =>
  checkGraphqlRequest(O, method, url, typeof body === "string" ? body : JSON.stringify(body), contentType);
const get = (search: string) => checkGraphqlRequest(O, "GET", G + search, null, undefined);
const allowed = (d: ReturnType<typeof checkGraphqlRequest>) => (d.allow ? d.ops : null);
const q = (s: string) => encodeURIComponent(s);

test("AC-5.8 a single named query goes through, logged by operation name", () => {
  assert.deepEqual(allowed(post({ operationName: "GetCards", query: "query GetCards { allCourses { _id name } }" })), ["GetCards"]);
  assert.deepEqual(allowed(post({ query: "query GetCards { a }" }, G, "POST", "application/json; charset=utf-8")), ["GetCards"]);
});

test("AC-5.8 a batched array of queries goes through, every name logged", () => {
  const d = post([
    { operationName: "A", query: "query A($id: ID!, $n: [Int!] = [1, 2]) { course(id: $id) { _id } }", variables: { id: "1" } },
    { query: "query B @live(x: 1) { b }" },
  ]);
  assert.deepEqual(allowed(d), ["A", "B"]);
});

test("AC-5.8 shorthand with a comment and a string holding 'mutation' is a read", () => {
  assert.deepEqual(allowed(post({ query: '# mutation X { y }\n{ search(q: "mutation { del }") { id } }' })), ["anonymous"]);
});

test("AC-5.8 a block string holding braces and 'mutation' is a read", () => {
  assert.deepEqual(allowed(post({ query: 'query Q { a(t: """ } mutation { x } """) }' })), ["Q"]);
});

test("AC-5.8 fragments beside a query are a read", () => {
  assert.deepEqual(allowed(post({ query: "fragment F on Course @d { _id } query WithFrag { allCourses { ...F ... on Course { name } } }" })), ["WithFrag"]);
});

test("AC-5.8 a mutation is aborted", () => {
  assert.equal(post({ operationName: "M", query: "mutation M { markRead { ok } }" }).allow, false);
});

test("AC-5.8 a subscription is aborted", () => {
  assert.equal(post({ query: "subscription S { events { id } }" }).allow, false);
});

test("AC-5.8 a mutation hidden after a query is aborted", () => {
  assert.equal(post({ operationName: "Q", query: "query Q { a } mutation M { b }" }).allow, false);
});

test("AC-5.8 a mutation in one entry of a batch is aborted", () => {
  assert.equal(post([{ query: "query Q { a }" }, { query: "mutation M { b }" }]).allow, false);
});

test("AC-5.8 a persisted query with no text is aborted", () => {
  assert.equal(post({ operationName: "P", extensions: { persistedQuery: { version: 1, sha256Hash: "abc" } } }).allow, false);
  assert.equal(post({ query: "query Q { a }", extensions: { persistedQuery: { version: 1, sha256Hash: "abc" } } }).allow, false);
});

test("AC-5.8 empty query text is aborted", () => {
  assert.equal(post({ query: "" }).allow, false);
});

test("AC-5.8 an empty batch is aborted", () => {
  assert.equal(post([]).allow, false);
});

test("AC-5.8 fragments alone are no query and are aborted", () => {
  assert.equal(post({ query: "fragment F on Course { _id }" }).allow, false);
});

test("AC-5.8 a body that is not JSON is aborted", () => {
  assert.equal(post("not json {").allow, false);
});

test("AC-5.8 a missing body is aborted", () => {
  assert.equal(checkGraphqlRequest(O, "POST", G, null, JSON_CT).allow, false);
});

test("AC-5.8 a JSON body that is not an object is aborted", () => {
  assert.equal(post("42").allow, false);
  assert.equal(post([1]).allow, false);
});

test("AC-5.8 query text that does not parse is aborted", () => {
  assert.equal(post({ query: "query Q { a " }).allow, false, "unbalanced braces");
  assert.equal(post({ query: "query A { a( } ) mutation M { x }" }).allow, false, "mismatched brackets");
  assert.equal(post({ query: "query Q extra { a }" }).allow, false, "stray token");
  assert.equal(post({ query: "query Q" }).allow, false, "no selection set");
  assert.equal(post({ query: "{ a } }" }).allow, false, "stray close");
});

test("AC-5.8 schema definitions are aborted", () => {
  assert.equal(post({ query: "type T { a: Int }" }).allow, false);
});

test("AC-5.8 a body entry with any key besides query, operationName, variables and extensions is aborted", () => {
  assert.equal(post({ query: "query Q { a }", _json: [{ query: "mutation M { x }" }] }).allow, false);
});

test("AC-5.8 a body that is not sent as application/json is aborted", () => {
  assert.equal(post({ query: "query Q { a }" }, G, "POST", "text/plain").allow, false);
  assert.equal(checkGraphqlRequest(O, "POST", G, JSON.stringify({ query: "query Q { a }" }), undefined).allow, false);
});

test("AC-5.8 a POST with a query string is aborted (the server could read a mutation from it)", () => {
  assert.equal(post({ query: "query Q { a }" }, G + "?query=" + q("mutation { x }")).allow, false);
  assert.equal(post({ query: "query Q { a }" }, G + "?x=1").allow, false);
});

test("AC-5.8 another path is aborted", () => {
  const b = { query: "query Q { a }" };
  assert.equal(post(b, O + "/api/graphql2").allow, false);
  assert.equal(post(b, O + "/api/graphql/x").allow, false);
  assert.equal(post(b, O + "/api/graphql/").allow, false);
  assert.equal(post(b, O + "/api/v1/graphql").allow, false);
});

test("AC-5.8 another origin is aborted", () => {
  const b = { query: "query Q { a }" };
  assert.equal(post(b, "https://evil.test/api/graphql").allow, false);
  assert.equal(post(b, "http://school.instructure.test/api/graphql").allow, false);
});

test("AC-5.8 other write methods are aborted", () => {
  assert.equal(post({ query: "query Q { a }" }, G, "PUT").allow, false);
});

test("AC-5.8 a GET carrying a mutation is aborted, a GET query goes through", () => {
  assert.equal(get("?query=" + q("mutation M { b }")).allow, false);
  assert.deepEqual(allowed(get("?query=" + q("query Q { a }") + "&operationName=Q&variables=" + q("{}"))), ["Q"]);
});

test("AC-5.8 a GET with a repeated or array-style query key, or any other key, is aborted", () => {
  assert.equal(get("?query=" + q("query { a }") + "&query=" + q("mutation { x }")).allow, false);
  assert.equal(get("?query[]=" + q("mutation { x }")).allow, false);
  assert.equal(get("?query[x]=" + q("mutation { x }")).allow, false);
  assert.equal(get("?query=" + q("query { a }") + "&operationName=A&operationName=B").allow, false);
  assert.equal(get("?query=" + q("query { a }") + "&other=1").allow, false);
});

test("AC-5.8 the logged names come from the parsed document, never free text from the page", () => {
  assert.deepEqual(allowed(post({ operationName: "a b <script>", query: "query Real { a }" })), ["Real"]);
  assert.deepEqual(allowed(post({ operationName: "Other", query: "query Real { a }" })), ["Real"]);
  assert.deepEqual(allowed(post({ operationName: "Two", query: "query One { a } query Two { b }" })), ["Two"]);
  const long = "N" + "x".repeat(200);
  const d = allowed(post({ query: `query ${long} { a }` }));
  assert.ok(d && d[0].length <= 64, String(d?.[0].length));
});

test("AC-5.8 every path variant Rails could route to GraphQL is gated, other paths are not", () => {
  for (const p of ["/api/graphql", "/api/graphql/", "/api/graphql.json", "/api/%67raphql", "/API/GraphQL", "/api//graphql"]) {
    assert.equal(isGraphqlLike(O, O + p + "?query=x"), true, p);
  }
  for (const u of [O + "/api/v1/courses", O + "/courses/1/assignments", "https://evil.test/api/graphql"]) assert.equal(isGraphqlLike(O, u), false, u);
});

test("AC-5.8 a GET to a GraphQL path variant is aborted", () => {
  for (const p of ["/api/graphql/", "/api/graphql.json", "/api/%67raphql"]) {
    assert.equal(checkGraphqlRequest(O, "GET", O + p + "?query=" + q("query { a }"), null, undefined).allow, false, p);
  }
});

test("AC-5.8 'mutation' behind an escaped quote in a string stays a string; a BOM or unicode at top level is no bypass", () => {
  assert.deepEqual(allowed(post({ query: 'query Q { a(s: "x \\" mutation M { b }") }' })), ["Q"]);
  assert.equal(post({ query: '{ a(s: "x \\") } mutation M { b }' }).allow, false);
  assert.deepEqual(allowed(post({ query: "\uFEFFquery Q { a }" })), ["Q"]);
  assert.equal(post({ query: "query Q { a } \u00e9 mutation M { b }" }).allow, false);
});
