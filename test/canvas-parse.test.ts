import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { checkCounts, mapCourse, parseCourses, ParseError, toUtc } from "../src/canvas/parse.ts";
import type { CollectedJson } from "../src/canvas/browser.ts";

// Hand-made fixtures: real key names from `canvas probe`, made-up values.
const fx = (name: string): unknown => JSON.parse(readFileSync(new URL(`./fixtures/canvas/${name}.json`, import.meta.url), "utf8"));
const cj = (method: string, path: string, body: unknown, operations?: string[]): CollectedJson => ({ method, path, status: 200, body, ...(operations ? { operations } : {}) });
const TZ = "America/New_York";
const COURSE = { id: "101", name: "Course A" };
const coursePage = (subs: unknown = fx("submissions")): CollectedJson[] => [
  cj("GET", "/api/v1/courses/101/assignment_groups?include[]=assignments", fx("assignment-groups")),
  ...(subs === undefined ? [] : [cj("GET", "/api/v1/courses/101/students/submissions?per_page=50", subs)]),
];
const byId = (r: ReturnType<typeof mapCourse>) => new Map(r.tasks.map((t) => [t.source_id, t]));

test("AC-6.1 two courses from the GraphQL enrollments, duplicates and non-numeric ids dropped", () => {
  const got = parseCourses([cj("POST", "/api/graphql", fx("course-statistics"), ["GetUserCourseStatistics"])]);
  assert.deepEqual(got, [{ id: "101", name: "Course A" }, { id: "102", name: "Course B" }]);
});

test("AC-6.1 two courses from dashboard cards", () => {
  const got = parseCourses([cj("GET", "/api/v1/dashboard/dashboard_cards", fx("dashboard-cards"))]);
  assert.deepEqual(got, [{ id: "101", name: "Course A" }, { id: "102", name: "Course B" }]);
});

test("AC-6.2 each published assignment maps to a Task with the contract fields", () => {
  const r = mapCourse(COURSE, coursePage(), TZ);
  const t = byId(r).get("101:2001");
  assert.deepEqual(t, {
    source: "canvas",
    source_id: "101:2001",
    lane: "personal",
    kind: "homework",
    title: "Course A: Worksheet 1",
    url: "https://canvas.example.test/courses/101/assignments/2001",
    due_at: "2026-11-01T03:59:00.000Z",
    estimate_min: null,
    status: "open",
    important: false,
    meta: { course: "Course A", points: 10, submission_types: ["online_upload"] },
  });
});

test("AC-6.2 an unpublished assignment is skipped, a link without both ids is counted unparsed", () => {
  const r = mapCourse(COURSE, coursePage(), TZ);
  const ids = [...byId(r).keys()].sort();
  assert.deepEqual(ids, ["101:2001", "101:2002", "101:2003", "101:2005", "101:2008"]);
  assert.equal(r.assignments, 8);
  assert.equal(r.unparsed, 2, "Odd Link (no assignment id in the link) and No Submission Info");
});

test("AC-6.2 source_id comes from the link, not from the JSON ids", () => {
  const groups = fx("assignment-groups") as { assignments: { id: number; html_url: string }[] }[];
  groups[0].assignments[0].html_url = "https://canvas.example.test/courses/555/assignments/777";
  const r = mapCourse(COURSE, [cj("GET", "/api/v1/courses/101/assignment_groups", groups), cj("GET", "/api/v1/courses/101/students/submissions", fx("submissions"))], TZ);
  assert.ok(byId(r).has("555:777"), [...byId(r).keys()].join(","));
});

test("AC-6.3 due_at offsets on both sides of the 2026-11-01 DST change convert to the right UTC instant", () => {
  const r = byId(mapCourse(COURSE, coursePage(), TZ));
  assert.equal(r.get("101:2001")?.due_at, "2026-11-01T03:59:00.000Z", "EDT -04:00");
  assert.equal(r.get("101:2002")?.due_at, "2026-11-03T04:59:00.000Z", "EST -05:00");
  assert.equal(r.get("101:2005")?.due_at, "2026-12-01T04:59:00.000Z", "Z");
  assert.equal(r.get("101:2003")?.due_at, null, "no due date");
});

test("AC-6.3 a due date with no zone is read in the profile time zone, across the DST change", () => {
  assert.equal(toUtc("2026-10-31T23:59:00", TZ), "2026-11-01T03:59:00.000Z");
  assert.equal(toUtc("2026-11-02T23:59:00", TZ), "2026-11-03T04:59:00.000Z");
  assert.equal(toUtc("2026-11-02T23:59:00", "Europe/London"), "2026-11-02T23:59:00.000Z");
  assert.equal(toUtc("2026-10-31T23:59:00-04:00", "Europe/London"), "2026-11-01T03:59:00.000Z", "an explicit offset wins");
});

test("AC-6.4 submitted_at, excused, submitted, graded and pending_review are done; unsubmitted is open", () => {
  const r = byId(mapCourse(COURSE, coursePage(), TZ));
  assert.equal(r.get("101:2001")?.status, "open", "unsubmitted");
  assert.equal(r.get("101:2002")?.status, "done", "submitted with submitted_at");
  assert.equal(r.get("101:2003")?.status, "done", "graded");
  assert.equal(r.get("101:2005")?.status, "done", "excused");
  assert.equal(r.get("101:2008")?.status, "done", "pending_review");
  const subs = [{ id: 1, assignment_id: 2001, workflow_state: "unsubmitted", submitted_at: "2026-10-30T10:00:00Z", excused: null }];
  assert.equal(byId(mapCourse(COURSE, coursePage(subs), TZ)).get("101:2001")?.status, "done", "submitted_at alone");
});

test("AC-6.4 an assignment with no submission info produces no Task and is counted unparsed", () => {
  const r = mapCourse(COURSE, coursePage(), TZ);
  assert.ok(!byId(r).has("101:2007"));
  const none = mapCourse(COURSE, coursePage(undefined), TZ);
  assert.equal(none.tasks.length, 0, "no submissions response at all");
  assert.equal(none.unparsed, 7, "every published assignment");
});

test("AC-6.5 zero courses fails with no courses", () => {
  assert.throws(() => checkCounts(0, 0), (e: unknown) => e instanceof ParseError && /no courses/.test(e.message));
});

test("AC-6.5 courses with zero assignments in total fail with no assignments", () => {
  assert.throws(() => checkCounts(2, 0), (e: unknown) => e instanceof ParseError && /no assignments/.test(e.message));
  assert.doesNotThrow(() => checkCounts(2, 1));
});
