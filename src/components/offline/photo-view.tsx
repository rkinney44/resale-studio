"use client";
import { useRef, useState } from "react";
import { ImageOff } from "lucide-react";
import { cn } from "@/lib/cn";

/**
 * Shows a stored photo. Uses the JPEG display copy when there is one, otherwise the original.
 * If the browser can't draw it (a HEIC original with no display copy, outside Safari), it shows a calm
 * "Preview not available on this device, original is saved" tile instead of a broken image.
 *
 * `onShown` fires once when a photo that still needs a display copy did load here, which means this browser can read it:
 * the caller can use that moment to make and save the display copy for everyone else.
 */
export function PhotoView({ src, displaySrc, needsDisplayCopy = false, alt, className, loading = "lazy", onShown }: {
  src: string | null; displaySrc?: string | null; needsDisplayCopy?: boolean; alt: string; className?: string; loading?: "lazy" | "eager"; onShown?: () => void;
}) {
  const url = displaySrc || src;
  // remembered per address, so a new photo in the same tile starts fresh
  const [brokenUrl, setBrokenUrl] = useState<string | null>(null);
  const told = useRef<string | null>(null);
  const broken = !!url && brokenUrl === url;
  if (!url || broken) {
    return (
      <div className={cn("flex h-full w-full flex-col items-center justify-center gap-1 bg-ivory-deep p-2 text-center text-xs text-charcoal-soft", className)} role="img" aria-label={`${alt}. Preview not available on this device. The original is saved.`} data-testid="photo-no-preview">
        <ImageOff className="h-5 w-5 text-taupe-deep" aria-hidden />
        <span>{url ? "Preview not available on this device, original is saved" : "No preview"}</span>
      </div>
    );
  }
  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img src={url} alt={alt} loading={loading} className={cn("h-full w-full object-cover", className)}
      onError={() => setBrokenUrl(url)}
      onLoad={() => { if (needsDisplayCopy && !displaySrc && told.current !== url) { told.current = url; onShown?.(); } }} />
  );
}
