export function readShareTokenFromLocation(): string | null {
  if (typeof window === "undefined") return null;
  const hash = window.location.hash;
  if (!hash.startsWith("#share=")) return null;
  const value = hash.slice("#share=".length);
  return value ? decodeURIComponent(value) : null;
}
