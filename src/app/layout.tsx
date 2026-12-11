import type { Metadata, Viewport } from "next";
import type { ReactNode } from "react";
import "./globals.css";

export const viewport: Viewport = { width: "device-width", initialScale: 1, viewportFit: "cover" };

export const metadata: Metadata = {
  title: "DYNAMIC ENGINE — Price-Action-First S/R + Options & Futures Order Flow",
  description:
    "Real-time NSE/BSE dynamic support and resistance intelligence built on Upstox data: multi-timeframe price action, supply/demand zones, futures basis mapping, options OI velocity, premium residual and volume profile.",
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body className="bg-[#070b12] text-slate-200 antialiased">{children}</body>
    </html>
  );
}
