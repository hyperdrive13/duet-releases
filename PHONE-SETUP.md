# Use Duet from your phone, at home or anywhere (free, over Tailscale)

Your phone talks to Duet on your PC. Your models, chats and memory stay on the PC.
At home this works over Wi-Fi. Away from home it works over Tailscale, a free private
network between your own devices. Nothing is opened to the public internet: Duet's phone
server only answers this PC, your local network and your Tailscale network, and a phone
still has to be paired with a one-time code.

Your tailnet is shared with other people's devices. Being on the tailnet gives no access
to Duet by itself: every phone, on Tailscale or on Wi-Fi, must pair with a one-time code
shown in Duet and then uses its own device token.

## 1. The PC (already done)

Tailscale is installed on this PC and signed in. The PC shows up as **beast**:

- Tailscale name: `beast.tailf80524.ts.net`
- Tailscale IP: `100.99.98.72`

If Tailscale ever shows as signed out, open the Tailscale tray icon and choose **Log in**,
or run `& 'C:\Program Files\Tailscale\tailscale.exe' up` and sign in in the browser.

In Duet, open **Settings → Phone** and turn on **Let my paired phones use Duet**.

## 2. Turn on Tailscale HTTPS certificates (one time, free)

This gives the `ts.net` address a certificate that iPhone Safari trusts, so there is no
certificate warning and no profile to install.

1. Open <https://login.tailscale.com/admin/dns> and sign in with the same account.
2. Make sure **MagicDNS** is on.
3. Under **HTTPS Certificates**, click **Enable HTTPS**.

Then, in Duet, **Settings → Phone** shows "Tailscale HTTPS certificate ready". Duet asks
Tailscale for the certificate by itself and renews it; you don't need to run anything.

## 3. iPhone (no Apple fee: Duet's web app on the home screen)

1. Install **Tailscale** from the App Store and sign in with the **same account** as the PC.
   Turn the VPN on when iOS asks.
2. In **Safari**, open `https://beast.tailf80524.ts.net:8766`
3. Tap **Share → Add to Home Screen → Add**.
4. Open **Duet** from the new home-screen icon. (The home-screen app keeps its own sign-in,
   separate from Safari, so pair inside it.)
5. On the PC, in Duet **Settings → Phone**, press **Pair a phone**. Type the 8-character code
   on the iPhone and tap **Pair**. Or scan the QR code under the Tailscale name with the
   iPhone camera, which fills the code in.
6. Pick **Local** in the box next to the message field to chat with your own model. If the
   local model is off on the PC, the phone shows **Turn it on**.

If Safari warns about the certificate, HTTPS certificates aren't on yet (step 2), or you
opened the PC by IP address. Use the `ts.net` name.

## 4. Android (Duet Remote app)

1. Install **Tailscale** from Google Play and sign in with the **same account**. Turn the VPN on.
2. Install the Duet Remote APK (Build from the `remote/tailscale-access` branch, or the
   `android-latest` release once it includes this change). Allow installing from your browser
   if Android asks.
3. On the PC, Duet **Settings → Phone → Pair a phone**.
4. In the app, either:
   - tap **Paste a pairing link or QR text** after copying the link under the QR code in Duet, or
   - type the PC address `beast.tailf80524.ts.net` or `100.99.98.72`, and the code.
   Then tap **Pair**.
5. On the same Wi-Fi, **Find Duet on this Wi-Fi** still works as before.

The app keeps checking Duet's certificate. If the PC can't be reached, the offline screen
lets you type a different address for the same PC.

A Google Play release would use the AAB build (`gradle bundleRelease`); that is not published.

## If it doesn't connect

- The PC is on and Duet is running, with remote control on in Settings → Phone.
- Tailscale is connected on both the phone and the PC (the Tailscale app shows beast).
- Windows Firewall: Duet needs to be allowed on private networks. Tailscale connections
  arrive on the Tailscale adapter.

## Shared tailnet, and removing a phone

- Other people on the same tailnet can reach the Duet sign-in page, but they can't read
  chats or use your model unless they pair with a code you create in Duet. Only create a
  pairing code when you are pairing your own phone, and don't share codes or pairing links/QR codes.
- To remove a phone: Duet **Settings → Phone → Paired devices → Remove**. That phone's token
  stops working immediately.
- For stronger separation, Tailscale access rules (ACLs) in the admin console can limit which
  devices may connect to this PC. That is optional; pairing is still required either way.
