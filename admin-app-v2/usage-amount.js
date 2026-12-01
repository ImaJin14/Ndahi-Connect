// A data amount in the admin (#623): MB below 1 GB, then GB with one decimal,
// TB from 1,000 GB; French "Mo", "Go", "To". Shares with one decimal ("8.9%").
import { currentLanguage } from "/shared/ui/dom.js";

const fr = () => currentLanguage() === "fr", locale = () => (fr() ? "fr-FR" : "en-GB");
const one = (n) => (Math.round(n * 10) / 10).toLocaleString(locale(), { minimumFractionDigits: 0, maximumFractionDigits: 1 });
export function usageAmount(bytes) {
  const value = Math.max(0, Number(bytes) || 0);
  if (value < 1e9) return `${Math.round(value / 1e6)} ${fr() ? "Mo" : "MB"}`;
  if (value < 1e12) return `${one(value / 1e9)} ${fr() ? "Go" : "GB"}`;
  return `${one(value / 1e12)} ${fr() ? "To" : "TB"}`;
}
export const usageShare = (part, whole) => `${(whole > 0 ? Math.round(part / whole * 1000) / 10 : 0).toLocaleString(locale(), { minimumFractionDigits: 1, maximumFractionDigits: 1 })}${fr() ? " %" : "%"}`;
