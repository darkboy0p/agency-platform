import { NavLinks, type NavItem } from "./NavLinks";

export function DashNav({ inquiries }: { inquiries?: boolean }) {
  const links: NavItem[] = [
    { href: "/dashboard", label: "Home", match: ["/dashboard$"] },
    { href: "/dashboard/editor", label: "Edit website" },
    { href: "/dashboard/themes", label: "Themes" },
    { href: "/dashboard/media", label: "Images" },
    ...(inquiries ? [{ href: "/dashboard/inquiries", label: "Inquiries" }] : []),
    { href: "/dashboard/domain", label: "Domain" },
    { href: "/dashboard/package", label: "My package" },
    { href: "/dashboard/password", label: "Password" },
  ];
  return <NavLinks links={links} label="Dashboard" />;
}
