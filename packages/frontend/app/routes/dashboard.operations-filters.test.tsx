import assert from "node:assert/strict";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import ApiFailures from "./dashboard.api-failures";
import { parseFilters } from "./dashboard.api-failures.helpers";

vi.mock("../lib/server/auth.server", () => ({ requireSystemAdminUser: vi.fn() }));
vi.mock("../lib/server/bootstrap.server", () => ({ ensureRuntimeStarted: vi.fn() }));

function enter(input: HTMLInputElement, value: string): void {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("API failure filters", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  let router: ReturnType<typeof createMemoryRouter>;

  beforeEach(async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    router = createMemoryRouter(
      [
        {
          Component: ApiFailures,
          HydrateFallback: () => null,
          loader({ request }) {
            const { filter, invalid, raw } = parseFilters(new URL(request.url));
            const status = filter.httpStatus ?? 403;
            return {
              failures:
                invalid.length === 0
                  ? [
                      {
                        createdAt: "2026-12-07T12:00:00.000Z",
                        httpStatus: status,
                        id: `failure-${status}`,
                        reasonCategory: "scope_missing",
                        reasonMessage: `Failure with status ${status}`,
                        requestMethod: "POST",
                        requestPath: "/api/send",
                      },
                    ]
                  : [],
              filters: raw,
              invalid,
              locale: "en",
              profiles: [],
            };
          },
          path: "/api-failures",
        },
      ],
      { initialEntries: ["/api-failures?httpStatus=403"] },
    );
    await vi.waitFor(() => {
      expect(router.state.initialized).toBe(true);
    });
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    router.dispose();
    container.remove();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("keeps the previous result for incomplete or invalid status and commits the latest valid status", async () => {
    const provider = <RouterProvider router={router} />;
    // eslint-disable-next-line testing-library/no-unnecessary-act -- React DOM render needs act.
    act(() => {
      root.render(provider);
    });
    vi.useFakeTimers();
    const input = container.querySelector<HTMLInputElement>('input[name="httpStatus"]');
    assert(input);
    input.focus();

    act(() => {
      enter(input, "40");
    });
    expect(container.textContent).toContain("Showing the previous results");
    expect(container.querySelector("tbody")?.textContent).toContain("Failure with status 403");
    expect(router.state.location.search).toBe("?httpStatus=403");

    act(() => {
      enter(input, "999");
    });
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(container.textContent).toContain("Enter an HTTP status between 100 and 599.");
    expect(router.state.location.search).toBe("?httpStatus=403");

    await act(async () => {
      enter(input, "401");
      enter(input, "404");
      await Promise.resolve();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(container.querySelector("tbody")?.textContent).toContain("Failure with status 404");
    expect(router.state.location.search).toBe("?httpStatus=404");
    expect(document.activeElement).toBe(input);

    await act(async () => {
      await router.navigate(-1);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(350);
    });
    expect(input.value).toBe("403");
    expect(router.state.location.search).toBe("?httpStatus=403");

    await act(async () => {
      await router.navigate(1);
    });
    expect(input.value).toBe("404");

    await act(async () => {
      enter(input, "");
      await Promise.resolve();
    });
    expect(router.state.location.search).toBe("");
    expect(container.querySelector("tbody")?.textContent).toContain("Failure with status 403");

    await act(async () => {
      await router.navigate(-1);
    });
    expect(input.value).toBe("404");
    expect(container.querySelector("tbody")?.textContent).toContain("Failure with status 404");
  });
});
