# Troubleshooting NewHome

1. In a regular Chrome window, open **NewHome → Settings → Diagnostics** and turn on **Record events**. It starts off. Refresh the YouTube homepage to start a new recording for that tab.
2. Reproduce the problem. For **Health unavailable**, open the popup on Home, note the time and time zone, then select **Try again** once. Switch to Settings and give the last events a second to arrive.
3. Choose **Download .json** to save `newhome-diagnostics.json` outside the repository, or **Copy JSON log** to inspect the same format in a local editor. Check the file before sharing. NewHome never uploads it.
4. If you need support, share the symptom, expected result, reproduction steps and time. Include only the relevant log excerpt after checking it for private details. Keep raw exports out of Git and public reports.
5. Turn off recording and choose **Clear logs**. **Delete all data** also clears logs and turns recording off. Remove any downloaded files and clipboard copies separately.

## Reading a trace

Version 1 lists events in `entries` with UTC timestamps, source, level, event and structured details. Match `HOME_PROBE` and `popup.health` by `details.id`. A rejected request, a 1.5-second timeout or an invalid reply means the worker could not confirm a Home load. A missing health record or load mismatch means the probe returned a load without matching worker state. Compare nearby route, parse and adapter events. Content IDs group events within one load. Repeated dwell and exemption events can share a count.

Diagnostics exclude Incognito activity, account details, cookies, titles and URLs. Shield records only the regular tab’s open result. Timestamps can still reveal activity patterns. The log keeps up to 500 events or 128 KiB, whichever fills first. Abrupt termination can lose unflushed events. Storage pressure can discard diagnostics and turn off recording to protect feature data.
