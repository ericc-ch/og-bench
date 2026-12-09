// One element tree type for every engine. Satori, @vercel/og, @cf-wasm/og and
// next/og consume it directly; HTML engines (Chromium, tinybrowser, Takumi)
// consume `toHtmlDocument(tree)` from ./html.ts. Cards are written once.

export type StyleValue = string | number;
export type Style = Readonly<Record<string, StyleValue>>;

export type Child = Element | string;

export interface ElementProps {
  readonly style?: Style;
  readonly children?: Child | readonly Child[];
  readonly [attribute: string]: unknown;
}

export interface Element {
  readonly type: string;
  readonly props: ElementProps;
}

export function h(type: string, props: Omit<ElementProps, "children">, ...children: Child[]): Element {
  const [only, ...rest] = children;
  if (only === undefined) {
    return { type, props };
  }
  if (rest.length === 0) {
    return { type, props: { ...props, children: only } };
  }
  return { type, props: { ...props, children } };
}
