import type { TaskInput } from "@ops-hub/client";

/** A made-up task; no real Canvas or mail content. */
export function task(over: Partial<TaskInput> = {}): TaskInput {
  return {
    source: "canvas",
    source_id: "101:2001",
    lane: "personal",
    kind: "homework",
    title: "Course A: Worksheet 1",
    url: "https://canvas.example.test/courses/101/assignments/2001",
    due_at: "2026-12-01T04:59:00.000Z",
    estimate_min: null,
    status: "open",
    important: false,
    meta: {},
    ...over,
  };
}
