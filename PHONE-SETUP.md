# Use Duet from your phone, at home or anywhere

Your phone talks to Duet on your PC. Your models, chats and memory stay on the PC.
The Android app (Duet Remote) and the iPhone web app work on your home Wi-Fi, and away from home
either through an outside address you set up yourself or, optionally, through Tailscale.
No paid service and no cloud relay is used.

Every phone must pair with a one-time code shown in Duet (Settings → Phone → **Pair a phone**).
After pairing, the phone uses its own device token, and the Android app accepts only the certificate
it saw when it paired. Remove a phone at any time in Duet: Settings → Phone → Paired devices → Remove.

## 1. The PC

1. In Duet, open **Settings → Phone** and turn on **Let my paired phones use Duet**.
2. The page shows the addresses phones can use: the PC's Wi-Fi address, and, if Tailscale is installed
   and signed in, its Tailscale name and address. All names and addresses are detected automatically.

By default the phone server only answers this PC, your home network and Tailscale.

## 2. Android (Duet Remote app)

1. Install the Duet Remote APK (from this project's GitHub releases, or built from the `android/` folder).
2. At home, on the same Wi-Fi: tap **Find Duet on this Wi-Fi**, tap your PC, type the 8-character code, tap **Pair**.
3. Or tap **Paste a pairing link or QR text** after copying the link under a QR code in Duet, or type the
   PC address and the code yourself.
4. Away from home: pair once at home, then add the PC's outside address (section 3) in the app under
   **Settings → Add address**, or on the offline screen. The app tries each saved address and keeps the
   certificate check on every one.
5. Several PCs can be saved. Press Back from the chat page, or open **My PCs and settings** in the chat menu,
   to switch PCs, add addresses, or unpair a PC.

In the app, tap **Scan QR code** and point the camera at a QR code in Duet → Settings → Phone.
The app asks for the camera only when you scan. You can also copy the link under the QR code and paste it.

## 3. Away from home without Tailscale (outside access)

Off by default.

1. In Duet, **Settings → Phone**, tick **Allow access from outside my home**.
2. Duet asks your router to forward its phone port (default 8766, TCP) using NAT-PMP, then UPnP.
   If the router agrees, Duet shows the public address and renews the forward while the setting stays on.
   The forward is removed when you turn the setting off or quit Duet.
3. If the router does not agree, Duet shows manual instructions: on your router, forward external TCP port
   8766 to this PC's Wi-Fi address, port 8766.
4. If your public IP changes, use a free dynamic-DNS hostname and enter it as the **Outside address**.
5. On the phone, use that address. The Android app pins Duet's own certificate, so it does not depend on a
   public certificate.

Limits and safety:
- Some internet providers use carrier-grade NAT, or you have a second router. Then a port forward may not be
  reachable from outside. Duet warns when the router's external address is private or shared. Tailscale avoids this.
- Outside access exposes the pairing page to the internet. Pairing still needs a one-time code (8 characters,
  5 minutes, 5 tries), and after 10 failed codes or bad tokens from one address, that address is locked out
  for 5 minutes, doubling with each further lockout up to 1 hour.
- A paired phone can do what you can do in Duet's chat window, including the local model's tools. Pair only your own devices.
- Windows Firewall: when outside access is turned on, Duet adds one inbound rule for its own program and phone port, and removes it when outside access is turned off. If Windows refuses (administrator rights are needed), Duet shows the command to add the rule.

## 4. iPhone (Duet's web app on the home screen, no Apple fee)

1. At home, on the same Wi-Fi, open Safari at the PC's Wi-Fi address shown in Duet, for example
   `https://192.168.1.20:8766`.
2. Safari warns about Duet's own certificate: tap **Show Details → visit this website**.
3. Tap **Share → Add to Home Screen → Add**. Open **Duet** from the new icon and pair there
   (the home-screen app keeps its own sign-in, separate from Safari).
4. Away from home with outside access on: open the outside address. Safari shows the same certificate
   warning, because Duet's certificate is not issued by a public authority. The connection is still encrypted,
   but Safari does not pin the certificate the way the Android app does. Tailscale with HTTPS certificates
   avoids the warning (section 5).

## 5. Optional: Tailscale

If Tailscale is installed on the PC and signed in, Duet detects its name and address and offers them for pairing.
Phones need Tailscale installed and signed in to the same tailnet. Duet only reads Tailscale status; it does not
change Tailscale settings or request certificates. If a Tailscale HTTPS certificate was saved earlier in Duet's
remote folder and is still valid, Duet uses it for the `ts.net` name, which Safari trusts.

HTTPS certificates are a tailnet-wide setting that a tailnet admin turns on. When a certificate is issued, the
machine name appears in public Certificate Transparency logs. On a shared tailnet, ask the admin before enabling it.

## Shared networks and several users

- Being on the same Wi-Fi or tailnet gives no access by itself. Pairing with a code made in Duet is always required.
- Several people each running Duet Matrix on their own PC: each PC has its own pairing, devices and certificate.
- Several people using one PC: paired phones currently share the PC's chats. See docs/REMOTE-MULTIUSER.md.

## If it doesn't connect

- The PC is on and Duet is running, with remote control on in Settings → Phone.
- At home: the phone is on the same Wi-Fi, and Windows allowed Duet on private networks.
- Away: outside access is on, the port is forwarded, and the address is right; or Tailscale is connected on both.
