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

**The wording follows the switch** (#769, decisions.md "The slot wording follows the departed-device switch"). Three lines said a registered device keeps its slot while it's off. They now read the switch from the API, so each says what is true at the time. With the switch off they keep today's wording; with it on they say a slot frees a few minutes after the router disconnects a device. The owner approves the new wording on the boards first (#743, step 1):

- `slotsFullBody` / `slotsFullBodyReleased` (PhoneDevices, Device slots, when every slot is in use);
- `adminDevicesFull` / `adminDevicesFullReleased` (AdminDevices, a customer's pop-up when every slot is in use);
- `adminEditSlotsHint` / `adminEditSlotsHintReleased` (AdminBundleEdit, under Registered device slots).

The page learns the switch from the response it already reads: `slots.releaseDeparted` from `/api/account/device-management`, and `releaseDeparted` from `/api/admin/wifi-devices` and `/api/admin/catalogue`. A missing flag, or anything but `true`, shows today's wording. A screen already open keeps its wording until it next reads: Live devices reads every 5 seconds, Devices and Edit bundle when they open.

## Rollout

1. Merge with the switch unset. Nothing changes.
2. Run the on-site test below on the test HotSpot or the RB5009, with the switch on for the test only.
3. Set `WIFI_RELEASE_DEPARTED_DEVICES=true` on `ndahi-api` in Render (by hand; it is not in `render.yaml`). The three lines above change with it; nothing else to deploy.
4. **To roll back,** remove the variable. Slots then count every registered device again. Nothing needs cleaning up, because nothing was removed. A running bundle may have more registered devices than slots. Each of them can still reconnect, the router still allows only as many online at once as the bundle has slots, and staff see the bundle in the audit log ("more devices than slots", #595). A new device is refused until the bundle ends or a device is replaced.

## On-site test

Use the same set-up as `unlimited-device-slots-test-plan.md`: device approval live, phones with **mobile data off**, and a customer account with a PIN. You need Personal Unlimited bundles with 1, 2 and 3 device slots (one at a time on the account), phones **A** to **E**, and Admin open on a computer. Note the API release from `/api/health` and the RouterOS version for the results table.

"Wait 5 minutes" after a phone leaves covers the router ending its session (2 minutes without reaching it) plus the 2 minutes before its slot frees. "Sign in" means the Wi-Fi sign-in on that phone, with the account's number and PIN, then connect.

1. **Switch off: unchanged.**
   - Do: make sure the variable is unset. On a 1-device bundle, connect phone **A**. In Admin, open Live devices → the customer's row, and Bundles → that bundle's Edit bundle. Then turn A's Wi-Fi off, wait 5 minutes, and sign in on phone **B**. On B, open Devices.
   - Expect: B is refused: "This bundle's device slot is in use, even when that device is offline", with **Replace a device** (test 4 of the slots plan). Today's wording everywhere: Devices on B says "All slots are in use. A new device can't connect, even while one of yours is off…"; while A was online, the Admin pop-up said "…until one is replaced, even if a registered device goes offline", and Edit bundle's hint ends "…even if a registered one is offline".
2. **Switch on: a new phone after A left.**
   - Do: set the variable and redeploy the API. Connect A, then turn A's Wi-Fi off. After 5 minutes, sign in on **B** with the PIN. On B, open Devices. In Admin, open the customer's pop-up in Live devices and the bundle's Edit bundle.
   - Expect: B connects. Home and Devices show 1 of 1 slot, held by B. The new wording everywhere: Devices says "All slots are in use. A new device can connect a few minutes after one of yours leaves NDAHI Wi-Fi…" (French: "Un nouvel appareil peut se connecter quelques minutes après…"); the Admin pop-up says "…A device's slot frees a few minutes after the router disconnects it."; Edit bundle's hint ends "A slot frees a few minutes after the router disconnects its device."
3. **Same phone, new address.**
   - Do: on **A** (holding the 1-device bundle's slot), set the NDAHI network's privacy setting to a different address (Android: "Use randomised MAC" ↔ "Use device MAC"; iPhone: Private Wi-Fi Address off ↔ on). Sign in again straight away. If refused, don't replace: wait 2 minutes and sign in again.
   - Expect: for up to about 2 minutes the router still shows A's old session, so a sign-in may be refused ("in use by a connected device", with **Replace a device**). Once the router has ended that session, the portal says "Refreshing your Wi-Fi connection…" and keeps trying for up to 2 minutes, then A connects with its new address. Devices shows 1 of 1, held by A's new address.
4. **Both online at once is still refused.**
   - Do: 1-device bundle with **B** online. Sign in on **A** and connect.
   - Expect: refused: "This bundle's device slot is in use by a connected device", with **Replace a device**. B stays online.
5. **Silent reconnect is kept.**
   - Do: after test 2 (B holds the slot, A released), turn B's Wi-Fi off and wait 5 minutes. Turn A's Wi-Fi back on with its original address.
   - Expect: A comes back through its saved HotSpot login without signing in, or, if the phone shows the sign-in page, signs in without a PIN, because its approval was kept. Only one device is online.
6. **Router reboot.**
   - Do: 1-device bundle with **A** online. Reboot the RB5009. Before A is back, sign in on **B**.
   - Expect: while the router can't be read, B is asked to wait ("Refreshing your Wi-Fi connection…"); a stale reading never frees A's slot. Once the router is read again, B connects only if A hasn't come back; if A is back first, B is refused ("in use by a connected device"). At no time are A and B both online (the router's `shared-users`).
7. **Two slots.**
   - Do: 2-device bundle with **A** and **B** online. Turn B's Wi-Fi off and wait 5 minutes. Sign in on **C**.
   - Expect: C connects. A is never disconnected. Devices shows 2 of 2: A and C.
8. **Main device with a new address.**
   - Do: 2-device bundle with **A** as the main device and **B** online. Turn A's Wi-Fi off and wait 5 minutes. On B, open Devices. Then change A's address (as in test 3), turn its Wi-Fi on and sign in with the PIN.
   - Expect: on B, no device is marked main, A's slot is free (1 of 2 used), and "Main device and connection requests" is open to set one up. A connects after owner verification with the PIN; then Devices on A offers to set it up as the main device. B stays online throughout.
9. **Pairing code with a free slot.**
   - Do: 3-device bundle with **A** (main) online. On A, Devices → **Show a pairing code**. On phone **C**, open the Wi-Fi sign-in, choose the pairing code and type it.
   - Expect: C shows "Approved — connecting…" and connects without anyone approving. Devices shows 2 of 3 slots. A gets a "Device connected" notification. The security log has `wifi_pairing.code_connected`.
10. **Pairing code while the main device is away.**
    - Do: 2-device bundle with **A** (main) and **B** registered and online. Turn A's Wi-Fi off and wait 5 minutes. On **B**, open Devices → **Show a pairing code**, and type it on phone **D**.
    - Expect: D connects in A's place without anyone approving. Devices shows 2 of 2: B and D. The router never has more than two online.
11. **Pairing code with every slot in use.**
    - Do: 2-device bundle with **A** and **B** online. Show a pairing code on A and type it on **D**. Straight after, turn B's Wi-Fi off, wait 5 minutes, and type the same code on D again (within the code's 10 minutes).
    - Expect: first try: refused, the slots are in use. Second try: D connects with the same code.
12. **Roll back.**
    - Do: after test 7 (A and C online, B registered and off), unset the variable and redeploy the API. Sign in on a new phone **D**. Then turn C's Wi-Fi off and B's on. Show a pairing code on A and type it on phone **E**. Open Devices on A, and Edit bundle in Admin.
    - Expect: D is refused: the old rule is back. B, already registered, reconnects once C is off, and the router never has more than two online. E waits for the main device's approval, as before. The roll-back disconnected nothing. Today's wording is back: Devices on A says "…even while one of yours is off" (A, B and C hold the 2 slots, so it shows full), and Edit bundle's hint ends "…even if a registered one is offline". The audit log notes the bundle has more devices than slots (#595).

## Record the results

Fill in one row per test on site, then post the table on #743.

| # | Test | Date | RouterOS version | API release | Pass / fail | Notes |
|---|---|---|---|---|---|---|
| 1 | Switch off: unchanged | | | | | |
| 2 | Switch on: a new phone after A left | | | | | |
| 3 | Same phone, new address | | | | | |
| 4 | Both online at once is still refused | | | | | |
| 5 | Silent reconnect is kept | | | | | |
| 6 | Router reboot | | | | | |
| 7 | Two slots | | | | | |
| 8 | Main device with a new address | | | | | |
| 9 | Pairing code with a free slot | | | | | |
| 10 | Pairing code while the main device is away | | | | | |
| 11 | Pairing code with every slot in use | | | | | |
| 12 | Roll back | | | | | |
