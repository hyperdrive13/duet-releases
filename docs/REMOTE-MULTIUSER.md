# Remote access and multiple users

This document covers three meanings of "multi-user" for Duet Matrix phone access, and what is implemented.

## A. Many people, each with Duet Matrix on their own PC

Implemented:
- Nothing in the phone-access code or docs depends on one PC. The PC's Wi-Fi addresses, Tailscale name and
  addresses, public address and certificate are detected or created on each PC.
- `PHONE-SETUP.md` is generic. Tests use placeholder names.
- Tailscale is optional. Without Tailscale, phones use the home Wi-Fi, or outside access (below).
  If Tailscale is missing, signed out, or has no usable name, Settings → Phone says so and LAN access keeps working.
- Duet reads Tailscale status only (`tailscale status --json`). It does not run `tailscale cert` or change any
  Tailscale setting. A cached Tailscale certificate is used for the `ts.net` name if one is present and valid.

## B. A shared network (same Wi-Fi, or a shared tailnet)

- With outside access off, the phone server drops connections that are not from this PC, the local network
  (private and link-local ranges) or Tailscale (100.64.0.0/10 and fd7a:115c:a1e0::/48), before TLS starts.
- Being able to connect is not access: every API call except pairing needs a device token, and pairing needs a
  one-time code shown in Duet. This is covered by tests, including clients arriving over a Tailscale address.
- Lockout: 10 failed pairing codes or bad tokens from one address locks that address out for 5 minutes,
  doubling per repeated lockout up to 1 hour.
- Optional same-Tailscale-user filtering (using `tailscale whois`) was considered. `tailscale whois --json`
  is read-only and worked on the PC without administrator rights. It was not implemented, because Tailscale is
  now an optional extra and the shared tailnet must not be touched. It remains a possible later option.

## C. Several people using one Duet PC (plan only)

Today all paired phones see and continue the same chats, and memory is shared. Proposal:

1. **Profiles.** A `profiles.json` in Duet's data folder lists profiles: id, name, role (`admin` or `member`).
   The existing data is the admin profile, unchanged, so nothing moves on upgrade.
2. **Separate data.** Each member profile gets its own folder `profiles/<id>/` with its own `chats.json` and
   memory (`brain/`). The admin can choose to share selected memories.
3. **Devices.** Each paired device record gets a `profileId`, chosen on the PC when the pairing code is created.
   The phone API filters chats, chat reads, new chats, stop and status by that profile.
4. **Admin on the PC.** Only the PC window manages profiles, creates pairing codes for a profile, and removes devices.
   Phones never get admin actions.
5. **Windows accounts.** Separate Windows users already have separate Duet data folders.

Not implemented: it touches the chat store, memory, the desktop UI and backups, so it is not a small change.

## Outside access without Tailscale

- Setting: **Allow access from outside my home**, default off (`remoteOutside`). Optional outside address
  (`remoteOutsideHost`): public IP or dynamic-DNS name.
- When on, Duet accepts internet clients too, tries NAT-PMP then UPnP to forward its TCP port, renews the mapping,
  and removes it when turned off or on quit. If both fail, it shows manual port-forward instructions.
- UDP discovery still answers only the local network and Tailscale.
- Android pins Duet's own certificate on every address. On a ts.net name, another certificate is accepted only if Android trusts its chain, it is valid, and it names that host. iPhone Safari warns about Duet's own certificate when the
  address is an IP or the outside address; the user can continue via Show Details. Safari does not pin it.
- Not included: cloud relays, paid dynamic DNS. Duet does add and remove one scoped Windows Firewall rule for its own program and phone port while outside access is on.
