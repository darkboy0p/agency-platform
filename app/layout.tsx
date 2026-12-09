import "./globals.css";
import type { ReactNode } from "react";

export const metadata = { title: "AVERIX TECHNOLOGIES — Your business, online" };

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" suppressHydrationWarning>
      <body>{children}</body>
    </html>
  );
}
