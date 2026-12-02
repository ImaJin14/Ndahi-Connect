# A voucher code alone connects the device (#684)

Someone who bought a slip types its code on NDAHI Wi-Fi and is connected, with no phone number and no PIN. **Save to my account** afterwards is optional. Board: `PhoneVoucher`.

Status: built and tested on local servers with a scripted router. **Not switched on.** It changes what admits a device on the site router, so the owner runs the on-site tests below first.

## The switch

`VOUCHER_CODE_CONNECT=on` on the API service (Render). Unset or `off`: the Wi-Fi page's **I have a code** leads to Sign in, as before, and `POST /api/wifi/pairing/voucher` answers 404.

It also needs what device approval already needs: the runtime router enabled, the device-approval policy, and the network queue running. If any of those is off, the page keeps the Sign in path.

## What happens

1. The page sends the code with the device's Wi-Fi address (MAC and IP from the HotSpot) and a random key that only this browser holds.
2. The server checks the guess limits, then asks the router to confirm that MAC is on the HotSpot at that address. An unconfirmed device goes no further.
3. The code must be unassigned stock: `available`, in no account, not reserved for a number (a gift keeps **Claim it with your number**), not a store promotion's free month, not Home WISP. Anything else gets the same answer as a wrong code.
4. The voucher starts now, with the validity it was issued with. It belongs to a **holder**: a record with no phone, no PIN and no way to sign in, tied to that MAC and the hash of the browser's key. Staff customer lists and counts leave holders out.
5. The router is told what it is told for any started voucher (`sync_voucher`), then to admit this one device (`connect_wifi_device`). Before admitting, the worker checks again that the holder, the MAC, the key hash and the router revision are the ones the request was made with. Device slots and the single-device rule apply as for any bundle.
6. **Save to my account**: after sign-in the browser presents its key; the voucher, its device approval and its history move to the account, and the holder is removed. An account with another bundle running is refused and the voucher stays on the device.

## Limits on guesses

Wrong codes in 15 minutes: 5 per device (MAC), 100 per public address, 300 overall. Everyone on the HotSpot shares the site's public address, which is why the address limit is the larger one. At a limit the answer is "Too many wrong codes" for right and wrong codes alike. A changed MAC resets only the device limit.

Codes are 8 characters from a 31-letter alphabet. At the overall limit (28,800 guesses a day) finding one of 10,000 unused codes would take about eight years on average.

## Audit log

- `voucher.code_activated`: the voucher and the last five characters of the device's Wi-Fi address.
- `voucher.saved_to_account`: the voucher and the account.

Wrong codes are security events (`voucher_connect.failed`), not audit entries.

## Known limits

- **Save needs the same browser.** The key is kept in that browser's storage. If the captive sign-in window closes and the person later opens another browser, the voucher keeps working on the device until it ends but can no longer be saved. A second proof (the code typed again on the same device) is a possible follow-up.
- **One device per code.** A bundle with more than one device slot connects the first device by code; the others are added from the account after saving.
- **A device that changes its Wi-Fi address** (private address rotation, or forgetting the network) is a different device to the router. It is not reconnected by the code. The private address help on Devices applies after saving.

## On-site tests (owner, test HotSpot, before switching on)

Use printed test slips from Admin → Vouchers → Batch to print or sell. Record each result here or in #684.

| # | Test | Expected |
| --- | --- | --- |
| 1 | Switch off. Join the test HotSpot, **I have a code**, enter a slip's code. | The page says **Continue** and leads to Sign in. Nothing is started. |
| 2 | Switch on. A phone that has never used NDAHI: **I have a code**, enter a 1-device slip's code, **Activate and connect**. | **You're connected** within about 20 seconds. The phone browses. In Admin the voucher is active, with one device, and no customer is added to Customers. |
| 3 | On a second phone, enter the same code. | "That code didn't work." The first phone stays connected. |
| 4 | Enter a wrong code six times on one phone. | The sixth says "Too many wrong codes. Wait 15 minutes". Another phone can still use a good code. |
| 5 | Enter a gift's code (a voucher reserved for a number). | "That code didn't work." The gift is still claimable with its number. |
| 6 | On the first phone, **Save to my account**, sign in to an account with no bundle. | Home shows the bundle; Devices shows the phone. The phone stays connected throughout. |
| 7 | Repeat 2 with another slip, then save to an account that has a bundle running. | "Your account already has a bundle running." The phone stays connected on the slip. |
| 8 | Let a slip's bundle end (use a 5-hour slip), or disconnect it in Admin. | The phone is disconnected like any ended bundle. |
| 9 | Turn the phone's Wi-Fi off and on during test 2's bundle. | It is online again by itself, or after entering the same code again in the same browser. Record which. |
| 10 | Audit log. | One "A voucher was started on a device with its code" per test 2 and 7, one "saved to an account" for test 6. |

Turn the switch on in production only after 1 to 10 pass.
