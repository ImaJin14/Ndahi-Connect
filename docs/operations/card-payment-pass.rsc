# NDAHI card payment pass: RouterOS 7, run once per hotspot router.
# See docs/operations/billing-experience.md, "The card payment pass".
#
# A device paying by card gets a few minutes on its own HotSpot login (profile
# ndahi-card-pass-v1, which NDAHI creates). Its address joins the address list
# ndahi-card-pass while that login is on. These two rules let that list out
# over HTTPS (TCP 443) only, so Flutterwave's card page and the bank's 3-D
# Secure page load, and nothing else does. NDAHI gives no pass until both rules
# are present and enabled, exactly as below (comment, list, action).
#
# Before running:
#  - Export the configuration first: /export file=before-card-pass
#  - The router's clock must be right (NTP): the pass ends by the router's time.
#  - DNS: devices must use the router's DNS (the hotspot's usual setup). DNS to
#    the router is input-chain traffic and is not affected; other DNS servers
#    are blocked while on the pass (UDP), as is QUIC (browsers fall back to TCP).
#  - place-before=0 puts each rule first in the filter list, above any rule that
#    accepts or FastTracks hotspot traffic. Check the order afterwards with
#    /ip firewall filter print where comment~"ndahi:card-pass"
/ip firewall filter
add chain=forward src-address-list=ndahi-card-pass protocol=!tcp action=drop comment="ndahi:card-pass:non-tcp" place-before=0
add chain=forward src-address-list=ndahi-card-pass protocol=tcp dst-port=!443 action=drop comment="ndahi:card-pass:non-https" place-before=0

# To switch passes off on this router: disable either rule. NDAHI then gives no
# pass, and the card page opens only for devices already online.
# /ip firewall filter disable [find where comment~"ndahi:card-pass"]
