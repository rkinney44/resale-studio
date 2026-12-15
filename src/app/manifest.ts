import type { MetadataRoute } from "next";
export default function manifest(): MetadataRoute.Manifest {
  return {
    name: "Resale Studio", short_name: "Studio", description: "Private resale business studio",
    start_url: "/", display: "standalone", orientation: "any",
    background_color: "#faf6ef", theme_color: "#faf6ef",
    icons: [
      { src: "/icon-192.png", sizes: "192x192", type: "image/png" },
      { src: "/icon-512.png", sizes: "512x512", type: "image/png" },
      { src: "/icon-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
    ],
    shortcuts: [
      { name: "Scan", url: "/scan" }, { name: "Add item", url: "/add" }, { name: "Orders", url: "/orders" },
    ],
  };
}
