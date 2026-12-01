import React from "react";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import App, { MODE_LINES, PAGES } from "./App.jsx";
import { HELP_SECTIONS } from "./helpContent.js";
import { catalog, mockFetch } from "./test/fixtures.js";

beforeEach(() => { localStorage.clear(); window.location.hash = ""; vi.stubGlobal("fetch", vi.fn(mockFetch({ "GET /api/catalog": catalog, "GET /api/info": { mode: "local", hosted: false, source: "mock", realAvailable: false } }))); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); delete document.documentElement.dataset.theme; delete document.documentElement.dataset.present; });

test("the mode modal carries the hostile-on-purpose line over every page, the old banner is gone, and the skip link is on every page", async () => {
  render(<App />);
  await screen.findByTestId("mode-modal");
  expect(screen.getByTestId("mode-modal")).toHaveTextContent(/deliberately hostile/i);
  expect(screen.getByTestId("mode-modal")).toHaveTextContent(/reserved \.invalid or example name/);
  expect(screen.getByTestId("mode-modal")).toHaveTextContent(/inert/i);
  expect(screen.queryByTestId("banner")).toBeNull();
  expect(document.querySelector("main > .banner")).toBeNull();
  expect(screen.getByRole("link", { name: "Skip to content" })).toHaveAttribute("href", "#main");
  for (const [id, label] of PAGES) {
    window.location.hash = `#/${id}`;
    window.dispatchEvent(new HashChangeEvent("hashchange"));
    expect(await screen.findByRole("link", { name: label })).toHaveAttribute("aria-current", "page");
    expect(screen.getByTestId("mode-modal")).toBeInTheDocument();
    expect(screen.queryByTestId("banner")).toBeNull();
  }
});

test("the standard shell: a shell bar, the MOCK modal, one h1 that names the page", async () => {
  render(<App />);
  await screen.findByTestId("mode-modal");
  expect(document.querySelectorAll("header.shell-bar")).toHaveLength(1);
  const main = screen.getByRole("main");
  expect(main.contains(screen.getByTestId("mode-modal"))).toBe(false); // the modal sits beside main, over the page
  expect(screen.getByTestId("mode-modal")).toHaveTextContent(/MOCK/);
  expect(screen.getByTestId("mode-modal")).toHaveAttribute("data-mode", "mock");
  const titles = [["gallery", "Card poison gallery"], ["run", "Run the delegation"], ["roundtrip", "Card round trip: the agent changed overnight"], ["limits", "Honest limits"], ["diagram", "How the pin sits in the path"]];
  for (const [id, title] of titles) {
    window.location.hash = `#/${id}`;
    window.dispatchEvent(new HashChangeEvent("hashchange"));
    expect(await screen.findByRole("heading", { level: 1, name: title })).toBeInTheDocument();
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
  }
});

test("the five pages are gallery, run, round trip, limits and diagram", () => {
  expect(PAGES.map(([id]) => id)).toEqual(["gallery", "run", "roundtrip", "limits", "diagram"]);
});

test("the theme picker and the presenter toggle set the presenter flag", async () => {
  render(<App />);
  await userEvent.selectOptions(screen.getByTestId("theme-select"), "light");
  expect(document.documentElement.dataset.theme).toBe("light");
  await userEvent.selectOptions(screen.getByTestId("theme-select"), "dark");
  expect(document.documentElement.dataset.theme).toBe("dark");
  const present = screen.getByTestId("presenter");
  await userEvent.click(present);
  expect(present).toHaveAttribute("aria-pressed", "true");
  expect(document.documentElement.dataset.present).toBe("1");
});

test("the Mock modal line is exact about loopback: it does not claim 'no network call', and it still says hostile and reserved names", () => {
  const sentences = (t) => t.split(/(?<=\.)\s+(?=[A-Z])/).filter(Boolean);
  expect(MODE_LINES.mock).not.toMatch(/no network call/i);
  expect(MODE_LINES.mock).toMatch(/nothing off this machine/);
  expect(MODE_LINES.mock).toMatch(/deliberately hostile/);
  expect(MODE_LINES.mock).toMatch(/reserved \.invalid or example name/);
  expect(sentences(MODE_LINES.mock).length).toBe(2);
});

test("the Help text says what is sent per mode: Mock nothing, Real only the gateway check, with its handshake and session close named", () => {
  const all = HELP_SECTIONS.flatMap((s) => s.body).join("\n");
  expect(all).not.toMatch(/nothing is sent anywhere\./);
  expect(all).toMatch(/In Mock nothing is sent anywhere; Real sends only the gateway check described under Mock and Real/);
  expect(all).not.toMatch(/only the two gateway calls/);
  expect(all).not.toMatch(/no network call of any kind/);
  // The section it points to lists every call: the request pair, the handshake and the session close.
  const mockAndReal = HELP_SECTIONS.find((s) => s.heading === "Mock and Real").body.join("\n");
  expect(mockAndReal).toMatch(/tools\/list/);
  expect(mockAndReal).toMatch(/tools\/call/);
  expect(mockAndReal).toMatch(/initialize handshake/);
  expect(mockAndReal).toMatch(/session close/);
});

test("the Real modal line names the handshake and the session close, not just the two requests, in two sentences", () => {
  const sentences = (t) => t.split(/(?<=\.)\s+(?=[A-Z])/).filter(Boolean);
  expect(MODE_LINES.real).toMatch(/deliberately hostile/);
  expect(MODE_LINES.real).toMatch(/tools\/list/);
  expect(MODE_LINES.real).toMatch(/tools\/call/);
  expect(MODE_LINES.real).toMatch(/initialize handshake/);
  expect(MODE_LINES.real).toMatch(/session close/);
  expect(MODE_LINES.real).not.toMatch(/only network call/);
  expect(sentences(MODE_LINES.real).length).toBe(2);
});

test("the Real modal line and the Help text carry the same facts: the probe is skipped when the tools/list is refused, each request has its own session, the handshake is per session", () => {
  const SKIP = "(skipped if the tools/list is refused)";
  const help = HELP_SECTIONS.find((s) => s.heading === "Mock and Real").body.join("\n");
  expect(MODE_LINES.real).toContain(SKIP);
  expect(help).toContain(SKIP);
  for (const text of [MODE_LINES.real, help]) {
    expect(text).toMatch(/each in its own MCP session/);
    expect(text).toMatch(/initialize handshake/);
    expect(text).toMatch(/session close/);
  }
  expect(help).toMatch(/initialize handshake is repeated for each session that runs/);
});
