import { siteConfigV1, type SiteConfig } from "./siteConfig";

export interface Theme {
  key: string; name: string; blurb: string;
  primary: string; accent: string; font: SiteConfig["theme"]["font"]; buttonStyle: SiteConfig["theme"]["buttonStyle"];
  /** Layout choices this theme sets. Anything not listed is left as the owner had it. */
  layout: Partial<SiteConfig["layout"]>;
}

/** Ready-made looks. Colours, font, buttons and a matching layout in one click. */
export const THEMES: Theme[] = [
  { key: "northstar", name: "Northstar", blurb: "Confident navy and amber for professional services", primary: "#1d3557", accent: "#e09f3e", font: "sans", buttonStyle: "rounded", layout: { heroStyle: "solid", heroAlign: "left", cardStyle: "flat", cardCorners: "square", sectionBackground: "alternate", headingAlign: "left", spacing: "comfortable" } },
  { key: "atelier", name: "Atelier", blurb: "Editorial charcoal and warm neutral for premium retail", primary: "#292522", accent: "#b58a62", font: "serif", buttonStyle: "square", layout: { heroStyle: "light", heroAlign: "left", cardStyle: "outlined", cardCorners: "square", sectionBackground: "plain", headingAlign: "left", spacing: "airy", galleryPhotos: "large" } },
  { key: "techline", name: "Techline", blurb: "Precise blue and teal for electronics and gadgets", primary: "#155eef", accent: "#12b8a6", font: "sans", buttonStyle: "rounded", layout: { heroStyle: "solid", heroAlign: "left", cardStyle: "shadow", cardCorners: "soft", sectionBackground: "tinted", headingAlign: "left", spacing: "comfortable" } },
  { key: "flora", name: "Flora", blurb: "Gentle botanical green and rose for lifestyle brands", primary: "#28745b", accent: "#d99b9b", font: "rounded", buttonStyle: "pill", layout: { heroStyle: "light", heroAlign: "center", cardStyle: "shadow", cardCorners: "round", sectionBackground: "plain", headingAlign: "center", spacing: "airy", aboutLayout: "image-left" } },
  { key: "daily", name: "Daily Market", blurb: "Fresh green and bright gold for everyday shopping", primary: "#16834a", accent: "#f4b942", font: "sans", buttonStyle: "rounded", layout: { heroStyle: "solid", heroAlign: "left", cardStyle: "outlined", cardCorners: "soft", sectionBackground: "alternate", headingAlign: "left", spacing: "compact", headerBehavior: "stay" } },
  { key: "cafe", name: "Café House", blurb: "Warm cocoa and honey for hospitality and food", primary: "#75452c", accent: "#d49a52", font: "serif", buttonStyle: "rounded", layout: { heroStyle: "light", heroAlign: "center", cardStyle: "shadow", cardCorners: "soft", sectionBackground: "tinted", headingAlign: "center", spacing: "comfortable" } },
];

export const themeByKey = (key: unknown) => THEMES.find((t) => t.key === key);

/**
 * Applies a theme. The main colour is available to every package. Accent, font and buttons need "branding";
 * the layout part needs "layout options". The result is validated like any other save.
 */
export function applyTheme(base: SiteConfig, theme: Theme, allow: { branding: boolean; layout: boolean }): SiteConfig {
  const next: SiteConfig = structuredClone(base);
  next.theme.primary = theme.primary;
  if (allow.branding) { next.theme.accent = theme.accent; next.theme.font = theme.font; next.theme.buttonStyle = theme.buttonStyle; }
  if (allow.layout) next.layout = { ...next.layout, ...theme.layout };
  return siteConfigV1.parse(next);
}

/** Which theme the site currently matches (by its main colour), if any. */
export function currentThemeKey(config: SiteConfig): string | null {
  return THEMES.find((t) => t.primary.toLowerCase() === config.theme.primary.toLowerCase())?.key ?? null;
}
