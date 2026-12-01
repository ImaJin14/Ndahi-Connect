# Router configuration backups (#120)

Once a day the API asks the saved live RouterOS router for its configuration, keeps the newest 14 copies, and lets the owner download one to restore a reset router.

## What a backup holds

- **Included:** the output of `/export terse`: interfaces and VLANs, addresses, DHCP, HotSpot server and profiles, walled garden, firewall, NAT, routes, WireGuard and users. RouterOS hides sensitive values by default; the `show-sensitive` flag is not used.
- **Hidden by RouterOS:** sensitive values. On top of that, NDAHI replaces any `password=`, `secret=`, `private-key=` or other key value still present with `"<removed>"`.
- **Left out:** everything NDAHI writes from its own database:
  - voucher HotSpot users (`comment=ndahi:voucher:…`);
  - their expiry schedules (`ndahi-expiry-…`);
  - bundle speed queues (`ndahi-speed-…`);
  - Home router users (`nhd_…`).

  These hold customers' voucher codes, and an old copy would bring back ended vouchers. After a restore, router reconciliation finds every active voucher "missing on router" and syncs it again within 5 minutes.
- **Storage:** each backup is sealed with `NETWORK_CONFIG_KEY` (AES-256-GCM) and stored beside the application state (`events` rows of kind `router_backup`), never loaded with it. Without the same key a backup can't be opened, so keep the key's own backup as `docs/operations/` already asks.

## When it runs

- **Production only**, with router reconciliation (`NETWORK_RECONCILIATION_ENABLED`).
- **Only for the saved live router:** Admin → Network setup shows "Use saved router for vouchers" switched on, and `NETWORK_CONFIG_KEY` is set. The bridge (`MIKROTIK_API_URL`) doesn't export.
- **Hourly check:** if no backup is newer than `ROUTER_BACKUP_HOURS` (24 by default), it queues `export_config` on the router command queue. That queue retries, dead-letters and alerts like every other router command.
- **Off switch:** `ROUTER_BACKUP_HOURS=0` turns it off.

## Admin API

| Request | Who | Answer |
|---|---|---|
| `GET /api/admin/router-backups` | owner, operator | `{ backups: [{ id, at, bytes, sha256, routerRevision, removed }], everyHours }`, newest first |
| `GET /api/admin/router-backups/<id>` | owner | The backup as `ndahi-router-<date>.rsc` (text). Each download is recorded in the audit log. |
| `POST /api/admin/router-backups` | owner | Queues a backup now (202), or 409 without the saved live router. |

There is no button in Admin yet: it needs a design (see #120).

## Check on the RB5009 (before relying on it)

1. **The API user's rights.** Exporting runs a script through REST `/execute`, which needs the `read`, `write` and `test` policies:
   ```routeros
   /user print detail where name=<ROUTER_REST_USER>
   /user group print detail where name=<that user's group>
   ```
   Add `test` to the group if it's missing. Don't add `sensitive`: the backup must not carry secrets.
2. **Ask for one now:** `POST /api/admin/router-backups` as the owner. Within a minute, Admin → Router commands shows `export_config` processed.
   - If it fails with "The router returned no configuration", the group lacks a policy.
   - If it fails with "not a configuration export", or reports that a section could not be exported, record the reason shown and stop. Do not treat an incomplete export as a backup.
3. **Download it**, and check that:
   - it starts with the RouterOS version line and contains `/interface vlan`, `/ip hotspot` and `/ip firewall filter`;
   - it has no voucher code (`NC-`) and no secret.
4. **Compare with the router:** run `/export terse` in the terminal. Apart from the NDAHI lines listed above and the removed values, the two should match.

## Restore a reset router

1. Connect to ether8 (the recovery LAN, 192.168.88.1) with WinBox. Bring the router to the RouterOS version in the backup's first line.
2. Open the downloaded `.rsc` and re-enter the values shown as `"<removed>"`:
   - WireGuard private key: from the cloud VM's peer configuration;
   - API user's password: from Render → `ndahi-api` → Environment;
   - Wi-Fi keys.
3. Paste it into New Terminal, a section at a time (`/interface`, then `/ip address`, `/ip pool`, `/ip dhcp-server`, `/ip hotspot`, `/ip firewall`, `/ip route`, the rest).
   - RouterOS stops a section at its first error. Read it, fix that line, and paste the rest of the section again.
4. Check WireGuard (`/ping 10.77.0.1`) and that a phone reaches the HotSpot login page.
5. Wait 5 minutes: router reconciliation puts every active voucher back. Admin → Network checks should then show no "missing on router".
