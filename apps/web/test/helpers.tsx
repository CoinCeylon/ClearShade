import { ToastProvider, TooltipProvider } from "@clearshade/ui";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, render } from "@testing-library/react";
import axe from "axe-core";
import type { ReactElement } from "react";
import { vi } from "vitest";

import { makeQueryClient } from "@/app/providers";

/** A stand-in answer from the API. */
export function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  const problem = status >= 400;
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { "content-type": problem ? "application/problem+json" : "application/json", ...headers },
  });
}

export function problem(status: number, slug: string, extra: Record<string, unknown> = {}): Response {
  return json(status, { type: `urn:clearshade:problem:${slug}`, title: slug, status, ...extra });
}

type Route = (request: { method: string; body: unknown; query: URLSearchParams }) => Response;

/**
 * Replaces `fetch` with a table of answers keyed by "METHOD /path". Any call that is not in the
 * table fails the test, so a test cannot pass by reaching a server.
 */
export function stubApi(routes: Record<string, Route | Response>) {
  const calls: { key: string; init: RequestInit | undefined }[] = [];
  const fetchStub = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
      "http://localhost",
    );
    const key = `${(init?.method ?? "GET").toUpperCase()} ${url.pathname.replace(/^\/mock-api/, "")}`;
    calls.push({ key, init });
    const route = routes[key];
    if (!route) return Promise.reject(new TypeError(`Unexpected request in test: ${key}`));
    const body: unknown = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    const response =
      typeof route === "function"
        ? route({ method: init?.method ?? "GET", body, query: url.searchParams })
        : route;
    return Promise.resolve(response.clone());
  });
  vi.stubGlobal("fetch", fetchStub);
  return { calls, fetchStub };
}

/** Renders inside the same providers as the app, with a fresh cache per test. */
export function renderApp(ui: ReactElement) {
  const client = makeQueryClient();
  // A test asserts on the first answer; waiting out retry delays would only slow it down.
  client.setDefaultOptions({ queries: { ...client.getDefaultOptions().queries, retryDelay: 0 } });
  return render(
    <QueryClientProvider client={client}>
      <TooltipProvider delayDuration={0}>
        <ToastProvider>{ui}</ToastProvider>
      </TooltipProvider>
    </QueryClientProvider>,
  );
}

/**
 * What the page's live regions say now, joined. The toast region is one of them and is usually
 * empty, so a test asks for the words and not for "the" status.
 */
export function statusText(container: ParentNode = document): string {
  return [...container.querySelectorAll('[role="status"]')]
    .map((region) => region.textContent.trim())
    .filter(Boolean)
    .join(" | ");
}

/**
 * Accessibility problems that axe rates serious or critical. Colour contrast is left to
 * packages/ui/test/tokens.contrast.test.ts: jsdom draws nothing, so axe cannot measure it here.
 */
export async function seriousViolations(container: Element): Promise<string[]> {
  const results = await axe.run(container, { rules: { "color-contrast": { enabled: false } } });
  return results.violations
    .filter((violation) => violation.impact === "serious" || violation.impact === "critical")
    .map(
      (violation) =>
        `${violation.id}: ${violation.help} (${violation.nodes.map((node) => node.target.join(" ")).join(", ")})`,
    );
}

/**
 * Stands in for the browser's visibility observer, which jsdom does not have. Nothing counts as
 * in view until `reveal()` is called, so a test can show what a page asks for before and after
 * a section is scrolled to.
 */
export function stubVisibility() {
  const watching = new Set<IntersectionObserverCallback>();
  class Observer {
    constructor(private readonly callback: IntersectionObserverCallback) {}
    observe() {
      watching.add(this.callback);
    }
    unobserve() {}
    disconnect() {
      watching.delete(this.callback);
    }
    takeRecords() {
      return [];
    }
  }
  vi.stubGlobal("IntersectionObserver", Observer);
  return {
    reveal: () =>
      act(() => {
        for (const callback of [...watching])
          callback([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver);
      }),
  };
}
