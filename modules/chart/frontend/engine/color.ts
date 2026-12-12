/* Small canvas colour helpers shared by the engine's primitives: hex colours at an opacity, and
   whether a colour is dark (so a tinted fill over it needs more or less alpha). */

/** A hex colour at an opacity between 0 and 1; other CSS colours carry their own opacity and stay as they are. */
export function withAlpha(color: string, alpha: number): string {
  if (!color.startsWith("#")) return color;
  const hex = color.replace("#", "");
  const full = hex.length === 3 ? [...hex].map(channel => channel + channel).join("") : hex.slice(0, 6);
  const [red, green, blue] = [0, 2, 4].map(offset => parseInt(full.slice(offset, offset + 2), 16));
  return `rgba(${red}, ${green}, ${blue}, ${alpha})`;
}

/** Whether a hex colour reads as dark (unknown or non-hex colours are treated as dark). */
export function isDarkHex(hex: string): boolean {
  const match = /^#?([0-9a-f]{6})/i.exec(hex.trim());
  if (!match) return true;
  const value = parseInt(match[1], 16);
  const luminance = 0.299 * ((value >> 16) & 255) + 0.587 * ((value >> 8) & 255) + 0.114 * (value & 255);
  return luminance < 140;
}
