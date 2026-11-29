import { readFileSync } from "node:fs";

export const fixture = () => JSON.parse(readFileSync(new URL("./fixtures/sentry-error.json", import.meta.url), "utf8"));

type Overrides = { eventId?: string; value?: string; type?: string; userId?: string | null; fn?: string; project?: string };

/** Sentry `error` webhook body built from the fixture, with the fields tests vary. */
export function sentryPayload(o: Overrides = {}) {
  const body = fixture();
  const err = body.data.error;
  if (o.eventId) err.event_id = o.eventId;
  if (o.project) err.project = o.project;
  const exc = err.exception.values[0];
  if (o.value !== undefined) exc.value = o.value;
  if (o.type) exc.type = o.type;
  if (o.fn) exc.stacktrace.frames[2].function = o.fn;
  if (o.userId === null) delete err.user;
  else if (o.userId) err.user = { id: o.userId };
  return body;
}

let counter = 0;
export const eventId = () => (++counter).toString(16).padStart(32, "0");
