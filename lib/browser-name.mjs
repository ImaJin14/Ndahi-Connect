// A browser's user-agent string in plain words, for notices customers read
// (#600): "Chrome, Windows", "Safari, iPhone". Only the common browsers and
// systems; anything else is "a browser". The raw string stays in the security
// record and is never shown in a notification.
const BROWSERS = [
  [/\bEdg(?:e|A|iOS)?\//, "Edge"], [/\bSamsungBrowser\//, "Samsung Internet"], [/\bOPR\/|\bOpera\b|\bOPiOS\//, "Opera"],
  [/\bFirefox\/|\bFxiOS\//, "Firefox"], [/\bCriOS\//, "Chrome"], [/\bChrome\/|\bChromium\//, "Chrome"], [/\bSafari\//, "Safari"],
];
const SYSTEMS = [
  [/\biPhone\b/, "iPhone"], [/\biPad\b/, "iPad"], [/\bAndroid\b/, "Android"], [/\bWindows\b/, "Windows"],
  [/\bCrOS\b/, "ChromeOS"], [/\bMacintosh\b|\bMac OS X\b/, "Mac"], [/\bLinux\b|\bX11\b/, "Linux"],
];
const first = (list, ua) => list.find(([pattern]) => pattern.test(ua))?.[1] || "";

// { browser, system, text }: text is "Chrome, Linux", "Safari", "Windows", or null when nothing is recognised.
export function browserName(userAgent) {
  const ua = typeof userAgent === "string" ? userAgent.slice(0, 500) : "";
  const browser = first(BROWSERS, ua), system = first(SYSTEMS, ua);
  return { browser, system, text: [browser, system].filter(Boolean).join(", ") || null };
}
