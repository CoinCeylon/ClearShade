/**
 * How an error is written to a log: `serialiseError(error)` gives a plain object for the `err`
 * field of a log line. It has no dependency and logs nothing itself, so every service's logger can
 * use it (pino: `serializers: { err: serialiseError }`).
 *
 * A database error is the reason it exists. A failed query's error carries the query text and its
 * parameters in its message (Drizzle: "Failed query: insert into … params: …"), and PostgreSQL adds
 * the offending row or key ("Key (email)=(…) already exists"). Those values can be an email, a
 * password hash, a bill number or a salt, and none of them may reach a log. So for a database
 * error, and for every error in a chain of causes that holds one, only this is kept:
 *
 *   type        the error's class
 *   code        the PostgreSQL code (23505) or the system's (ECONNREFUSED)
 *   constraint  the constraint, table and column PostgreSQL names, when it names them
 *   stack       where it was thrown: the "at …" lines only, never the first line with the message
 *
 * Any other error keeps its message and its stack, as a developer needs them. The request ID is
 * not here: the logger puts it on the line.
 */
export type LoggedError = {
  type: string;
  message?: string;
  stack?: string;
  code?: string;
  statusCode?: number;
  /** Set on a database error: its message, query and parameters were left out on purpose. */
  database?: true;
  constraint?: string;
  table?: string;
  column?: string;
  cause?: LoggedError;
};

const MAX_CAUSES = 5;
const CODE = /^[A-Za-z0-9_]{1,40}$/;
const IDENTIFIER = /^[A-Za-z0-9_.]{1,128}$/;
const SQLSTATE = /^[0-9A-Z]{5}$/;
const DATABASE_ERROR_NAMES = new Set([
  "DrizzleQueryError",
  "DrizzleError",
  "TransactionRollbackError",
  "DatabaseError",
]);

type Fields = Record<string, unknown>;

const fieldsOf = (error: unknown): Fields =>
  typeof error === "object" && error !== null ? (error as Fields) : {};

/** Whether an error came from the database driver or the query builder. */
export function isDatabaseError(error: unknown): boolean {
  const fields = fieldsOf(error);
  if (typeof fields.name === "string" && DATABASE_ERROR_NAMES.has(fields.name)) return true;
  // The query builder's error: the query and its parameters ride along.
  if ("query" in fields || "params" in fields || "parameters" in fields) return true;
  // PostgreSQL's own error: a five-character code and a severity, or the row and key it names.
  if (typeof fields.code === "string" && SQLSTATE.test(fields.code) && typeof fields.severity === "string")
    return true;
  return "detail" in fields || "internalQuery" in fields;
}

/** The error and its causes, outermost first, as far as they are followed. */
function chain(error: unknown): unknown[] {
  const errors: unknown[] = [];
  for (let current = error; current !== undefined && current !== null && errors.length <= MAX_CAUSES;) {
    if (errors.includes(current)) break;
    errors.push(current);
    current = fieldsOf(current).cause;
  }
  return errors;
}

/** The lines of a stack that say where, without the first lines, which repeat the message. */
function frames(stack: unknown): string | undefined {
  if (typeof stack !== "string") return undefined;
  const lines = stack.split("\n").filter((line) => /^\s+at /.test(line));
  return lines.length === 0 ? undefined : lines.join("\n");
}

function typeOf(error: unknown): string {
  if (error instanceof Error) return error.constructor.name === "Error" ? error.name : error.constructor.name;
  const name = fieldsOf(error).name;
  return typeof name === "string" && IDENTIFIER.test(name) ? name : typeof error;
}

function one(error: unknown, quiet: boolean): LoggedError {
  const fields = fieldsOf(error);
  const logged: LoggedError = { type: typeOf(error) };
  if (typeof fields.code === "string" && CODE.test(fields.code)) logged.code = fields.code;
  if (typeof fields.statusCode === "number") logged.statusCode = fields.statusCode;

  if (quiet) {
    if (isDatabaseError(error)) logged.database = true;
    for (const name of ["constraint", "table", "column"] as const) {
      const value = fields[name];
      if (typeof value === "string" && IDENTIFIER.test(value)) logged[name] = value;
    }
    const where = frames(fields.stack);
    if (where !== undefined) logged.stack = where;
    return logged;
  }

  if (!(error instanceof Error)) {
    // Something that is not an error was thrown. What it holds is unknown, so it is not written out.
    logged.message = "a value that is not an error was thrown";
    return logged;
  }
  logged.message = error.message;
  if (typeof error.stack === "string") logged.stack = error.stack;
  return logged;
}

/**
 * The `err` field of a log line. If the error or any of its causes is a database error, no message
 * of the whole chain is written: a wrapper's message often repeats its cause's.
 */
export function serialiseError(error: unknown): LoggedError {
  const errors = chain(error);
  const quiet = errors.some(isDatabaseError);
  let logged: LoggedError | undefined;
  for (const current of errors.reverse()) {
    const next = one(current, quiet);
    if (logged !== undefined) next.cause = logged;
    logged = next;
  }
  return logged ?? one(error, false);
}
