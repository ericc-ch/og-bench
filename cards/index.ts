import { h, type Element, type Style } from "./element.ts";

export const CARD_WIDTH = 1200;
export const CARD_HEIGHT = 630;
export const FONT_FAMILY = "Geist";

export const CARD_NAMES = ["text", "gradient", "shadow", "avatar", "svg", "long"] as const;
export type CardName = (typeof CARD_NAMES)[number];

// Everything a card needs besides its name. `n` changes per request so no
// engine can serve a cached frame; `avatarDataUrl` is passed in because each
// runtime loads binary assets differently.
export interface CardInput {
  readonly n: number;
  readonly avatarDataUrl: string;
}

export function isCardName(value: string): value is CardName {
  return (CARD_NAMES as readonly string[]).includes(value);
}

const WORDS =
  "Edge rendering keeps social cards fresh without a build step while every request mutates the title the counters and the author line so no engine can cache a previous frame and the layout has to wrap again from scratch".split(
    " ",
  );

function root(style: Style, ...children: Element[]): Element {
  return h(
    "div",
    {
      style: {
        width: CARD_WIDTH,
        height: CARD_HEIGHT,
        display: "flex",
        fontFamily: FONT_FAMILY,
        color: "#fff",
        background: "#0b1020",
        ...style,
      },
    },
    ...children,
  );
}

function gradientCard(n: number): Element {
  return root(
    {},
    h(
      "div",
      {
        style: {
          boxSizing: "border-box",
          margin: 48,
          flex: 1,
          display: "flex",
          flexDirection: "column",
          justifyContent: "space-between",
          padding: 56,
          borderRadius: 32,
          backgroundImage: "linear-gradient(135deg,#1e3a8a,#7c3aed)",
        },
      },
      h("h1", { style: { fontSize: 64, fontWeight: 700, lineHeight: 1.1, margin: 0 } }, `Shipping a tiny browser to the edge, iteration ${n}`),
      h(
        "div",
        { style: { display: "flex", justifyContent: "space-between", fontSize: 28, opacity: 0.85 } },
        h("span", {}, "tinybrowser blog"),
        h("span", {}, `${n} views`),
      ),
    ),
  );
}

// Same copy as the gradient card on a light page, so the only visible
// difference is the shadow. A dark page would swallow a 50% black shadow.
function shadowCard(n: number): Element {
  return root(
    { background: "#f1f5f9", color: "#0b1020" },
    h(
      "div",
      {
        style: {
          boxSizing: "border-box",
          margin: 48,
          flex: 1,
          display: "flex",
          flexDirection: "column",
          justifyContent: "space-between",
          padding: 56,
          borderRadius: 32,
          background: "#ffffff",
          boxShadow: "0 20px 60px rgba(0,0,0,.5)",
        },
      },
      h("h1", { style: { fontSize: 64, fontWeight: 700, lineHeight: 1.1, margin: 0 } }, `Shipping a tiny browser to the edge, iteration ${n}`),
      h(
        "div",
        { style: { display: "flex", justifyContent: "space-between", fontSize: 28, color: "#475569" } },
        h("span", {}, "tinybrowser blog"),
        h("span", {}, `${n} views`),
      ),
    ),
  );
}

function stat(value: number, label: string): Element {
  return h(
    "div",
    { style: { display: "flex", flexDirection: "column", fontSize: 24, color: "#94a3b8" } },
    h("b", { style: { fontSize: 44, color: "#fff", fontWeight: 400 } }, String(value)),
    label,
  );
}

function textCard({ n }: CardInput): Element {
  return root(
    {},
    h(
      "div",
      { style: { boxSizing: "border-box", display: "flex", flexDirection: "column", justifyContent: "space-between", padding: 72, flex: 1 } },
      h("h1", { style: { fontSize: 68, fontWeight: 700, lineHeight: 1.1, margin: 0 } }, `Release notes for build ${n}: faster layout and smaller bundles`),
      h(
        "div",
        { style: { display: "flex", justifyContent: "space-between", fontSize: 28, color: "#9aa3b2" } },
        h("span", {}, "Ada Lovelace"),
        h("span", {}, `Dec ${(n % 28) + 1}, 2026`),
      ),
    ),
  );
}

