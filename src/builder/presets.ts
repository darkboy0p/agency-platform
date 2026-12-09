import type { Entitlements } from "../config/entitlements";
import type { SiteConfig } from "../config/siteConfig";
import { blockAllowed } from "./rules";
import { blockSchema, newId, style, type Block } from "./schema";

export interface Preset {
  key: string; name: string; blurb: string;
  theme: { primary: string; accent: string; background: string; text: string; surface: string; font: SiteConfig["theme"]["font"] };
  blocks: (name: string) => Block[];
}
const B = (type: Block["type"], props: Record<string, unknown>, s: Record<string, unknown> = {}): Block => blockSchema.parse({ id: newId(), type, props, style: style.parse(s) });

export const PRESETS: Preset[] = [
  { key: "atelier", name: "Atelier Commerce", blurb: "Editorial fashion storefront with oversized campaign space, curated collections and refined product cards.", theme: { primary: "#292522", accent: "#b58a62", background: "#fbf8f4", text: "#292522", surface: "#f1ebe4", font: "serif" },
    blocks: (n) => [
      B("hero", { title: `The new edit by ${n}`, subtitle: "Considered pieces. Personal details. A collection made to be lived in.", buttonLabel: "Explore the collection", buttonUrl: "/products", layout: "left", overlay: 0 }, { padTop: 150, padBottom: 150, headingScale: 1.9, width: "wide", bg: "#eee6dc" }),
      B("products", { heading: "Selected for you", count: 8 }, { columns: 3, gap: 28, padTop: 76, padBottom: 76 }),
      B("imageText", { heading: "A point of view, not just a product", body: "Introduce the materials, makers and ideas behind your collection. Give customers a reason to remember your brand.", side: "right", buttonLabel: "Our story", buttonUrl: "#contact" }, { imgHeight: 500, radius: 2, bg: "#f1ebe4" }),
      B("gallery", { heading: "In the details", imageIds: [] }, { columns: 3, radius: 2, padTop: 64, padBottom: 64 }),
      B("testimonials", { heading: "Customer notes", items: [{ name: "A customer", quote: "Thoughtful quality and a beautiful experience." }] }, { align: "center", width: "narrow", bg: "#f1ebe4" }),
      B("contact", { heading: "Visit, ask or say hello", showHours: true }, { align: "center" }),
    ] },
  { key: "techline", name: "Techline Store", blurb: "Specification-first electronics layout with clear product discovery and support sections.", theme: { primary: "#155eef", accent: "#12b8a6", background: "#f7f9fc", text: "#14213a", surface: "#ffffff", font: "sans" },
    blocks: (n) => [
      B("hero", { title: `Technology, made simpler.`, subtitle: `${n} brings useful devices, clear information and support together in one place.`, buttonLabel: "Shop devices", buttonUrl: "/products", layout: "split", overlay: 0 }, { padTop: 104, padBottom: 104, headingScale: 1.65, bg: "#eaf1ff" }),
      B("features", { heading: "Buy with confidence", items: [{ icon: "✓", title: "Clear specifications", text: "Know what you are choosing." }, { icon: "↗", title: "Delivery information", text: "Understand delivery before ordering." }, { icon: "◎", title: "After-sales help", text: "Get support when you need it." }] }, { align: "center", gap: 24 }),
      B("products", { heading: "Popular devices", count: 8 }, { columns: 4, gap: 18, bg: "#ffffff", padTop: 54, padBottom: 54 }),
      B("imageText", { heading: "The right tech for your day", body: "Explain how you select products, what customers should compare and how your team can help.", side: "left", buttonLabel: "Ask our team", buttonUrl: "#contact" }, { imgHeight: 390, radius: 16 }),
      B("faq", { heading: "Before you order", items: [{ q: "Are products in stock?", a: "Availability is shown on each product listing." }, { q: "How do I get help?", a: "Contact the store using the details below." }] }, { bg: "#eaf1ff" }),
      B("contact", { heading: "Need a recommendation?", showHours: true }, {}),
    ] },
  { key: "flora", name: "Flora Living", blurb: "Soft, premium lifestyle storefront with a story-led layout and gentle visual rhythm.", theme: { primary: "#28745b", accent: "#d99b9b", background: "#fffaf8", text: "#263b33", surface: "#f5eeeb", font: "rounded" },
    blocks: (n) => [
      B("hero", { title: "Make room for better everyday", subtitle: `${n} brings together thoughtful essentials for your daily rituals.`, buttonLabel: "Discover the edit", buttonUrl: "/products", layout: "center", overlay: 0 }, { padTop: 126, padBottom: 126, headingScale: 1.7, align: "center", bg: "#f5eeeb" }),
      B("imageText", { heading: "A little more intention", body: "Share the story behind your products and the small details that make them worth choosing.", side: "right", buttonLabel: "Get to know us", buttonUrl: "#contact" }, { radius: 28, imgHeight: 440 }),
      B("products", { heading: "Everyday favourites", count: 6 }, { columns: 3, gap: 22, bg: "#f5eeeb", padTop: 62, padBottom: 62 }),
      B("features", { heading: "Thoughtfully chosen", items: [{ icon: "✳", title: "Considered picks", text: "Products with a purpose." }, { icon: "♡", title: "Made for everyday", text: "Useful, beautiful essentials." }, { icon: "☼", title: "Helpful support", text: "A real person when you need one." }] }, { align: "center" }),
      B("testimonials", { heading: "Kind words", items: [{ name: "A customer", quote: "A lovely find and a smooth shopping experience." }] }, { align: "center", width: "narrow" }),
      B("contact", { heading: "We are here for you", showHours: true }, { bg: "#f5eeeb" }),
    ] },
  { key: "daily-market", name: "Daily Market", blurb: "Fast, practical catalogue for grocery, essentials and high-frequency local shopping.", theme: { primary: "#16834a", accent: "#f4b942", background: "#ffffff", text: "#182b22", surface: "#f1f8f3", font: "sans" },
    blocks: (n) => [
      B("hero", { title: `Your everyday shop, ${n}`, subtitle: "Find what you need, check product details and order without the extra steps.", buttonLabel: "Browse products", buttonUrl: "/products", layout: "left", overlay: 0 }, { padTop: 78, padBottom: 78, headingScale: 1.45, bg: "#f1f8f3" }),
      B("products", { heading: "Shop popular items", count: 12 }, { columns: 4, gap: 14, padTop: 44, padBottom: 44 }),
      B("features", { heading: "Shopping made straightforward", items: [{ icon: "▦", title: "Easy to browse", text: "Find everyday essentials quickly." }, { icon: "৳", title: "Clear pricing", text: "See prices before checkout." }, { icon: "▣", title: "Local delivery", text: "Know how your order gets to you." }] }, { bg: "#f1f8f3", align: "center" }),
      B("services", { heading: "Shop by need", items: [{ name: "Fresh essentials", text: "Everyday household picks.", price: "" }, { name: "Home and kitchen", text: "Useful things for your home.", price: "" }, { name: "Personal care", text: "Daily care and routine items.", price: "" }] }, { width: "wide" }),
      B("faq", { heading: "Orders and delivery", items: [{ q: "How do I order?", a: "Choose products and continue to checkout." }, { q: "Can I ask about availability?", a: "Contact the shop before placing your order." }] }, {}),
      B("contact", { heading: "Contact your local shop", showHours: true }, {}),
    ] },
  { key: "cafe-house", name: "Café House", blurb: "Hospitality-led restaurant and café site with menu storytelling and location details.", theme: { primary: "#75452c", accent: "#d49a52", background: "#fffaf3", text: "#33251d", surface: "#f4e9dc", font: "serif" },
    blocks: (n) => [
      B("hero", { title: `A table at ${n}`, subtitle: "Good food, thoughtful service and a place to slow down.", buttonLabel: "Explore the menu", buttonUrl: "#services", layout: "center", overlay: 0 }, { padTop: 140, padBottom: 140, headingScale: 1.8, align: "center", bg: "#f4e9dc" }),
      B("imageText", { heading: "Our kitchen, our story", body: "Tell guests about your approach, ingredients and the people who make each visit special.", side: "left", buttonLabel: "Find us", buttonUrl: "#contact" }, { imgHeight: 430, radius: 8 }),
      B("services", { heading: "From the menu", items: [{ name: "House favourite", text: "A signature plate from our kitchen.", price: "৳350" }, { name: "Seasonal special", text: "A fresh choice for this season.", price: "৳450" }, { name: "Something sweet", text: "A little treat to finish.", price: "৳220" }] }, { width: "narrow", align: "center", bg: "#f4e9dc" }),
      B("gallery", { heading: "A look around", imageIds: [] }, { columns: 3, radius: 10, padTop: 54, padBottom: 54 }),
      B("testimonials", { heading: "Guests say", items: [{ name: "A guest", quote: "Warm service and a memorable meal." }] }, { align: "center", width: "narrow" }),
      B("contact", { heading: "Find your way here", showHours: true }, { bg: "#f4e9dc", align: "center" }),
    ] },
  { key: "northstar", name: "Northstar Business", blurb: "Confident service-business layout for agencies, consultants and local professionals.", theme: { primary: "#1d3557", accent: "#e09f3e", background: "#f8fafc", text: "#172033", surface: "#edf2f7", font: "sans" },
    blocks: (n) => [
      B("hero", { title: `${n}. Clear work. Real outcomes.`, subtitle: "Explain who you help, what you solve and what a customer should do next.", buttonLabel: "Talk to our team", buttonUrl: "#contact", layout: "split", overlay: 0 }, { padTop: 108, padBottom: 108, headingScale: 1.55, bg: "#edf2f7" }),
      B("features", { heading: "A better way to work", items: [{ icon: "01", title: "Understand", text: "We listen before recommending a solution." }, { icon: "02", title: "Plan", text: "Clear scope, steps and expectations." }, { icon: "03", title: "Deliver", text: "Careful work and ongoing support." }] }, { align: "center" }),
      B("services", { heading: "What we help with", items: [{ name: "Core service", text: "Describe the main service and its value.", price: "" }, { name: "Specialist support", text: "Explain another way you help customers.", price: "" }, { name: "Ongoing care", text: "Show how you support clients over time.", price: "" }] }, { bg: "#edf2f7" }),
      B("imageText", { heading: "Built around your needs", body: "Introduce your experience, approach and the standards customers can expect when working with you.", side: "right", buttonLabel: "Start a conversation", buttonUrl: "#contact" }, { imgHeight: 390, radius: 16 }),
      B("testimonials", { heading: "What clients value", items: [{ name: "A client", quote: "Professional, clear and easy to work with." }] }, { align: "center", width: "narrow", bg: "#edf2f7" }),
      B("faq", { heading: "Common questions", items: [{ q: "How do we get started?", a: "Send an enquiry and we will discuss your needs." }, { q: "Can I request a custom quote?", a: "Yes. Tell us what you need and we will follow up." }] }, {}),
      B("contact", { heading: "Let's talk about your project", showHours: true }, { bg: "#1d3557", text: "#ffffff" }),
    ] },
];
export const presetByKey = (k: unknown) => PRESETS.find((p) => p.key === k);

/** Gives a site a preset's colours and page. Blocks the package may not use are left out. Text and images the owner wrote are replaced, so the editor warns first. */
export function applyPreset(config: SiteConfig, preset: Preset, businessName: string, ent: Entitlements): SiteConfig {
  const next: SiteConfig = structuredClone(config);
  next.theme = { ...next.theme, ...preset.theme };
  const blocks = preset.blocks(businessName).filter((b) => blockAllowed(b.type, ent));
  next.builder = { blocks };
  return next;
}
