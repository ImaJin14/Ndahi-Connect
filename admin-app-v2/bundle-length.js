// One way to name a bundle's length everywhere in the admin (#599), the way
// the catalogue does: "5 hours", "24 hours", "7 days", "30 days" (French "5
// heures", "24 heures", "7 jours", "30 jours"). Whole days from two days up;
// hours otherwise, so a day-long bundle never reads "1 day" or "0 days".
import { format } from "/shared/i18n.js";
import { currentLanguage } from "/shared/ui/dom.js";

export function bundleLength(hours, lang = currentLanguage()) {
  const h = Number(hours);
  if (!Number.isFinite(h) || h <= 0) return "";
  if (h >= 48 && h % 24 === 0) return format("adminDays", { count: h / 24 }, lang);
  return format(h === 1 ? "adminOneHour" : "adminHours", { count: h }, lang);
}
