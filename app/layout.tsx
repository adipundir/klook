import type { Metadata } from "next";
import { Inter, Inter_Tight } from "next/font/google";
import "./globals.css";

const inter = Inter({ variable: "--font-inter", subsets: ["latin"] });
const interTight = Inter_Tight({ variable: "--font-inter-tight", subsets: ["latin"] });

const description = "An autonomous trading agent for your own Claude, held to on-chain limits.";

export const metadata: Metadata = {
  // Absolute URLs for link previews. Vercel deployments resolve their own URL; set SITE_URL on any other host.
  metadataBase: process.env.SITE_URL ? new URL(process.env.SITE_URL) : undefined,
  title: {
    default: "klook: your Claude trades, the chain decides",
    template: "%s · klook",
  },
  description,
  openGraph: {
    type: "website",
    siteName: "klook",
    title: "klook: your Claude trades, the chain decides",
    description,
  },
  twitter: {
    card: "summary_large_image",
    title: "klook: your Claude trades, the chain decides",
    description,
  },
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html lang="en" className={`${inter.variable} ${interTight.variable} h-full antialiased`}>
      <body className="flex min-h-full flex-col">{children}</body>
    </html>
  );
}