function avatarCard({ n, avatarDataUrl }: CardInput): Element {
  return root(
    {},
    h(
      "div",
      { style: { boxSizing: "border-box", display: "flex", alignItems: "center", gap: 56, padding: 80, flex: 1, background: "#111827" } },
      h("img", {
        src: avatarDataUrl,
        width: 240,
        height: 240,
        style: { width: 240, height: 240, borderRadius: "50%", objectFit: "cover", border: "6px solid #38bdf8", boxSizing: "border-box" },
      }),
      h(
        "div",
        { style: { display: "flex", flexDirection: "column", gap: 20, flex: 1 } },
        h("h1", { style: { fontSize: 60, fontWeight: 700, margin: 0 } }, `@builder${n}`),
        h("p", { style: { fontSize: 28, margin: 0, color: "#cbd5e1" } }, `Writes small browsers and big benchmarks. Request ${n}.`),
        h("div", { style: { display: "flex", gap: 48 } }, stat(n * 7, "posts"), stat(n * 31, "followers"), stat(n % 97, "following")),
      ),
    ),
  );
}

function svgCard({ n }: CardInput): Element {
  return root(
    {},
    h(
      "div",
      { style: { boxSizing: "border-box", position: "relative", display: "flex", flexDirection: "column", padding: 80, flex: 1, border: "1px solid #1f2937" } },
      h(
        "svg",
        { width: CARD_WIDTH, height: CARD_HEIGHT, viewBox: `0 0 ${CARD_WIDTH} ${CARD_HEIGHT}`, style: { position: "absolute", left: 0, top: 0 } },
        h(
          "defs",
          {},
          h("pattern", { id: "dots", width: 24, height: 24, patternUnits: "userSpaceOnUse" }, h("circle", { cx: 2, cy: 2, r: 1.5, fill: "#1f2937" })),
        ),
        h("rect", { width: CARD_WIDTH, height: CARD_HEIGHT, fill: "url(#dots)" }),
      ),
      // The absolutely positioned svg paints in stacking step 6, above in-flow
      // text (CSS 2.1 Appendix E). Positioning the foreground with z-index 1
      // moves it to step 7, so the dots stay behind the text in every engine.
      h(
        "div",
        { style: { position: "relative", zIndex: 1, display: "flex", flexDirection: "column", gap: 28 } },
        h(
          "span",
          {
            style: {
              display: "flex",
              alignSelf: "flex-start",
              padding: "8px 20px",
              boxSizing: "border-box",
              borderRadius: 999,
              background: "#164e63",
              color: "#67e8f9",
              fontSize: 24,
            },
          },
          `v0.${n}.0`,
        ),
        h("h1", { style: { fontSize: 60, fontWeight: 700, margin: 0 } }, `Changelog ${n}`),
        h("p", { style: { fontSize: 30, margin: 0, color: "#94a3b8", lineHeight: 1.4 } }, `${WORDS.slice(0, 30).join(" ")} ${n}.`),
      ),
    ),
  );
}

function longCard({ n }: CardInput): Element {
  const paragraph: Style = { fontSize: 22, lineHeight: 1.45, margin: 0, color: "#cbd5e1" };
  return root(
    {},
    h(
      "div",
      { style: { boxSizing: "border-box", display: "flex", flexDirection: "column", gap: 20, padding: 56, flex: 1 } },
      h("h1", { style: { fontSize: 44, fontWeight: 700, margin: 0 } }, `Long read ${n}`),
      h("p", { style: paragraph }, `${[...WORDS, ...WORDS, ...WORDS].slice(0, 110).join(" ")} ${n}.`),
      h("p", { style: paragraph }, `${WORDS.slice(0, 40).reverse().join(" ")}.`),
    ),
  );
}

export function buildCard(name: CardName, input: CardInput): Element {
  switch (name) {
    case "text":
      return textCard(input);
    case "gradient":
      return gradientCard(input.n);
    case "shadow":
      return shadowCard(input.n);
    case "avatar":
      return avatarCard(input);
    case "svg":
      return svgCard(input);
    case "long":
      return longCard(input);
  }
}
