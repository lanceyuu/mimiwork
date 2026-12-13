import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { Connector } from "../../api";
import { LANGS, setLang, tr } from "../../i18n";
import { LockedAccount, LockedStorageNotice } from "./LockedAccount";

afterEach(() => {
  cleanup();
  setLang("en");
  vi.unstubAllGlobals();
});

it("translates storage warnings and recovery actions in every supported language", () => {
  for (const { value } of LANGS) {
    if (value === "en") continue;
    setLang(value);
    for (const message of [
      "Unlock your computer’s secure storage and try again.",
      "Storage locked", "Locked", "Some accounts locked", "Saved connections",
      "Refresh", "Disconnect", "Could not disconnect. Try again.",
    ]) {
      expect(tr(message)).not.toBe(message);
    }
  }
});

it("keeps a locked account visible when a confirmed removal fails", async () => {
  setLang("fr");
  const onChanged = vi.fn();
  const address = "work@example.org";
  const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: false })));
  vi.stubGlobal("fetch", fetch);
  render(
    <>
      <LockedStorageNotice c={{ vault_locked: true } as Connector} onRetry={onChanged} />
      <LockedAccount connector="gmail" address={address} isDefault onChanged={onChanged} />
    </>
  );
  expect(screen.getByRole("status").textContent).toContain("Déverrouillez le stockage sécurisé");
  fireEvent.click(screen.getByRole("button", { name: "Déconnecter" }));
  expect(fetch).not.toHaveBeenCalled();
  fireEvent.click(screen.getByTestId("confirm-accept"));
  expect((await screen.findByRole("alert")).textContent).toContain("Impossible de se déconnecter");
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(screen.getByText(address)).toBeTruthy();
  expect(onChanged).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Actualiser" }));
  expect(onChanged).toHaveBeenCalledTimes(1);
});
