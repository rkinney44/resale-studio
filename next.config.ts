import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Every page is private and per-user, so nothing is statically cached.
  serverExternalPackages: ["postgres", "bwip-js", "pdf-lib", "heic-decode", "libheif-js", "jpeg-js"],
  experimental: { serverActions: { bodySizeLimit: "25mb" } },
  turbopack: {
    rules: {
      "*.css": { loaders: ["@tailwindcss/turbopack"], as: "*.css" },
    },
  },
  async headers() {
    return [{
      source: "/(.*)",
      headers: [
        { key: "X-Robots-Tag", value: "noindex, nofollow, noarchive" },
        { key: "X-Frame-Options", value: "SAMEORIGIN" } /* receipts preview in a frame on our own pages only */,
        { key: "X-Content-Type-Options", value: "nosniff" },
        { key: "Referrer-Policy", value: "no-referrer" },
        { key: "Permissions-Policy", value: "camera=(self), microphone=(), geolocation=()" },
      ],
    }];
  },
};

export default nextConfig;
