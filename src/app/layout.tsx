import type { Metadata, Viewport } from "next";
import "./globals.css";
import { SwRegister } from "@/components/sw-register";

export const metadata: Metadata = {
  title: { default: "Resale Studio", template: "%s · Resale Studio" },
  description: "Private resale business studio",
  robots: { index: false, follow: false },
  appleWebApp: { capable: true, title: "Resale Studio", statusBarStyle: "default" },
  icons: { icon: "/icon.svg", apple: "/apple-icon.png" },
};
export const viewport: Viewport = { themeColor: "#faf6ef", width: "device-width", initialScale: 1, viewportFit: "cover" };

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className="h-full antialiased">
      <body className="min-h-full">{children}<SwRegister /></body>
    </html>
  );
}
