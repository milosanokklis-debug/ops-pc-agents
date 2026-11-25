// Maps the JSON the Canvas pages load to hub Tasks. Pure: no browser, no network.
// Courses come from the dashboard (GraphQL GetUserCourseStatistics enrollments, or dashboard cards).
// A course's assignment list loads /api/v1/courses/<id>/assignment_groups (with assignments) and
// /api/v1/courses/<id>/students/submissions; the two are joined on assignment id.
import type { TaskInput } from "@ops-hub/client";
import type { CollectedJson } from "./browser.ts";

export interface Course {
  id: string;
  name: string;
}

export interface CourseResult {
  tasks: TaskInput[];
  /** Assignments seen on the course's assignment list (published or not). */
  assignments: number;
  /** Assignments that could not be mapped (no ids in the link, no submission info). */
  unparsed: number;
}

export class ParseError extends Error {}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => v !== null && typeof v === "object" && !Array.isArray(v);
const NUMERIC = /^\d+$/;
const DONE_STATES = new Set(["submitted", "graded", "pending_review"]);

/** Courses from the dashboard: dashboard cards, else the GraphQL enrollments. */
export function parseCourses(json: CollectedJson[]): Course[] {
  const out = new Map<string, Course>();
  const add = (id: unknown, name: unknown) => {
    const sid = typeof id === "number" ? String(id) : id;
    if (typeof sid === "string" && NUMERIC.test(sid) && typeof name === "string" && name && !out.has(sid)) out.set(sid, { id: sid, name });
  };
  for (const j of json) {
    if (j.path.startsWith("/api/v1/dashboard/dashboard_cards") && Array.isArray(j.body)) {
      for (const c of j.body) if (isObj(c)) add(c.id, c.shortName ?? c.originalName);
    }
    const enrollments = isObj(j.body) && isObj(j.body.data) && isObj(j.body.data.legacyNode) ? j.body.data.legacyNode.enrollments : undefined;
    if (Array.isArray(enrollments)) {
      for (const e of enrollments) if (isObj(e) && isObj(e.course)) add(e.course._id, e.course.name);
    }
  }
  return [...out.values()];
}

/** Tasks from one course's assignment list: assignment_groups joined with students/submissions. */
export function mapCourse(course: Course, json: CollectedJson[], tz: string): CourseResult {
  const base = `/api/v1/courses/${course.id}/`;
  const bodies = (what: string) => json.filter((j) => j.path.split("?")[0] === base + what && Array.isArray(j.body)).flatMap((j) => j.body as unknown[]);
  const subs = new Map<string, Obj>();
  for (const s of bodies("students/submissions")) if (isObj(s) && s.assignment_id != null) subs.set(String(s.assignment_id), s);

  const result: CourseResult = { tasks: [], assignments: 0, unparsed: 0 };
  const seen = new Set<string>();
  for (const g of bodies("assignment_groups")) {
    if (!isObj(g) || !Array.isArray(g.assignments)) continue;
    for (const a of g.assignments) {
      if (!isObj(a)) continue;
      const key = String(a.id);
      if (seen.has(key)) continue;
      seen.add(key);
      result.assignments++;
      if (a.published === false) continue;
      const ids = linkIds(a.html_url);
      const sub = subs.get(key);
      if (!ids || !sub || typeof a.name !== "string") {
        result.unparsed++;
        continue;
      }
      let due: string | null = null;
      if (typeof a.due_at === "string" && a.due_at) {
        try {
          due = toUtc(a.due_at, tz);
        } catch {
          result.unparsed++;
          continue;
        }
      }
      const done = (typeof sub.submitted_at === "string" && sub.submitted_at !== "") || sub.excused === true || DONE_STATES.has(String(sub.workflow_state));
      result.tasks.push({
        source: "canvas",
        source_id: `${ids.course}:${ids.assignment}`,
        lane: "personal",
        kind: "homework",
        title: `${course.name}: ${a.name}`,
        url: a.html_url as string,
        due_at: due,
        estimate_min: null,
        status: done ? "done" : "open",
        important: false,
        meta: { course: course.name, points: typeof a.points_possible === "number" ? a.points_possible : null, submission_types: Array.isArray(a.submission_types) ? a.submission_types : [] },
      });
    }
  }
  return result;
}

/** Course and assignment ids from an assignment link `/courses/<c>/assignments/<a>`. */
function linkIds(link: unknown): { course: string; assignment: string } | null {
  if (typeof link !== "string") return null;
  let path: string;
  try {
    path = new URL(link, "https://canvas.invalid").pathname;
  } catch {
    return null;
  }
  const m = /^\/courses\/(\d+)\/assignments\/(\d+)\/?$/.exec(path);
  return m ? { course: m[1], assignment: m[2] } : null;
}

const ZONED = /(?:Z|[+-]\d{2}:?\d{2})$/i;
const LOCAL = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?$/;

/** An ISO date-time as a UTC instant; a value with no zone is read in the profile time zone `tz`. */
export function toUtc(value: string, tz: string): string {
  if (ZONED.test(value)) {
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) throw new ParseError("unreadable due date");
    return d.toISOString();
  }
  const m = LOCAL.exec(value);
  if (!m) throw new ParseError("unreadable due date");
  const [y, mo, d, h = "0", mi = "0", s = "0"] = m.slice(1);
  const wall = Date.UTC(+y, +mo - 1, +d, +h, +mi, +s);
  // The zone's offset at that wall time: guess with the offset at the wall time read as UTC, then correct once.
  let t = wall - offsetMs(wall, tz);
  t = wall - offsetMs(t, tz);
  return new Date(t).toISOString();
}

/** Offset of `tz` from UTC at instant `t`, in ms (New York in winter: -5h). */
function offsetMs(t: number, tz: string): number {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(new Date(t));
  const n = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  return Date.UTC(n("year"), n("month") - 1, n("day"), n("hour"), n("minute"), n("second")) - Math.floor(t / 1000) * 1000;
}

/** Throws ParseError("no courses" | "no assignments") when the run read nothing. */
export function checkCounts(courses: number, assignments: number): void {
  if (courses === 0) throw new ParseError("no courses: the Canvas dashboard listed no courses (page changed or not signed in?)");
  if (assignments === 0) throw new ParseError("no assignments: no course's assignment list loaded any assignments (page changed?)");
}
