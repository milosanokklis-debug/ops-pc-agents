// Maps the JSON the Canvas pages load to hub Tasks. Pure: no browser, no network.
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

/** Courses from the dashboard: dashboard cards, else the GraphQL enrollments. */
export function parseCourses(_json: CollectedJson[]): Course[] {
  return [];
}

/** Tasks from one course's assignment list: assignment_groups joined with students/submissions. */
export function mapCourse(_course: Course, _json: CollectedJson[], _tz: string): CourseResult {
  return { tasks: [], assignments: 0, unparsed: 0 };
}

/** An ISO date-time as a UTC instant; a value with no zone is read in the profile time zone `tz`. */
export function toUtc(value: string, _tz: string): string {
  return value;
}

/** Throws ParseError("no courses" | "no assignments") when the run read nothing. */
export function checkCounts(_courses: number, _assignments: number): void {}
