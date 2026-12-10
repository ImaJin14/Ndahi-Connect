# NDAHI Connect — Connect, Pay & Get Online

Customer quick-start guide, 4 A4 pages, in English and French.

| File | What it is |
| --- | --- |
| `NDAHI-Connect-Pay-Get-Online-EN.pdf` | English edition, A4, print-ready (vector, about 100 KB, so it also goes out on WhatsApp as is) |
| `NDAHI-Connect-Pay-Get-Online-FR.pdf` | French edition, same layout |
| `portal-qr.svg` | QR code for `https://portal.ndahiconnect.net` (decoded and checked) |
| `../../customer-app-v2/guide/` | The portal's copy (owner, 10 Dec): the same two PDFs and a picture of each page, shown at `/guide.html` from the Wi-Fi start page (canvas: PhoneGuide). A test keeps the PDFs the same as these. |

**Editable source:** the design canvas boards `Brochure` (one source with an EN/FR switch), `BrochureEN` and `BrochureFR`, copied in `docs/redesign/screens/`. The screenshots inside are the real screen designs with demo data, so they follow the design. Issue: #434.

**State (10 Dec 2026): ready to print.** The PDFs carry the support contact, WhatsApp +237 671 493 902, and no phone line ([owner, 27 Nov](https://github.com/ImaJin14/Ndahi-Connect/issues/434#issuecomment-7228283474)), the official networks "Ndahi Connect" and the zone networks whose names start with "Ndahi Connect" (owner, 6 and 10 Dec), and the prices on sale on 10 Dec, read from the bundles API (the same as on 6 Dec). Release is tracked in #569.

## Rebuilding the PDFs

```bash
node scripts/brochure-pdf.mjs --whatsapp "+237 671 493 902"            # writes both PDFs here, and the portal's copy
node scripts/brochure-pdf.mjs --whatsapp "+237 …" --phone "+237 …"     # if a phone line is added later
node scripts/brochure-pdf.mjs --whatsapp "+237 …" --out /tmp/brochure  # a trial copy elsewhere (the portal's copy is left alone unless --portal names a folder)
node scripts/brochure-pdf.mjs --whatsapp "+237 …" --api https://…      # prices from another API (staging, a local server)
```

It prints the `BrochureEN` and `BrochureFR` boards (the `Brochure` board in each language, as rendered in `docs/redesign/screens/png/`) with Chromium: A4, no margins, backgrounds on, the way the first edition was printed. The board keeps its `[SUPPORT NUMBER]` and `[WHATSAPP NUMBER]` placeholders, and the script fills them in only in the printed copy. It stops if a placeholder is left or a typeface didn't load. Printing here also writes the portal's copy to `customer-app-v2/guide/`: both PDFs and a 1.5× JPEG of each page; commit them together so the Wi-Fi page shows the guide that was printed. It fetches the board's fonts from Google Fonts, so it needs internet. The fonts are embedded as static TrueType faces (DM Sans, Playfair Display), as in the first edition.

**Prices always come from the bundles API** (owner, 6 Dec). The script reads the catalogue on sale from `GET /api/plans` (production, `https://api.ndahiconnect.net`, unless `--api` says otherwise) and fills the price table and the Home WISP price in the printed copy; the prices on the board are only sample data. A cell the catalogue doesn't sell prints "—". The script stops, printing nothing, if the API doesn't answer, if Home WISP isn't on sale, or if a bundle on sale has no place in the table (another validity or device count): change the `Brochure` board first. It logs the prices it used. Print again whenever prices change. Behind an HTTPS proxy, run it with `NODE_USE_ENV_PROXY=1` (Node's fetch otherwise ignores `HTTPS_PROXY`).

## Before public release (#569)

Checked against production on 2 Dec (#569); the three wording differences found then were corrected on the `Brochure` board on 6 Dec: "I have a code" / « J'ai un code » (page 1, step 4), "Home → Devices" / « Accueil → Appareils » (page 3), "tap Try again" (page 4; the French already said « Réessayer »). The payment screenshot on page 2 now also shows the Card option, as the portal does since 6 Dec (#734).

- [x] Support contact: WhatsApp +237 671 493 902 only, no phone line. Filled in by the script above.
- [x] The Unlimited catalogue is on sale, and the guide's wording matches the live portal.
- [x] Network names: "Ndahi Connect" (owner, 6 Dec) and the zone networks, whose names start with "Ndahi Connect" (owner, 10 Dec: "zones too apply"), on page 1 (step 1, the warning and the power note) and page 3 (Home WISP).
- [x] Power note on page 1 (owner, 6 Dec): the service is on as long as there is light (electricity); during a power cut the network is off and comes back with the power.
- [x] Prices come from the bundles API at print time (owner, 6 Dec). The 6 Dec PDFs: 20 bundles on sale, the same figures as before.
- [x] The Mobile Money fee is worded "plus the Mobile Money fee", with no figure. A numeric fee may be added once the 2% is verified for MTN and Orange (#432): optional.
- [x] No short codes (`*126#`, `#150#`) in either edition.
- [x] No device-count claim for Home WISP (owner, 24 Nov).
- [x] The QR code decodes to `https://portal.ndahiconnect.net` in both PDFs (6 Dec), and scanning it opens the portal (owner, 6 Dec).
