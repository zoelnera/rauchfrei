# BeoVision Remote

A Wi-Fi remote for the Bang & Olufsen BeoVision Horizon, as a script for the free
iPhone app [Scriptable](https://apps.apple.com/app/id1405459188). No Mac needed.

**Status:** tested against a simulated TV only, not on a real Horizon or a real iPhone.
The commands come from two open-source projects that control B&O TVs
(`pybeoplay` and `homebridge-beoplay`).

## Install

1. Install Scriptable from the App Store and open it once.
2. Save `BeoVision Remote.js` in the Files app under iCloud Drive > Scriptable.
   Or: in Scriptable tap +, and paste the whole content of the file.
3. Start "BeoVision Remote" in Scriptable. When iOS asks about devices on your local
   network, tap Allow.
4. Under Connection, enter the TV's address (your router lists it) or tap Search for TV.

## Turn the TV on

1. Put the iPhone on the same Wi-Fi network as the TV.
2. Press **On**. If the TV does not answer, the remote keeps trying for 3 minutes.
3. During that time, pull the TV's mains plug, wait 15 seconds and plug it back in.
4. If the TV asks for its PIN, use the number buttons.

Once the TV is on, set **Wake on WLAN** to On in its "Wireless and networks" menu.
Otherwise the remote may not reach it in standby.

## Limits

- The TV must already be connected to your network.
- An iPhone has no infrared transmitter, so Wi-Fi is the only way.
- A TV with a hardware fault cannot be started by any remote.

## Test

`node test/run.js` (needs Playwright with Chromium)
