import { NextResponse, type NextRequest } from "next/server";

import { config } from "@/lib/config";
import type { Role } from "@/lib/nav";

/*
 * STAND-IN for the platform API's session endpoints. Delete this folder when #15 is merged.
 *
 * It exists so the shell can be built and shown before the API has sign-in. It answers only when
 * no API URL is configured (`NEXT_PUBLIC_API_URL` unset); with a real API configured every path
 * here is a 404. It protects nothing: the users are fictional and the cookie is just a user ID.
 * It copies the API's contract (httpOnly cookie, CSRF header on POST, problem details) so that the
 * client code written against it works unchanged against the real thing.
 */

type StandInUser = {
  id: string;
  name: string;
  email: string;
  organisation: { id: string; name: string };
  role: Role;
};

const USERS: StandInUser[] = [
  {
    id: "demo-carrier",
    name: "Nimal Perera",
    email: "nimal@serendib-lines.example",
    organisation: { id: "org-carrier", name: "Serendib Ocean Lines" },
    role: "carrier",
  },
  {
    id: "demo-exporter",
    name: "Ayesha Fernando",
    email: "ayesha@ceylon-leaf.example",
    organisation: { id: "org-exporter", name: "Ceylon Leaf Exports" },
    role: "exporter",
  },
  {
    id: "demo-importer",
    name: "Jonas Weber",
    email: "jonas@hanse-tea.example",
    organisation: { id: "org-importer", name: "Hanse Tea Import" },
    role: "importer",
  },
  {
    id: "demo-admin",
    name: "Dilini Jayasuriya",
    email: "dilini@clearshade.example",
    organisation: { id: "org-consortium", name: "ClearShade Consortium" },
    role: "admin",
  },
];

/** Not a secret: the one password the stand-in accepts for the fictional users above. */
const STAND_IN_PASSWORD = "clearshade-demo";
const COOKIE = "cs_standin_session";

function problem(
  status: number,
  slug: string,
  title: string,
  request: NextRequest,
  detail?: string,
): NextResponse {
  const requestId = crypto.randomUUID();
  return NextResponse.json(
    {
      type: `urn:clearshade:problem:${slug}`,
      title,
      status,
      ...(detail ? { detail } : {}),
      instance: request.nextUrl.pathname,
      requestId,
    },
    { status, headers: { "content-type": "application/problem+json", "x-request-id": requestId } },
  );
}

function currentUser(request: NextRequest): StandInUser | undefined {
  const id = request.cookies.get(COOKIE)?.value;
  return USERS.find((user) => user.id === id);
}

function csrfFor(user: StandInUser): string {
  return `standin-csrf-${user.id}`;
}

function signedIn(user: StandInUser): NextResponse {
  const response = new NextResponse(null, { status: 204 });
  response.cookies.set(COOKIE, user.id, {
    httpOnly: true,
    sameSite: "strict",
    path: "/",
    maxAge: 8 * 60 * 60,
  });
  return response;
}

function route(request: NextRequest): string | undefined {
  if (!config.standIn) return undefined;
  return request.nextUrl.pathname.replace(/^\/mock-api/, "");
}

export function GET(request: NextRequest): NextResponse {
  switch (route(request)) {
    case "/v1/auth/session": {
      const user = currentUser(request);
      if (!user) return problem(401, "unauthenticated", "Not signed in", request);
      const { organisation, role, ...person } = user;
      return NextResponse.json({
        user: person,
        organisation,
        role,
        csrfToken: csrfFor(user),
        demoMode: true,
      });
    }
    case "/v1/auth/demo-users":
      return NextResponse.json(
        USERS.map((user) => ({
          id: user.id,
          name: user.name,
          organisation: user.organisation.name,
          role: user.role,
        })),
      );
    default:
      return problem(404, "not-found", "Not found", request);
  }
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  const path = route(request);
  if (path === undefined) return problem(404, "not-found", "Not found", request);
  const body: unknown = await request.json().catch(() => undefined);
  const field = (name: string): string | undefined => {
    const value =
      typeof body === "object" && body !== null ? (body as Record<string, unknown>)[name] : undefined;
    return typeof value === "string" ? value : undefined;
  };

  if (path === "/v1/auth/sign-in") {
    const user = USERS.find((candidate) => candidate.email === field("email")?.toLowerCase());
    // One answer for a wrong email and a wrong password, as the real API gives.
    if (!user || field("password") !== STAND_IN_PASSWORD)
      return problem(401, "unauthenticated", "Sign-in failed", request);
    return signedIn(user);
  }
  if (path === "/v1/auth/demo-sign-in") {
    const user = USERS.find((candidate) => candidate.id === field("userId"));
    if (!user) return problem(400, "validation-error", "Unknown demo user", request);
    return signedIn(user);
  }

  // Everything below needs a session and its CSRF token, as on the real API.
  const user = currentUser(request);
  if (path === "/v1/auth/sign-out") {
    const response = new NextResponse(null, { status: 204 });
    response.cookies.delete(COOKIE);
    return response;
  }
  if (path === "/v1/demo/reset") {
    if (!user) return problem(401, "unauthenticated", "Not signed in", request);
    if (request.headers.get("x-csrf-token") !== csrfFor(user))
      return problem(403, "csrf-failed", "CSRF check failed", request);
    return new NextResponse(null, { status: 204 });
  }
  return problem(404, "not-found", "Not found", request);
}
