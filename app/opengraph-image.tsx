import { readFile } from "node:fs/promises";
import path from "node:path";
import { cacheLife } from "next/cache";
import { ImageResponse } from "next/og";

export const alt = "klook: your Claude trades, the chain decides";
export const size = { width: 1200, height: 630 };
export const contentType = "image/png";

const INK = "#232323";
const TEXT = "#2f2f2e";
const BODY = "#474645";
const LINE = "#eeece8";

const font = (file: string) => readFile(path.join(process.cwd(), "app", "_og", file));

const tones = {
  good: { background: "#e6f6ed", color: "#0e7444" },
  warn: { background: "#fff3d4", color: "#8a5800" },
  bad: { background: "#ffe8e3", color: "#b22e17" },
  pq: { background: "#f0eaff", color: "#6337d1" },
} as const;

const trades: { label: string; status: string; tone: keyof typeof tones }[] = [
  { label: "Buy $5", status: "Done", tone: "good" },
  { label: "Buy $120", status: "Approved", tone: "good" },
  { label: "Withdraw $10", status: "Held 24h", tone: "warn" },
  { label: "Drain attempt", status: "Reverts", tone: "bad" },
  { label: "Forged key", status: "Reverts", tone: "bad" },
];

const stack = [
  { label: "Bloxchain", dot: "#16a865" },
  { label: "Uniswap API", dot: "#ff007a" },
  { label: "ML-DSA-44", dot: "#8b5cf6" },
];

function Logo({ px }: { px: number }) {
  return (
    <svg width={px} height={px} viewBox="0 0 28 28">
      <rect x="1" y="1" width="26" height="26" rx="8" fill={INK} />
      <ellipse cx="10.4" cy="13.5" rx="3.3" ry="4.4" fill="#fff" />
      <ellipse cx="17.6" cy="13.5" rx="3.3" ry="4.4" fill="#fff" />
      <circle cx="11.3" cy="12.4" r="1.6" fill={INK} />
      <circle cx="18.5" cy="12.4" r="1.6" fill={INK} />
    </svg>
  );
}

function Chip({ tone, children }: { tone: keyof typeof tones; children: string }) {
  return (
    <div style={{ display: "flex", borderRadius: 999, padding: "8px 16px", fontSize: 20, fontWeight: 600, ...tones[tone] }}>
      {children}
    </div>
  );
}

/**
 * The PNG, rendered once and cached: under Cache Components the font reads would otherwise make this route render
 * on every request, and the build prerenders it instead.
 */
async function renderPng(): Promise<ArrayBuffer> {
  "use cache";
  cacheLife("max");
  const [display, body, bodyBold] = await Promise.all([font("InterTight-500.woff"), font("Inter-500.woff"), font("Inter-600.woff")]);
  const image = new ImageResponse(
    (
      <div style={{ display: "flex", width: "100%", height: "100%", background: "#f4f2ed", padding: "72px 72px", fontFamily: "Inter" }}>
        <div style={{ display: "flex", flexDirection: "column", flex: 1, paddingRight: 48 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 14 }}>
            <Logo px={52} />
            <div style={{ fontSize: 36, fontWeight: 600, color: TEXT, letterSpacing: -0.8 }}>klook</div>
          </div>
          <div
            style={{
              display: "flex",
              flexDirection: "column",
              marginTop: 58,
              fontFamily: "Inter Tight",
              fontSize: 68,
              fontWeight: 500,
              lineHeight: 1.06,
              letterSpacing: -2.4,
              color: TEXT,
            }}
          >
            <div>Your Claude trades.</div>
            <div>The chain decides.</div>
          </div>
          <div style={{ marginTop: 26, fontSize: 25, fontWeight: 500, lineHeight: 1.45, color: BODY, maxWidth: 520 }}>
            An autonomous trading agent for your own Claude, held to on-chain limits.
          </div>
          <div style={{ display: "flex", gap: 12, marginTop: "auto" }}>
            {stack.map((s) => (
              <div
                key={s.label}
                style={{ display: "flex", alignItems: "center", gap: 10, background: "#fff", borderRadius: 999, padding: "10px 18px", fontSize: 20, fontWeight: 600, color: TEXT }}
              >
                <div style={{ width: 10, height: 10, borderRadius: 999, background: s.dot }} />
                {s.label}
              </div>
            ))}
          </div>
        </div>
        <div
          style={{
            display: "flex",
            flexDirection: "column",
            width: 420,
            alignSelf: "center",
            background: "#fff",
            borderRadius: 40,
            padding: "28px 32px 16px",
            boxShadow: "0 18px 50px rgba(35, 35, 35, 0.10)",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", paddingBottom: 18 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
              <Logo px={34} />
              <div style={{ fontSize: 24, fontWeight: 600, color: TEXT }}>Demo desk</div>
            </div>
            <Chip tone="pq">PQ</Chip>
          </div>
          {trades.map((t) => (
            <div
              key={t.label}
              style={{ display: "flex", alignItems: "center", justifyContent: "space-between", borderTop: `2px solid ${LINE}`, padding: "16px 0" }}
            >
              <div style={{ fontSize: 24, fontWeight: 600, color: TEXT }}>{t.label}</div>
              <Chip tone={t.tone}>{t.status}</Chip>
            </div>
          ))}
        </div>
      </div>
    ),
    {
      ...size,
      fonts: [
        { name: "Inter Tight", data: display, weight: 500, style: "normal" },
        { name: "Inter", data: body, weight: 500, style: "normal" },
        { name: "Inter", data: bodyBold, weight: 600, style: "normal" },
      ],
    },
  );
  return image.arrayBuffer();
}

/** The link preview: the hero line, the stack, and the demo desk card from the landing page. */
export default async function OpengraphImage() {
  return new Response(await renderPng(), { headers: { "content-type": contentType } });
}
