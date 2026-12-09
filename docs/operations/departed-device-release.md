# Departed devices release their slots: rollout and on-site test

Owner, 10 Dec 2026: "automatically release devices after router disconnects them so that next login, they easily reconnect even if mac address changes". Later the same day: "release all devices, even main cus it's mac address could also change... so release even it and let user use pairing code to add more than one devide when the bundle still has open slots".

This changes one rule of Personal Unlimited device slots (#334, `unlimited-device-slots-test-plan.md`). Until now, a registered device kept its slot while offline. A phone that came back with a new private Wi-Fi address was then refused ("slot in use") until the customer replaced the old address with their PIN.

## What changes when the switch is on

`WIFI_RELEASE_DEPARTED_DEVICES=true` on the API service turns it on. It is off when unset, and any other value also leaves it off.

- **When a slot frees.** A Personal Unlimited device stops holding its slot once the router has disconnected it. That means a complete router reading, at most 2 minutes old, no longer lists the device, and the device was last seen online at least 2 minutes before that reading. The router itself ends a HotSpot session after 2 minutes without reaching the device (`keepalive-timeout`). So a slot frees about 2 to 4 minutes after a phone leaves.
- **The next sign-in.** A phone that comes back with a new address can connect at its next sign-in, with the PIN as before, as long as a slot is free. If the device that left is still inside its 2 minutes, the portal shows "Refreshing your Wi-Fi connection…" and keeps trying for up to 2 minutes, instead of sending the customer to **Replace a device**.
- **Nothing is removed from the router.** The device's approval and its HotSpot cookie stay. A phone that keeps the same address still reconnects on its own if a slot is free.
- **The router keeps the hard limit.** The bundle's HotSpot user profile allows `shared-users` = the number of slots. However slots are counted, the router never lets more devices online at once than the bundle has slots.
- **When the router can't be read.** A stale or missing reading never frees a slot. The server asks for a fresh reading first.
- **The main device is released too.** While the router has disconnected it, the main device holds no slot and has no main-device role: its browser can't approve requests, and Devices offers to set up a main device. Back online with the same address, it is the main device again. With a new address, the owner signs in with the PIN to connect it (owner recovery, as for a lost main device), then sets it up as the main device. Its registration is kept, so approval expiry (`WIFI_SECONDARY_EXPIRY_ENABLED`) never treats it as a secondary device.
- **A pairing code connects a device by itself.** On a Personal Unlimited bundle with a free slot, a device that types a pairing code from **Devices → Add a device** connects straight away, with no approval from the main device. That matters most while the main device is away, because nobody else could approve. When every slot is in use, the code is refused ("in use by a connected device") but stays valid for another try within its 10 minutes. On other bundles, or with the switch off, a code still asks the main device to approve, as before.
- **What doesn't change.** Removals that are waiting for the router still hold their slot. Bundles without slots (the earlier catalogue, Home WISP) are untouched.

**Why a pairing code is safe to connect by itself.** Only a signed-in session of the account can show one. It works once, for 10 minutes, and wrong codes are limited per address. The device must be on NDAHI Wi-Fi, because the router identifies it. Before connecting, the router worker checks three things again: the session that showed the code is still signed in, the PIN hasn't changed since, and the switch is still on. If any check fails, the device isn't connected ("request access again"). Each connection is recorded as `wifi_pairing.code_connected` in the security log. The owner also gets a "Device connected" notification.

**Trade-off (owner's decision).** The written rule "deny new devices even if a registered device is offline" (spec §3) and its network check ("Phone B is denied direct access even when Phone A is offline") no longer hold while the switch is on. A 1-device bundle can now be used by different phones **one at a time**, by anyone who has the account PIN, or the voucher code when voucher-code connect is on. The router still never allows two at once.

**Copy to update before switching on.** These strings come from the boards and say slots are held while a device is off. The owner has to approve the new wording on the boards first:

- `slotsFullBody` (PhoneDevices, "even while one of yours is off");
- `adminDevicesFull` (AdminDevices);
- `adminEditSlotsHint` (AdminBundleEdit).

## Rollout

1. Merge with the switch unset. Nothing changes.
2. Run the on-site test below on the test HotSpot or the RB5009, with the switch on for the test only.
3. Set `WIFI_RELEASE_DEPARTED_DEVICES=true` on `ndahi-api` in Render (by hand; it is not in `render.yaml`), together with the copy update above.
4. **To roll back,** remove the variable. Slots then count every registered device again. Nothing needs cleaning up, because nothing was removed. A running bundle may have more registered devices than slots. Each of them can still reconnect, the router still allows only as many online at once as the bundle has slots, and staff see the bundle in the audit log ("more devices than slots", #595). A new device is refused until the bundle ends or a device is replaced.

## On-site test

Use the same set-up as `unlimited-device-slots-test-plan.md`: device approval live, phones with **mobile data off**, and a customer account with a PIN.

| # | Test | Steps | Expected |
|---|---|---|---|
| 1 | **Switch off: unchanged** | Unset the variable. 1-device bundle: phone **A** connected. Turn A's Wi-Fi off and wait 5 minutes. Sign in on phone **B** and connect. | Refused: slot in use (test 4 of the slots plan). |
| 2 | **Switch on: a new phone after A left** | Set the variable and redeploy the API. A connected, then A's Wi-Fi off. After 5 minutes, sign in on **B** and connect with the PIN. | B connects. Home and Devices show 1 of 1 slot, held by B. |
| 3 | **Same phone, new address** | On **A**, set the NDAHI network's privacy setting to a different address (Android: "Use randomised MAC" ↔ "Use device MAC"; iPhone: Private Wi-Fi Address off ↔ on). Then reconnect and sign in. | First, while A's old session is still on the router (about 2 minutes), the portal says it's refreshing and keeps trying. Then A connects with its new address. You never get **Replace a device**, unless the old session is still online after 2 minutes. |
| 4 | **Both online at once is still refused** | 1-device bundle with **B** online. Sign in on **A** and connect. | Refused: "in use by a connected device", with **Replace a device**. B stays online. |
| 5 | **Silent reconnect is kept** | With A released (test 2), turn B's Wi-Fi off and wait 5 minutes, then turn A's Wi-Fi back on with its original address. | A comes back through its saved HotSpot login without signing in, or, if the phone shows the sign-in page, signs in without a PIN, because its approval was kept. Only one device is online. |
| 6 | **Router reboot** | With A online, reboot the RB5009. Before A is back, sign in on **B**. | Within the first minutes after the reboot, B is asked to wait while the router is read again. It never connects while A also comes back: at most one device is online at any time (the router's `shared-users`). |
| 7 | **Two slots** | 2-device bundle: A and B online. Turn B off and wait 5 minutes. Sign in on **C**. | C connects. A is never disconnected. |
| 8 | **Main device with a new address** | 2-device bundle with **A** as the main device and **B** online. Turn A's Wi-Fi off and wait 5 minutes. On B, open Devices. Then change A's address (as in test 3), reconnect A and sign in with the PIN. | On B, no device is marked main, and A's slot is free. A connects after owner verification with the PIN, then Devices on A offers to set it up as the main device. B stays online throughout. |
| 9 | **Pairing code with a free slot** | 3-device bundle, **A** (main) online. On A, Devices → Add a device. On phone **C**, open Wi-Fi sign-in, choose the pairing code and type it. | C shows "Approved — connecting…" and connects without anyone approving. Devices shows 2 of 3 slots. A gets a "Device connected" notification. |
| 10 | **Pairing code while the main device is away** | 2-device bundle: A (main) and B registered. Turn A's Wi-Fi off and wait 5 minutes. Sign in on **B**, get a pairing code, and type it on phone **D**. | D connects in A's place. The router never has three online at once. |
| 11 | **Pairing code with every slot in use** | 2-device bundle with A and B online. Get a code on A and type it on **D**. Then turn B off, wait 5 minutes, and type the same code on D again within its 10 minutes. | First try: refused, slots in use. Second try: D connects with the same code. |
| 12 | **Roll back** | After test 7, unset the variable and redeploy. With A and C online, sign in on a new phone **D**. Then turn C off and turn B on. Get a pairing code on A and type it on **E**. | D is refused: the old rule is back. B, already registered, reconnects once C is off, and the router never lets three online at once. E waits for the main device's approval, as before. The roll-back disconnected nothing. |

## Record the results

| # | Date | RouterOS version | API release | Pass / fail | Notes |
|---|---|---|---|---|---|
| 1 | | | | | |
| 2 | | | | | |
| 3 | | | | | |
| 4 | | | | | |
| 5 | | | | | |
| 6 | | | | | |
| 7 | | | | | |
| 8 | | | | | |
| 9 | | | | | |
| 10 | | | | | |
| 11 | | | | | |
| 12 | | | | | |
