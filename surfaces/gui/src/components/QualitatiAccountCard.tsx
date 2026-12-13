/** QualiTaTi account card (Settings → Models).
 *
 * Sign in with a QualiTaTi account and model calls can spend its credit balance:
 * the sidecar mints a personal API key and configures the `qualitati` provider,
 * so "Mimi Hound · QualiTaTi credits" appears in the model picker with no key-pasting.
 * Signed in, the card shows the live balance; signed out, a two-field form
 * (+ an MFA code step when the account has it enabled).
 *
 * The password goes to the local sidecar over loopback and from there straight
 * to QualiTaTi's /api/login — it is never stored anywhere.
 */
import { useEffect, useState } from "react";
import {
  QualitatiStatus,
  addModel,
  getSettings,
  qualitatiFootprint,
  qualitatiRegion,
  qualitatiSetRegion,
  qualitatiLogin,
  qualitatiLogout,
  qualitatiReconnect,
  qualitatiRegister,
  qualitatiSocialPoll,
  qualitatiSocialProviders,
  qualitatiSocialStart,
  qualitatiStatus,
  qualitatiVerifyMfa,
  testModel,
  type ModelSettings,
  type QualitatiFootprint,
  type QualitatiRegion,
  type QualitatiSite,
  type QualitatiSocialProvider,
  QUALITATI_SITE_PROVIDER,
  QUALITATI_SITE_URL,
  type QualitatiRegisterResult,
} from "../api";
import mimiMark from "../assets/mimi/mimi-line.png";
import { openExternal } from "../tauri";
import { ReportProblem } from "./ReportProblem";
import { Icon } from "./Icon";

// Password policy mirrors QualiTaTi's server rule (auth.validate_password_complexity) so the
// form can say no BEFORE a round trip; the server's own message is still shown if it disagrees.
export function passwordPolicyProblem(pw: string): string | null {
  if (pw.length < 8) return "at least 8 characters";
  if (!/[A-Z]/.test(pw)) return "an uppercase letter";
  if (!/[a-z]/.test(pw)) return "a lowercase letter";
  if (!/[0-9]/.test(pw)) return "a number";
  if (!/[^A-Za-z0-9]/.test(pw)) return "a special character";
  return null;
}

// The gateway's three tiers, in the order a user meets them: free first, then by price.
const MIMI_TIER_DEFS = [
  { id: "mimi-puppy", label: "Mimi Puppy", blurb: "fastest · free every day" },
  { id: "mimi-hound", label: "Mimi Hound", blurb: "robust · free every day" },
  { id: "mimi-wolf", label: "Mimi Wolf", blurb: "powerful · spends credits" },
  { id: "mimi-werewolf", label: "Mimi Werewolf", blurb: "frontier · the strongest tier" },
] as const;

const SOCIAL_LABEL: Record<QualitatiSocialProvider, string> = { google: "Google", microsoft: "Microsoft" };
const SOCIAL_MARK: Record<QualitatiSocialProvider, JSX.Element> = {
  google: (
    <svg width="15" height="15" viewBox="0 0 48 48" aria-hidden="true">
      <path fill="#FFC107" d="M43.6 20.5H42V20H24v8h11.3C33.7 32.7 29.2 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 12.9 4 4 12.9 4 24s8.9 20 20 20 20-8.9 20-20c0-1.3-.1-2.3-.4-3.5z" />
      <path fill="#FF3D00" d="M6.3 14.7l6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z" />
      <path fill="#4CAF50" d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.2 0-9.6-3.3-11.3-8l-6.5 5C9.5 39.6 16.2 44 24 44z" />
      <path fill="#1976D2" d="M43.6 20.5H42V20H24v8h11.3c-.8 2.2-2.2 4.2-4.1 5.6l6.2 5.2C41.4 35.2 44 30 44 24c0-1.3-.1-2.3-.4-3.5z" />
    </svg>
  ),
  microsoft: (
    <svg width="13" height="13" viewBox="0 0 21 21" aria-hidden="true">
      <rect x="1" y="1" width="9" height="9" fill="#F25022" />
      <rect x="11" y="1" width="9" height="9" fill="#7FBA00" />
      <rect x="1" y="11" width="9" height="9" fill="#00A4EF" />
      <rect x="11" y="11" width="9" height="9" fill="#FFB900" />
    </svg>
  ),
};

