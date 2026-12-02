// One way to write a data amount on every customer page (#597), as the boards
// do: gigabytes with at most one decimal ("0.6 GB", "5 GB"; French "0,6 Go"),
// and whole megabytes under 0.1 GB ("45 MB"). Decimal units, like the router's.
import { currentLanguage } from "/shared/ui/dom.js";

export function dataAmount(bytes, lang = currentLanguage()) {
  const value = Math.max(0, Number(bytes)), fr = lang === "fr";
  if (bytes === null || bytes === undefined || !Number.isFinite(value)) return "";
  if (value >= 1e8) return `${(Math.round(value / 1e8) / 10).toLocaleString(fr ? "fr-FR" : "en-GB", { maximumFractionDigits: 1 })} ${fr ? "Go" : "GB"}`;
  // Something left, but less than a megabyte, is never written as nothing.
  return `${value > 0 && value < 5e5 ? "<1" : Math.round(value / 1e6)} ${fr ? "Mo" : "MB"}`;
}
