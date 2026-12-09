import type { Child, Element, Style, StyleValue } from "./element.ts";

// CSS properties whose bare numbers are not lengths. Every other numeric
// style value is serialized with a `px` unit, matching React and Satori.
const UNITLESS_PROPERTIES: ReadonlySet<string> = new Set([
  "flex",
  "flexGrow",
  "flexShrink",
  "fontWeight",
  "lineHeight",
  "opacity",
  "order",
  "zIndex",
]);

const VOID_ELEMENTS: ReadonlySet<string> = new Set(["img", "br", "hr", "input", "meta", "link"]);

function kebabCase(property: string): string {
  return property.replace(/[A-Z]/g, (upper) => `-${upper.toLowerCase()}`);
}

function serializeStyleValue(property: string, value: StyleValue): string {
  if (typeof value === "number" && !UNITLESS_PROPERTIES.has(property)) {
    return `${value}px`;
  }
  return String(value);
}

function serializeStyle(style: Style): string {
  return Object.entries(style)
    .map(([property, value]) => `${kebabCase(property)}:${serializeStyleValue(property, value)}`)
    .join(";");
}

function escapeText(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function escapeAttribute(value: string): string {
  return escapeText(value).replaceAll('"', "&quot;");
}

function serializeChildren(children: Child | readonly Child[] | undefined): string {
  if (children === undefined) {
    return "";
  }
  if (typeof children === "string") {
    return escapeText(children);
  }
  if (Array.isArray(children)) {
    return children.map((child) => serializeChildren(child)).join("");
  }
  return serializeElement(children as Element);
}

export function serializeElement(element: Element): string {
  const attributes: string[] = [];
  for (const [name, value] of Object.entries(element.props)) {
    if (name === "children") {
      continue;
    }
    if (name === "style") {
      attributes.push(`style="${escapeAttribute(serializeStyle(value as Style))}"`);
      continue;
    }
    attributes.push(`${name}="${escapeAttribute(String(value))}"`);
  }
  const open = attributes.length === 0 ? `<${element.type}>` : `<${element.type} ${attributes.join(" ")}>`;
  if (VOID_ELEMENTS.has(element.type)) {
    return open;
  }
  return `${open}${serializeChildren(element.props.children)}</${element.type}>`;
}

// The page every HTML engine renders. Body margin is zero and the root
// element is the card itself, exactly like Satori's canvas. The universal
// border-box rule matches the explicit boxSizing every card box carries, since
// CSS defaults to content-box while Satori and Takumi default to border-box.
export function toHtmlDocument(card: Element): string {
  return `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0}*,*::before,*::after{box-sizing:border-box}</style></head><body>${serializeElement(card)}</body></html>`;
}
