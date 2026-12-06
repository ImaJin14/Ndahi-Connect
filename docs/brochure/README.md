# NDAHI Connect — Connect, Pay & Get Online

Customer quick-start guide, 4 A4 pages, in English and French.

| File | What it is |
| --- | --- |
| `NDAHI-Connect-Pay-Get-Online-EN.pdf` | English edition, A4, print-ready (vector, about 100 KB, so it also goes out on WhatsApp as is) |
| `NDAHI-Connect-Pay-Get-Online-FR.pdf` | French edition, same layout |
| `portal-qr.svg` | QR code for `https://portal.ndahiconnect.net` (decoded and checked) |

**Editable source:** the design canvas boards `Brochure` (one source with an EN/FR switch), `BrochureEN` and `BrochureFR`, copied in `docs/redesign/screens/`. The screenshots inside are the real screen designs with demo data, so they follow the design. Issue: #434.

**State (6 Dec 2026): ready, not released.** The PDFs carry the support contact, WhatsApp +237 671 493 902, and no phone line ([owner, 27 Nov](https://github.com/ImaJin14/Ndahi-Connect/issues/434#issuecomment-7228283474)). The wording now matches the portal (see below). They go out once the owner's checks below are done; the release is tracked in #569.

## Rebuilding the PDFs

```bash
node scripts/brochure-pdf.mjs --whatsapp "+237 671 493 902"            # writes both PDFs here
node scripts/brochure-pdf.mjs --whatsapp "+237 …" --phone "+237 …"     # if a phone line is added later
node scripts/brochure-pdf.mjs --whatsapp "+237 …" --out /tmp/brochure  # a trial copy elsewhere
```

It prints the `BrochureEN` and `BrochureFR` boards (the `Brochure` board in each language, as rendered in `docs/redesign/screens/png/`) with Chromium: A4, no margins, backgrounds on, the way the first edition was printed. The board keeps its `[SUPPORT NUMBER]` and `[WHATSAPP NUMBER]` placeholders, and the script fills them in only in the printed copy. It stops if a placeholder is left or a typeface didn't load. It fetches the board's fonts from Google Fonts, so it needs internet. The fonts are embedded as static TrueType faces (DM Sans, Playfair Display), as in the first edition.

## Before public release (#569)

Checked against production on 2 Dec (#569); the three wording differences found then were corrected on the `Brochure` board on 6 Dec and the PDFs printed again: "I have a code" / « J'ai un code » (page 1, step 4), "Home → Devices" / « Accueil → Appareils » (page 3), "tap Try again" (page 4; the French already said « Réessayer »). The payment screenshot on page 2 now also shows the Card option, as the portal does since 6 Dec (#734).

- [x] Support contact: WhatsApp +237 671 493 902 only, no phone line. Filled in by the script above.
- [x] The Unlimited catalogue is on sale (production sells only the 20 Unlimited offers since 28 Nov), and the guide's wording matches the live portal.
- [x] The Mobile Money fee is worded "plus the Mobile Money fee", with no figure. A numeric fee may be added once the 2% is verified for MTN and Orange (#432): optional.
- [x] No short codes (`*126#`, `#150#`) in either edition.
- [x] No device-count claim for Home WISP (owner, 24 Nov).
- [x] The QR code decodes to `https://portal.ndahiconnect.net` in both PDFs.
- [ ] **Owner:** official network name, if the guide should name it (it says "the official NDAHI network").
- [ ] **Owner:** prices match the published catalogue on the day of printing (they matched on 2 Dec).
- [ ] **Owner:** QR code scanned from the printed page on an Android and an iPhone.