const fmtCarbon = (g: number) => (g < 1 ? `${(g * 1000).toFixed(0)} mg` : g < 1000 ? `${g.toFixed(2)} g` : `${(g / 1000).toFixed(2)} kg`);
const fmtWater = (l: number) => (l < 1 ? `${(l * 1000).toFixed(1)} mL` : `${l.toFixed(2)} L`);

export function QualitatiAccountCard({ onChanged, site = "global" }: { onChanged?: () => void; site?: QualitatiSite }) {
  // One card per site: QualiTaTi (global) and 质见中国 are separate accounts, providers
  // and credits, so each card signs in, shows a balance and lists its own tier ids.
  const cn = site === "cn";
  const siteUrl = QUALITATI_SITE_URL[site];
  const tid = (id: string) => (cn ? `${id}-cn` : id);
  const tiers = MIMI_TIER_DEFS.map((t) => ({ ...t, id: `${QUALITATI_SITE_PROVIDER[site]}:${t.id}` }));
  const [state, setState] = useState<QualitatiStatus | null>(null);
  const [footprint, setFootprint] = useState<QualitatiFootprint | null>(null);
  const [region, setRegion] = useState<QualitatiRegion | null>(null);
  const [regionSaving, setRegionSaving] = useState(false);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [phase, setPhase] = useState<"idle" | "busy" | "mfa">("idle");
  const [error, setError] = useState<string | null>(null);
  // Signed-out card has two faces: sign in (default) and create account — the same
  // registration qualitati.com/register offers, minus leaving the app. §(owner ask 2026-08-21)
  const [reconnecting, setReconnecting] = useState(false);
  const [reconnectError, setReconnectError] = useState<string | null>(null);
  const [mode, setMode] = useState<"signin" | "register">("signin");
  const [email, setEmail] = useState("");
  const [confirm, setConfirm] = useState("");
  const [invite, setInvite] = useState("");
  const [terms, setTerms] = useState(false);
  const [registered, setRegistered] = useState<string | null>(null);
  // The three tiers, shown right here once signed in. A user who has just signed in should
  // SEE the models they can now use — hunting for them in the composer's picker (and not
  // finding them, when the curated list didn't pick them up) is how this went wrong twice.
  const [settings, setSettings] = useState<ModelSettings | null>(null);
  const [testing, setTesting] = useState<string | null>(null);
  const [tested, setTested] = useState<Record<string, { ok: boolean; text: string }>>({});
  const refreshSettings = () => getSettings().then(setSettings).catch(() => setSettings(null));

  // Google/Microsoft: the provider page opens in the user's browser and lands back on the
  // sidecar; the card polls until it does. Only offered when the site says the app can
  // finish the sign-in itself (never on 质见中国).
  const [socialProviders, setSocialProviders] = useState<QualitatiSocialProvider[]>([]);
  const [socialWaiting, setSocialWaiting] = useState<QualitatiSocialProvider | null>(null);

  // A status call that fails (sidecar still booting, dead, or unreachable) used to leave
  // `state` null, which rendered NOTHING - the only sign-in form in the app disappeared,
  // so a signed-out user had no way back in (user report 2026-10-16). Fall back to
  // signed-out: the form shows, and a login attempt reports the real error.
  const refresh = () =>
    qualitatiStatus(site)
      .then(setState)
      .catch(() => setState({ ok: false, signed_in: false, error: "server unreachable" }));
  useEffect(() => {
    refresh();
    qualitatiSocialProviders(site).then(setSocialProviders).catch(() => setSocialProviders([]));
  }, []);
  useEffect(() => {
    if (!socialWaiting) return;
    // The server's sign-in window is 15 minutes; stop asking well after any human would.
    const giveUp = Date.now() + 10 * 60_000;
    const timer = window.setInterval(async () => {
      const r = await qualitatiSocialPoll().catch(() => null);
      if (r?.pending && Date.now() < giveUp) return;
      window.clearInterval(timer);
      setSocialWaiting(null);
      finish(r && !r.pending ? r : { ok: false, signed_in: false, error: "The sign-in took too long. Try again." });
    }, 1500);
    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [socialWaiting]);
  const startSocial = async (provider: QualitatiSocialProvider) => {
    setError(null);
    const r = await qualitatiSocialStart(provider, site).catch(() => ({ ok: false, url: undefined, error: "server unreachable" }));
    if (!r.ok || !r.url) {
      setError(r.error || "sign-in could not start");
      return;
    }
    openExternal(r.url);
    setSocialWaiting(provider);
  };
  // Which tiers are already in the picker — read once signed in, and again after a
  // sign-in/reconnect flips that.
  useEffect(() => {
    if (state?.signed_in) void refreshSettings();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state?.signed_in]);
  // The footprint line loads once per Settings visit, only when signed in —
  // measured Scaleway data for the whole Mimi service (server caches 1h).
  useEffect(() => {
    if (state?.signed_in && footprint === null) {
      qualitatiFootprint(site).then(setFootprint).catch(() => setFootprint({ ok: false }));
    }
    // The China site has one domestic lineup — no EU/US model region to choose.
    if (state?.signed_in && region === null && !cn) {
      qualitatiRegion(site).then(setRegion).catch(() => setRegion({ ok: false }));
    }
  }, [state?.signed_in, footprint, region]);

  const finish = (result: QualitatiStatus) => {
    if (!result.ok) {
      setError(result.error || "sign-in failed");
      setPhase("idle");
      return;
    }
    if (result.mfa_required) {
      setError(null);
      setPhase("mfa");
      return;
    }
    setError(null);
    setPassword("");
    setCode("");
    setPhase("idle");
    refresh();
    onChanged?.();
  };

  const submit = async () => {
    setPhase("busy");
    finish(await qualitatiLogin(username, password, site).catch(() => ({ ok: false, signed_in: false, error: "server unreachable" })));
  };
  const submitMfa = async () => {
    setPhase("busy");
    finish(await qualitatiVerifyMfa(code, site).catch(() => ({ ok: false, signed_in: false, error: "server unreachable" })));
  };

  const policy = passwordPolicyProblem(password);
  const canRegister =
    phase !== "busy" &&
    !!username.trim() &&
    /.+@.+\..+/.test(email) &&
    !policy &&
    password === confirm &&
    terms;
  const submitRegister = async () => {
    setPhase("busy");
    setError(null);
    const r = await qualitatiRegister({
      username: username.trim(),
      email: email.trim(),
      password,
      site,
      ...(invite.trim() ? { referrer_code: invite.trim().toUpperCase() } : {}),
    }).catch((): QualitatiRegisterResult => ({ ok: false, error: "server unreachable" }));
    setPhase("idle");
    if (!r.ok) {
      setError(r.error || "registration failed");
      return;
    }
    // QualiTaTi emails a verification link; sign-in works after it's clicked. Flip back to
    // the sign-in face with the username kept, password cleared (never retained past the call).
    setRegistered(
      r.email_sent === false
        ? "Account created, but the verification email could not be sent — contact support@qualitati.com."
        : `Account created — check ${email.trim()} for the verification link, then sign in here.`,
    );
    setPassword("");
    setConfirm("");
    setMode("signin");
  };

  if (!state) return null;

  return (
    <div
      className="rounded-xl border border-line bg-panel px-4 py-3.5 mb-4"
      data-testid={tid("qualitati-card")}
    >
      <div className="flex items-center gap-2.5">
        <img src={mimiMark} alt="" className="w-[26px] h-[26px] shrink-0" draggable={false} />
        <div className="min-w-0 flex-1">
          <div className="text-[13.5px] font-semibold">{cn ? "质见中国账户" : "QualiTaTi account"}</div>
          <div className="text-[12px] text-muted truncate">
            {cn
              ? state.signed_in
                ? state.free_tier?.werewolf_weekly ? "Puppy 和 Hound 共享每日免费额度。Werewolf 每周可免费完成一项限额任务，之后和 Wolf 一样使用积分。" : "Puppy 和 Hound 每日免费，Wolf 和 Werewolf 消耗积分。"
                : "登录质见中国账户：Mimi Puppy 和 Mimi Hound 每日免费，Wolf 和 Werewolf 使用账户积分。无需 API key。"
              : state.signed_in
                ? state.free_tier?.werewolf_weekly ? "Puppy and Hound share a daily allowance. Werewolf includes one limited free task a week, then uses credits like Wolf." : "Puppy and Hound share a daily allowance. Wolf and Werewolf use credits."
                : "Sign in for free Mimi Puppy and Mimi Hound every day — plus your QualiTaTi credits for Wolf and Werewolf. No API key needed."}
          </div>
        </div>
        {state.signed_in && (
          <button
            className="text-[12.5px] text-muted hover:text-ink hover:underline underline-offset-2 shrink-0"
            data-testid={tid("qualitati-signout")}
            onClick={async () => {
              await qualitatiLogout(site);
              refresh();
              onChanged?.();
            }}
          >
            Sign out
          </button>
        )}
      </div>

      {state.signed_in ? (
        <div className="mt-2.5 flex items-center gap-3 text-[12.5px]" data-testid={tid("qualitati-profile")}>
          <span className="font-medium">{state.profile?.username ?? state.username}</span>
          {state.profile ? (
            <>
              <span className="px-1.5 py-0.5 rounded-md bg-accentSoft/50 text-[11.5px] font-semibold">
                {state.profile.credits ?? 0} credits
              </span>
              {state.profile.plan && <span className="text-faint">{state.profile.plan} plan</span>}
              {cn && <span className="text-faint" data-testid={tid("qualitati-site-badge")}>qualitati.cn</span>}
              <button
                type="button"
                className="text-accent hover:underline text-[12px]"
                data-testid={tid("qualitati-topup")}
                title={`Buy credits on ${siteUrl.replace("https://", "")}`}
                onClick={() => openExternal(`${siteUrl}/recharge`)}
              >
                Top up
              </button>
            </>
          ) : (
            <span className="text-faint">{state.error ?? "balance unavailable"}</span>
          )}
        </div>
      ) : null}
      {/* Signed in, but no gateway key — so the three Mimi models are missing from the
        * picker and nothing on screen said why (user report 2026-08-24). Say it, and offer
        * the repair: the sign-in worked, only the key didn't, so no password is needed. */}
      {state.signed_in && state.provider_configured === false ? (
        <div
          className="mt-2.5 rounded-lg border border-warnInk/20 bg-warnSoft/60 px-3 py-2 text-[12px] leading-relaxed"
          data-testid={tid("qualitati-models-missing")}
          role="status"
        >
          <span className="text-ink font-medium">
            The Mimi models aren't connected yet.
          </span>{" "}
          <span className="text-muted">
            You're signed in, but this computer has no key for the model gateway — that's why
            “Mimi Puppy”, “Hound” and “Wolf” aren't in the picker.
          </span>
          <div className="mt-1.5 flex items-center gap-3">
            <button
              className="text-[12px] px-2.5 py-1 rounded-lg bg-ink text-paper disabled:opacity-40"
              data-testid={tid("qualitati-reconnect")}
              disabled={reconnecting}
              onClick={async () => {
                setReconnecting(true);
                const out = await qualitatiReconnect(site).catch(() => ({
                  ok: false,
                  error: "could not reach the server",
                }));
                setReconnecting(false);
                if (out.ok) {
                  await refresh();
                  onChanged?.();
                } else {
                  setReconnectError(out.error || "could not connect the models");
                }
              }}
            >
              {reconnecting ? "Connecting…" : "Connect the models"}
            </button>
            {reconnectError && <span className="text-danger/90">{reconnectError}<ReportProblem error={reconnectError} context="qualitati models" /></span>}
          </div>
        </div>
      ) : null}
      {/* Signing in buys credits AND opens the account's research data. Say so once, here,
        * with the guarantee attached: nothing is fetched until you approve that fetch. */}
      {state.signed_in ? (
        <div
          className="mt-2.5 rounded-lg border border-line bg-paper px-3 py-2 text-[12px] leading-relaxed"
          data-testid={tid("qualitati-data-note")}
        >
          <span className="text-ink font-medium">Your QualiTaTi work is available here.</span>{" "}
          <span className="text-muted">
            Ask for a project, an interview transcript, or a survey's responses and Mimi can
            pull them in to analyse — <span className="text-ink">each retrieval asks your
            approval first</span>, and nothing is fetched on its own.
          </span>
        </div>
      ) : null}
      {/* The three tiers, with a Test that really asks the model to answer. */}
      {state.signed_in ? (
        <div className="mt-2.5" data-testid={tid("qualitati-models")}>
          <div className="text-[11px] text-faint font-semibold mb-1.5">
            Your Mimi models
          </div>
          <div className="rounded-lg border border-line overflow-hidden">
            {tiers.map((tier, i) => {
              const inPicker = (settings?.models ?? []).includes(tier.id);
              const result = tested[tier.id];
              return (
                <div
                  key={tier.id}
                  className={
                    "flex items-center gap-3 px-3 py-2 bg-paper" +
                    (i > 0 ? " border-t border-line" : "")
                  }
                  data-testid={`qualitati-model-${tier.id}`}
                >
                  <div className="min-w-0 flex-1">
                    <div className="text-[13px] text-ink font-medium">
                      {tier.label}{" "}
                      <span className="text-[11.5px] font-normal text-muted">{tier.blurb}</span>
                    </div>
                    {result ? (
                      <div
                        className={
                          "text-[11.5px] mt-0.5 " + (result.ok ? "text-accent" : "text-danger")
                        }
                        data-testid={`qualitati-model-result-${tier.id}`}
                      >
                        {result.text}
                      </div>
                    ) : (
                      <div className="text-[11.5px] text-faint mt-0.5">
                        {inPicker ? "In the composer's picker" : "Not in the picker yet"}
                      </div>
                    )}
                  </div>
                  {!inPicker && (
                    <button
                      className="text-[12px] px-2.5 py-1 rounded-lg border border-line hover:border-lineStrong shrink-0"
                      data-testid={`qualitati-model-add-${tier.id}`}
                      onClick={async () => {
                        await addModel(tier.id).catch(() => undefined);
                        await refreshSettings();
                        onChanged?.();
                      }}
                    >
                      Add
                    </button>
                  )}
                  <button
                    className="text-[12px] px-2.5 py-1 rounded-lg border border-line hover:border-lineStrong shrink-0 disabled:opacity-40"
                    data-testid={`qualitati-model-test-${tier.id}`}
                    disabled={testing === tier.id}
                    onClick={async () => {
                      setTesting(tier.id);
                      const out = await testModel(tier.id).catch(
                        (): Awaited<ReturnType<typeof testModel>> => ({
                          ok: false,
                          error: "could not reach the server",
                        }),
                      );
                      setTesting(null);
                      setTested((cur) => ({
                        ...cur,
                        [tier.id]: {
                          ok: !!out.ok,
                          text: out.ok
                            ? `Works — it answered “${out.reply || "…"}”`
                            : out.error || "no answer",
                        },
                      }));
                    }}
                  >
                    {testing === tier.id ? "Testing…" : "Test"}
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      ) : null}
      {!cn && state.signed_in && region?.ok ? (
        <div className="mt-3" data-testid={tid("qualitati-region")}>
          <div className="text-[12px] font-medium text-ink mb-1">Model region</div>
          <div className="flex gap-2">
            {(
              [
                {
                  id: "us" as const,
                  title: "Default · US",
                  blurb: "DigitalOcean — cheaper credits",
                },
                {
                  id: "eu" as const,
                  title: "Strict GDPR · Paris",
                  blurb: "Scaleway — data stays in Europe, costs more",
                },
              ]
            ).map((opt) => {
              const active = region.region === opt.id;
              return (
                <button
                  key={opt.id}
                  className={
                    "flex-1 rounded-lg border px-2.5 py-2 text-left transition-colors " +
                    (active
                      ? "border-accent bg-accent/5"
                      : "border-line hover:border-accent/50")
                  }
                  data-testid={`qualitati-region-${opt.id}`}
                  aria-pressed={active}
                  disabled={regionSaving}
                  onClick={async () => {
                    if (active || regionSaving) return;
                    setRegionSaving(true);
                    const prev = region;
                    setRegion({ ...region, region: opt.id, configured: true });
                    const out = await qualitatiSetRegion(opt.id, site).catch(() => ({ ok: false }));
                    if (!out.ok) setRegion(prev); // saving failed — show the truth
                    setRegionSaving(false);
                  }}
                >
                  <div className="text-[12px] font-medium text-ink">{opt.title}</div>
                  <div className="text-[11px] text-muted">{opt.blurb}</div>
                </button>
              );
            })}
          </div>
          <div className="mt-1 text-[11px] text-muted">
            Applies to this account's next message, on every device.
          </div>
        </div>
      ) : null}
      {state.signed_in && footprint?.ok && (footprint.you || footprint.carbon_g !== undefined) ? (
        <div className="mt-2 flex flex-col gap-0.5 text-[11.5px] text-muted" data-testid={tid("qualitati-footprint")}>
          {footprint.you && (
            <div className="flex items-center gap-1.5" title={footprint.you.method}>
              <span>
                Your impact this month, roughly:{" "}
                <span className="text-ink font-medium tabular-nums">{fmtCarbon(footprint.you.carbon_g)} CO₂e</span> ·{" "}
                <span className="text-ink font-medium tabular-nums">{fmtWater(footprint.you.water_l)}</span> water · from{" "}
                {footprint.you.calls} call{footprint.you.calls === 1 ? "" : "s"} on the{" "}
                {footprint.you.region === "eu" ? "French" : "US"} grid
              </span>
            </div>
          )}
          {footprint.carbon_g !== undefined && (
            <div className="flex items-center gap-1.5 pl-5" title={`${footprint.scope ?? ""} — ${footprint.measured_by ?? ""}`}>
              <span>
                Whole Mimi service, measured by Scaleway, Paris:{" "}
                <span className="tabular-nums">{fmtCarbon(footprint.carbon_g)} CO₂e</span> ·{" "}
                <span className="tabular-nums">{fmtWater(footprint.water_l ?? 0)}</span> water
              </span>
            </div>
          )}
        </div>
      ) : null}
      {state.signed_in ? null : phase === "mfa" ? (
        <div className="mt-2.5 flex items-center gap-2">
          <input
            className="input w-[140px]"
            placeholder="MFA code"
            value={code}
            inputMode="numeric"
            autoFocus
            onChange={(e) => setCode(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && code && submitMfa()}
            data-testid={tid("qualitati-mfa")}
          />
          <button className="btn btn-primary text-[12.5px]" disabled={!code} onClick={submitMfa}>
            Verify
          </button>
        </div>
      ) : (
        <>
          <div className="mt-2.5 flex items-center gap-1 text-[12px]" role="tablist" aria-label="Account">
            {(["signin", "register"] as const).map((m) => (
              <button
                key={m}
                role="tab"
                aria-selected={mode === m}
                data-testid={tid(`qualitati-mode-${m}`)}
                className={
                  "px-2.5 py-1 rounded-md font-medium " +
                  (mode === m ? "bg-paper text-ink" : "text-muted hover:text-ink")
                }
                onClick={() => {
                  setMode(m);
                  setError(null);
                }}
              >
                {m === "signin" ? "Sign in" : "Create account"}
              </button>
            ))}
            <span className="flex-1" />
            <button
              className="text-[11.5px] text-faint hover:text-ink"
              onClick={() => openExternal(siteUrl)}
            >
              {siteUrl.replace("https://", "")} ↗
            </button>
          </div>
          {socialProviders.length > 0 && (
            <div className="mt-2.5 max-w-[430px]" data-testid={tid("qualitati-social")}>
              {socialWaiting ? (
                <div className="flex items-center gap-2 text-[12.5px] text-muted" data-testid={tid("qualitati-social-waiting")}>
                  <span>Finish signing in with {SOCIAL_LABEL[socialWaiting]} in your browser…</span>
                  <button className="underline underline-offset-2 hover:text-ink" onClick={() => setSocialWaiting(null)}>
                    Cancel
                  </button>
                </div>
              ) : (
                <div className="flex flex-wrap gap-2">
                  {socialProviders.map((p) => (
                    <button
                      key={p}
                      className="btn text-[12.5px] inline-flex items-center gap-2"
                      onClick={() => startSocial(p)}
                      data-testid={tid(`qualitati-social-${p}`)}
                    >
                      {SOCIAL_MARK[p]}
                      Continue with {SOCIAL_LABEL[p]}
                    </button>
                  ))}
                </div>
              )}
              <div className="mt-2.5 flex items-center gap-2 text-[11.5px] text-faint">
                <span className="h-px flex-1 bg-line" />
                or with a QualiTaTi username
                <span className="h-px flex-1 bg-line" />
              </div>
            </div>
          )}
          {registered && mode === "signin" && (
            <div
              className="mt-2 rounded-lg border border-ok-line bg-ok-soft px-2.5 py-1.5 text-[12px]"
              data-testid={tid("qualitati-registered")}
            >
              {registered}
            </div>
          )}
          {mode === "signin" ? (
            <div className="mt-2.5 flex flex-wrap items-center gap-2">
              <input
                className="input w-[170px]"
                placeholder="Username"
                value={username}
                autoComplete="username"
                onChange={(e) => setUsername(e.target.value)}
                data-testid={tid("qualitati-username")}
              />
              <input
                className="input w-[170px]"
                placeholder="Password"
                type="password"
                value={password}
                autoComplete="current-password"
                onChange={(e) => setPassword(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && username && password && submit()}
                data-testid={tid("qualitati-password")}
              />
              <button
                className="btn btn-primary text-[12.5px]"
                disabled={phase === "busy" || !username || !password}
                onClick={submit}
                data-testid={tid("qualitati-signin")}
              >
                {phase === "busy" ? "Signing in…" : "Sign in"}
              </button>
            </div>
          ) : (
            <div className="mt-2.5 grid grid-cols-2 gap-2 max-w-[360px]" data-testid={tid("qualitati-register-form")}>
              <input
                className="input"
                placeholder="Username"
                value={username}
                autoComplete="username"
                onChange={(e) => setUsername(e.target.value)}
                data-testid={tid("qualitati-reg-username")}
              />
              <input
                className="input"
                placeholder="Email"
                type="email"
                value={email}
                autoComplete="email"
                onChange={(e) => setEmail(e.target.value)}
                data-testid={tid("qualitati-reg-email")}
              />
              <input
                className={"input" + (password && policy ? " border-red-500 focus:border-red-500" : "")}
                placeholder="Password"
                type="password"
                value={password}
                autoComplete="new-password"
                onChange={(e) => setPassword(e.target.value)}
                aria-invalid={!!(password && policy)}
                data-testid={tid("qualitati-reg-password")}
              />
              <input
                className={"input" + (confirm && password !== confirm ? " border-red-500 focus:border-red-500" : "")}
                placeholder="Confirm password"
                type="password"
                value={confirm}
                autoComplete="new-password"
                onChange={(e) => setConfirm(e.target.value)}
                aria-invalid={!!(confirm && password !== confirm)}
                data-testid={tid("qualitati-reg-confirm")}
              />
              <input
                className="input col-span-2"
                placeholder="Invite code (optional)"
                value={invite}
                onChange={(e) => setInvite(e.target.value)}
                data-testid={tid("qualitati-reg-invite")}
              />
              {/* The rule reads as a quiet hint until it is broken; then it is a red
                  notice with the field outlined — the grey line was easy to miss
                  (owner ask 2026-09-04). */}
              {password && policy ? (
                <div
                  className="col-span-2 flex items-start gap-2 rounded-lg border border-red-300 bg-red-50 px-3 py-2 text-[12.5px] font-medium text-red-700"
                  role="alert"
                  data-testid={tid("qualitati-reg-hint")}
                  data-state="problem"
                >
                  <span aria-hidden="true"><Icon name="alert" size={12} className="inline-block align-[-2px]" /></span>
                  <span>Password needs {policy}. Rule: 8+ characters with upper &amp; lower case, a number and a symbol.</span>
                </div>
              ) : confirm && password !== confirm ? (
                <div
                  className="col-span-2 flex items-start gap-2 rounded-lg border border-red-300 bg-red-50 px-3 py-2 text-[12.5px] font-medium text-red-700"
                  role="alert"
                  data-testid={tid("qualitati-reg-hint")}
                  data-state="problem"
                >
                  <span aria-hidden="true"><Icon name="alert" size={12} className="inline-block align-[-2px]" /></span>
                  <span>Passwords don't match.</span>
                </div>
              ) : (
                <div className="col-span-2 text-[11.5px] text-faint" data-testid={tid("qualitati-reg-hint")} data-state="ok">
                  8+ characters with upper &amp; lower case, a number and a symbol.
                </div>
              )}
              <label className="col-span-2 flex items-start gap-2 text-[12px] text-muted cursor-pointer">
                <input
                  type="checkbox"
                  className="mt-[3px]"
                  checked={terms}
                  onChange={(e) => setTerms(e.target.checked)}
                  data-testid={tid("qualitati-reg-terms")}
                />
                <span>
                  I agree to QualiTaTi's{" "}
                  <button
                    type="button"
                    className="underline underline-offset-2 hover:text-ink"
                    onClick={() => openExternal(`${siteUrl}/terms`)}
                  >
                    Terms
                  </button>{" "}
                  and{" "}
                  <button
                    type="button"
                    className="underline underline-offset-2 hover:text-ink"
                    onClick={() => openExternal("https://qualitati.com/privacy-policy")}
                  >
                    Privacy Policy
                  </button>
                  .
                </span>
              </label>
              <div className="col-span-2 flex items-center gap-2">
                <button
                  className="btn btn-primary text-[12.5px] whitespace-nowrap"
                  disabled={!canRegister}
                  onClick={submitRegister}
                  data-testid={tid("qualitati-register")}
                >
                  {phase === "busy" ? "Creating…" : "Create free account"}
                </button>
                <span className="text-[11.5px] text-faint">
                  Free plan · monthly member points included
                </span>
              </div>
            </div>
          )}
        </>
      )}
      {error && (
        <div className="mt-1.5 text-[12px] text-danger" data-testid={tid("qualitati-error")}>
          {error}
          <ReportProblem error={error} context="qualitati account" />
        </div>
      )}
    </div>
  );
}
