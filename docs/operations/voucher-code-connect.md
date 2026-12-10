# A voucher code alone connects the device (#684)

Someone who bought a slip types its code on NDAHI Wi-Fi and is connected, with no phone number and no PIN. **Save to my account** afterwards is optional. Board: `PhoneVoucher`.

Status: built and tested on local servers with a scripted router. Production reports it **on** (`/api/wifi/pairing/config` answered `voucherConnect: true` on 10 Dec). The on-site tests below have not been confirmed. It changes what admits a device on the site router, so the owner runs them.

The second proof for **Save to my account** (the code typed again on the same device, #767) goes live with the deploy that carries it, because the switch is already on. Tests 11 to 13 below cover it.

## The switch

`VOUCHER_CODE_CONNECT=on` on the API service (Render). Unset or `off`: the Wi-Fi page's **I have a code** leads to Sign in, as before, and `POST /api/wifi/pairing/voucher` answers 404.

It also needs what device approval already needs: the runtime router enabled, the device-approval policy, and the network queue running. If any of those is off, the page keeps the Sign in path.

## What happens

1. The page sends the code with the device's Wi-Fi address (MAC and IP from the HotSpot) and a random key that only this browser holds. The browser keeps the key, the code and the Wi-Fi address for **Save to my account**.
2. The server checks the guess limits, then asks the router to confirm that MAC is on the HotSpot at that address. An unconfirmed device goes no further.
3. The code must be unassigned stock: `available`, in no account, not reserved for a number (a gift keeps **Claim it with your number**), not a store promotion's free month, not Home WISP. Anything else gets the same answer as a wrong code.
4. The voucher starts now, with the validity it was issued with. It belongs to a **holder**: a record with no phone, no PIN and no way to sign in, tied to that MAC and the hash of the browser's key. Staff customer lists and counts leave holders out.
5. The router is told what it is told for any started voucher (`sync_voucher`), then to admit this one device (`connect_wifi_device`). Before admitting, the worker checks again that the holder, the MAC, the key hash and the router revision are the ones the request was made with. Device slots and the single-device rule apply as for any bundle.
   The same code typed again on the same device (the holder's MAC) is that device's voucher, in this browser or another one (#767). It shows **You're connected** again, and connects the device again if it had dropped off. Before #767 another browser was told "That code didn't work."
6. **Save to my account**: after sign-in, the voucher, its device approval and its history move to the account, and the holder is removed. An account with another bundle running is refused and the voucher stays on the device. Either of two proofs saves it:
   - **The browser's key** (`browser_key`): the browser that typed the code presents its key.
   - **The code typed again on the same device** (`device_code`, #767; only while the switch is on): a browser without the key, such as the phone's browser app after the sign-in window closed, sends the code with the device's Wi-Fi address. The server checks it as it checks a code on the code page: the guess limits, then the router confirms that MAC is on the HotSpot at that address, then the MAC must be the one on the voucher's device approval. Another device with the code, the device with another code, or a code that doesn't exist all get the same answer as a wrong code ("That code didn't work"), and each counts towards the limits below. With the switch off, only the key saves.

## Limits on guesses

Wrong codes in 15 minutes: 5 per device (MAC), 100 per public address, 300 overall. Everyone on the HotSpot shares the site's public address, which is why the address limit is the larger one. At a limit the answer is "Too many wrong codes" for right and wrong codes alike. A changed MAC resets only the device limit.

Wrong codes on the code page and on **Save to my account** (the code proof) count together. The address and overall limits are checked before the router is asked about a device.

Codes are 8 characters from a 31-letter alphabet. At the overall limit (28,800 guesses a day) finding one of 10,000 unused codes would take about eight years on average.

## Audit log

- `voucher.code_activated`: the voucher and the last five characters of the device's Wi-Fi address.
- `voucher.saved_to_account`: the voucher, the account and the proof that saved it: `proof` is `browser_key` (the browser that typed the code) or `device_code` (the code typed again on the same device, #767; the entry then also has the last five characters of the device's Wi-Fi address). The Audit log row reads the same for both; **Export** shows the proof.

Wrong codes are security events (`voucher_connect.failed`, with `save: true` when typed for Save to my account), not audit entries.

## Known limits

- **Save needs the same browser or the same device with the code (#767).** The key is kept in the storage of the browser that typed the code. If the captive sign-in window closes and the person later uses another browser on the same phone, they type the code again there (Wi-Fi start page → **I have a code**): **You're connected**, then **Save to my account** works. That browser needs the phone's Wi-Fi details from the HotSpot, so it has to open through the Wi-Fi start page; a browser that opens the portal directly can't prove which device it is on. Another phone with the code can't save it.
- **Trade-off of the code proof.** The MAC and Wi-Fi address aren't secret: the HotSpot hands them to the page, and other devices on the Wi-Fi can learn them. The code is the secret. Someone who holds the code and gives the device's MAC and Wi-Fi address, from NDAHI Wi-Fi and signed in to their own account, could save the voucher to that account, with the device's approval. Before #767, once the voucher had started, the code was no use without the first browser's key. The guess limits and the wrong-code answer keep the save from being used to try codes.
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
| 9 | Turn the phone's Wi-Fi off and on during test 2's bundle. | It is online again by itself, or after entering the same code again on that phone, in any browser (#767). Record which. |
| 10 | Audit log. | One "A voucher was started on a device with its code" per test 2 and 7, one "saved to an account" for test 6. |
| 11 | The code typed again on the same phone (#767). Repeat 2 with another slip and close the sign-in window without saving. Admin → Devices → **Disconnect** the phone (it can sign in again; its approval is kept). On the phone, open the browser app (not the sign-in window) and open an `http://` address so the Wi-Fi start page opens. **I have a code**, enter the same code. | **You're connected** within about 20 seconds; the phone browses again. |
| 12 | On a second phone, enter test 11's code. | "That code didn't work." The first phone stays connected. |
| 13 | In test 11's browser, **Save to my account**, sign in to an account with no bundle. | Home shows the bundle; Devices shows the phone, which stays connected. Audit log → **Export**: this "saved to an account" entry has `"proof":"device_code"`; test 6's has `"proof":"browser_key"`. |

Production already reports the switch on. Record 1 to 13 here or in #684 and #767.
