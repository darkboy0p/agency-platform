/** Five package-assigned storefront looks. Only built templates can be assigned to a client. */
export const TEMPLATES = {
  starter: { label: "Northstar — Business & Services", minTier: 1, built: true, blurb: "A confident, conversion-focused website for service providers and local businesses." },
  professional: { label: "Flora — Lifestyle & Beauty", minTier: 2, built: true, blurb: "A story-led storefront for beauty, wellness, lifestyle and curated brands." },
  ecommerce: { label: "Daily Market — Grocery & Essentials", minTier: 3, built: true, blurb: "A practical, product-first shopping experience for everyday retail." },
  "ecommerce-pro": { label: "Techline — Electronics & Gadgets", minTier: 4, built: true, blurb: "A specification-led store for electronics, devices and accessories." },
  "ecommerce-premium": { label: "Atelier — Fashion & Premium Retail", minTier: 5, built: true, blurb: "An editorial premium storefront for fashion, boutiques and design-led retail." },
} as const;
export type TemplateKey = keyof typeof TEMPLATES;

export const PACKAGE_NAMES: Record<number, string> = {
  1: "Tier 1: Starter", 2: "Tier 2: Business", 3: "Tier 3: E-commerce", 4: "Tier 4: Professional", 5: "Tier 5: Premium",
};

export function templateMinTier(key: string): number {
  return Object.prototype.hasOwnProperty.call(TEMPLATES, key) ? TEMPLATES[key as TemplateKey].minTier : 99;
}

/** Every template except Starter uses the full renderer. They differ in the starting look and in which pages and sections they begin with. */
export const isRichTemplate = (key: string) => key !== "starter";

export function isTemplateBuilt(key: string): key is TemplateKey {
  return Object.prototype.hasOwnProperty.call(TEMPLATES, key) && TEMPLATES[key as TemplateKey].built;
}
